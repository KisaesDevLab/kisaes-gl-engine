// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// ai-categorize-permission-v1: POST /ai/categorize, /categorize/batch,
// /categorize/preview and /categorize/accept work on the bank feed and need
// banking: full, like the bank feed's own write routes. Before this they
// needed only a sign-in, so a read-only user or a bookkeeper without Banking
// could start AI categorization (cost) and record decisions on feed rows.
//
// An empty body is enough: a refused caller gets 403 PERMISSION_DENIED
// before the body is checked; an allowed one gets the 400 of the schema, so
// no AI provider is ever called here.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, companies, userPermissions } from '../db/schema/index.js';
import { setUserPermissions } from '../services/permission.service.js';
import { aiRouter } from './ai.routes.js';
import { errorHandler } from '../middleware/error-handler.js';

let server: http.Server;
let port = 0;
let tenantId = '';
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const SLUG = `ai-cat-perm-${Date.now()}`;

const PATHS = ['/categorize', '/categorize/batch', '/categorize/preview', '/categorize/accept'] as const;

async function seedUser(role: string, label = role): Promise<string> {
  const [u] = await db.insert(users).values({
    tenantId, email: `${label}-${SLUG}@example.com`, passwordHash: 'x', displayName: label, role,
  }).returning();
  ids[label] = u!.id;
  return jwt.sign({ userId: u!.id, tenantId, role, isSuperAdmin: false }, process.env['JWT_SECRET']!, { expiresIn: '5m' });
}

beforeAll(async () => {
  const [t] = await db.insert(tenants).values({ name: 'AI categorize perm', slug: SLUG }).returning();
  tenantId = t!.id;
  await db.insert(companies).values({ tenantId, businessName: 'Cat Co' });
  for (const role of ['owner', 'accountant', 'bookkeeper', 'readonly']) tokens[role] = await seedUser(role);
  tokens['noBanking'] = await seedUser('bookkeeper', 'noBanking');
  tokens['viewBanking'] = await seedUser('bookkeeper', 'viewBanking');
  tokens['fullBanking'] = await seedUser('bookkeeper', 'fullBanking');
  await setUserPermissions(tenantId, ids['noBanking']!, { templateId: null, overrides: { invoices: 'full' } });
  await setUserPermissions(tenantId, ids['viewBanking']!, { templateId: null, overrides: { banking: 'view' } });
  await setUserPermissions(tenantId, ids['fullBanking']!, { templateId: null, overrides: { banking: 'full' } });
  const app = express();
  app.use(express.json());
  app.use('/api/v1/ai', aiRouter);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(userPermissions).where(eq(userPermissions.tenantId, tenantId));
  await db.execute(sql`DELETE FROM audit_log WHERE tenant_id = ${tenantId}`);
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

async function post(who: string, path: string): Promise<{ status: number; code: string | undefined }> {
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/ai${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
    // Never valid for any of the four schemas.
    body: JSON.stringify({ feedItemId: 'not-a-uuid', feedItemIds: 'nope', transactions: 'nope' }),
  });
  const json = await r.json() as { error?: { code?: string } };
  return { status: r.status, code: json.error?.code };
}

describe('POST /ai/categorize* needs banking: full (ai-categorize-permission-v1)', () => {
  for (const path of PATHS) {
    it.each(['readonly', 'noBanking', 'viewBanking'])(`${path}: refuses %s with 403 PERMISSION_DENIED`, async (who) => {
      const r = await post(who, path);
      expect(r.status).toBe(403);
      expect(r.code).toBe('PERMISSION_DENIED');
    });

    it.each(['owner', 'accountant', 'bookkeeper', 'fullBanking'])(`${path}: lets %s past the guard (the body check answers)`, async (who) => {
      const r = await post(who, path);
      expect(r.status).toBe(400);
      expect(r.code).not.toBe('PERMISSION_DENIED');
    });
  }
});
