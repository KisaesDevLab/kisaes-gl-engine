// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Tax1099 e-file preview (GET /efile/preview): what a submit would send and
// what was filed before, for the confirmation on screen. Read-only, with the
// submit's permission (super admin, firm admin, accountant). The resubmit
// guard itself is covered in services/tax1099.service.test.ts.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, sessions, companies, accounts, auditLog, apiKeys } from '../db/schema/index.js';
import { portal1099Router } from './portal-1099.routes.js';
import * as authService from '../services/auth.service.js';

// Each test registers and signs in several people (bcrypt cost 12 each);
// on a busy machine that alone can pass the 30 s default.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let server: Server | null = null;
let port = 0;

const OWNER_EMAIL = 'portal-1099-efile-owner@example.com';

async function cleanDb() {
  const owned = await db.select({ id: users.tenantId }).from(users).where(inArray(users.email, [OWNER_EMAIL]));
  const tenantIds = [...new Set(owned.map((r) => r.id))];
  if (tenantIds.length === 0) return;
  await db.delete(auditLog).where(inArray(auditLog.tenantId, tenantIds));
  await db.delete(apiKeys).where(inArray(apiKeys.tenantId, tenantIds));
  await db.delete(accounts).where(inArray(accounts.tenantId, tenantIds));
  await db.delete(companies).where(inArray(companies.tenantId, tenantIds));
  await db.delete(sessions).where(
    inArray(sessions.userId, db.select({ id: users.id }).from(users).where(inArray(users.tenantId, tenantIds))),
  );
  await db.delete(users).where(inArray(users.tenantId, tenantIds));
  await db.delete(tenants).where(inArray(tenants.id, tenantIds));
}

async function startApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/1099', portal1099Router);
  app.use((err: Error & { statusCode?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    // Mirror the real error-handler's ZodError mapping so validate()
    // failures come back as 400s here too.
    const status = err.name === 'ZodError' ? 400 : (err.statusCode ?? 500);
    res.status(status).json({ error: { message: err.message, code: err.code } });
  });
  return new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server!.address() as AddressInfo).port;
      resolve();
    });
  });
}

function request(method: string, pathname: string, body?: unknown, token?: string): Promise<{ status: number; json: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1', port, path: pathname, method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(data ? { 'Content-Length': String(data.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : {} }); }
          catch { resolve({ status: res.statusCode ?? 0, json: { raw } }); }
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

beforeEach(async () => {
  await cleanDb();
  await startApp();
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  await cleanDb();
});

async function setup() {
  const reg = await authService.register({
    email: OWNER_EMAIL, password: 'password123', displayName: 'Owner', companyName: '1099 Efile Co',
  });
  const member = async (email: string, role: string) => {
    const invited = await authService.inviteUser(reg.user.tenantId, { email, displayName: role, role }, reg.user.id);
    return (await authService.login({ email, password: invited.temporaryPassword! })).tokens.accessToken;
  };
  return {
    owner: reg.tokens.accessToken,
    accountant: await member('portal-1099-efile-accountant@example.com', 'accountant'),
    bookkeeper: await member('portal-1099-efile-bookkeeper@example.com', 'bookkeeper'),
  };
}

describe('GET /efile/preview', () => {
  it('follows the submit permission and validates the query', async () => {
    const tokens = await setup();
    const url = '/api/1099/efile/preview?taxYear=2026&formType=1099-NEC';
    for (const token of [tokens.owner, tokens.bookkeeper]) {
      const res = await request('GET', url, undefined, token);
      expect(res.status).toBe(403);
      expect(res.json['error']?.code).toBe('TAX1099_SUBMIT_FORBIDDEN');
    }
    // An accountant may ask. Nothing is payable yet, so the preview is empty.
    const preview = await request('GET', url, undefined, tokens.accountant);
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ taxYear: 2026, formType: '1099-NEC', vendorCount: 0, overlapCount: 0, priorFilings: [], skipped: [] });
    expect((await request('GET', '/api/1099/efile/preview?taxYear=2026&formType=1099-K', undefined, tokens.accountant)).status).toBe(400);
    expect((await request('GET', '/api/1099/efile/preview?formType=1099-NEC', undefined, tokens.accountant)).status).toBe(400);
    expect((await request('GET', url)).status).toBe(401);
  });
});
