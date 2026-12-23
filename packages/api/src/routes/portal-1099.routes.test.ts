// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// IRS bulk TIN matching (POST /tin-match/export and /tin-match/import):
// the export file holds every 1099 vendor's full TIN, so both routes are for
// the owner, the accountant role or a super admin.
//   - a bookkeeper is refused -> 403
//   - the owner and an accountant are let through
//   - the filing export stays owner / super admin only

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

const OWNER_EMAIL = 'portal-1099-route-owner@example.com';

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
    email: OWNER_EMAIL, password: 'password123', displayName: 'Owner', companyName: '1099 Route Co',
  });
  const member = async (email: string, role: string) => {
    const invited = await authService.inviteUser(reg.user.tenantId, { email, displayName: role, role }, reg.user.id);
    return (await authService.login({ email, password: invited.temporaryPassword! })).tokens.accessToken;
  };
  return {
    owner: reg.tokens.accessToken,
    accountant: await member('portal-1099-route-accountant@example.com', 'accountant'),
    bookkeeper: await member('portal-1099-route-bookkeeper@example.com', 'bookkeeper'),
  };
}

describe('TIN matching file: owner, accountant or super admin', () => {
  it('refuses a bookkeeper on export and import, and an accountant on the filing export', async () => {
    const tokens = await setup();
    {
      const token = tokens.bookkeeper;
      const exp = await request('POST', '/api/1099/tin-match/export', {}, token);
      expect(exp.status).toBe(403);
      expect(exp.json['error']?.message).toMatch(/Owner or accountant role required/);
      const imp = await request('POST', '/api/1099/tin-match/import', { content: '1;123456789;Acme;1' }, token);
      expect(imp.status).toBe(403);
      expect(imp.json['error']?.message).toMatch(/Owner or accountant role required/);
    }
    for (const token of [tokens.accountant, tokens.bookkeeper]) {
      const filing = await request('POST', '/api/1099/export', { taxYear: 2025, formType: '1099-NEC' }, token);
      expect(filing.status).toBe(403);
    }
  });

  it('lets the owner and an accountant through on both', async () => {
    const tokens = await setup();
    for (const token of [tokens.owner, tokens.accountant]) {
      const exp = await request('POST', '/api/1099/tin-match/export', {}, token);
      expect([401, 403]).not.toContain(exp.status);
      const imp = await request('POST', '/api/1099/tin-match/import', { content: '1;123456789;Acme;1' }, token);
      expect([401, 403]).not.toContain(imp.status);
    }
  });
});
