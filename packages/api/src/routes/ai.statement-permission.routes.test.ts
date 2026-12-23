// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// ai-statement-permission-v1: the ten /ai/parse/statement* routes read and
// write bank statements and bank feed lines and need the Banking
// permission, like every /banking route: view for a GET, full for every
// other method. Before this they needed only a sign-in, so a read-only user
// or a bookkeeper without Banking could import a statement into the bank
// feed, delete a statement-reading job or edit its lines.
//
// No statement is ever read here: a refused caller gets 403
// PERMISSION_DENIED before anything else runs; an allowed one gets the 400
// of the body check or the 404 of a job that does not exist.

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
const SLUG = `ai-stmt-perm-${Date.now()}`;
const JOB = '00000000-0000-4000-8000-0000000000aa';

const READS = [
  ['GET', `/parse/statement/${JOB}/progress`],
  ['GET', `/parse/statement/${JOB}/status`],
  ['GET', '/parse/statement/jobs'],
  ['GET', `/parse/statement/jobs/${JOB}`],
] as const;
const WRITES = [
  ['POST', '/parse/statement'],
  ['POST', '/parse/statement/import'],
  ['DELETE', `/parse/statement/jobs/${JOB}`],
  ['POST', `/parse/statement/jobs/${JOB}/reprocess`],
  ['PATCH', `/parse/statement/jobs/${JOB}/transactions`],
  ['POST', `/parse/statement/jobs/${JOB}/reread-checks`],
] as const;

async function seedUser(role: string, label = role): Promise<string> {
  const [u] = await db.insert(users).values({
    tenantId, email: `${label}-${SLUG}@example.com`, passwordHash: 'x', displayName: label, role,
  }).returning();
  ids[label] = u!.id;
  return jwt.sign({ userId: u!.id, tenantId, role, isSuperAdmin: false }, process.env['JWT_SECRET']!, { expiresIn: '5m' });
}

beforeAll(async () => {
  const [t] = await db.insert(tenants).values({ name: 'AI statement perm', slug: SLUG }).returning();
  tenantId = t!.id;
  await db.insert(companies).values({ tenantId, businessName: 'Stmt Co' });
  for (const role of ['owner', 'accountant', 'bookkeeper', 'readonly']) tokens[role] = await seedUser(role);
  tokens['noBanking'] = await seedUser('bookkeeper', 'noBanking');
  tokens['viewBanking'] = await seedUser('bookkeeper', 'viewBanking');
  tokens['fullBanking'] = await seedUser('bookkeeper', 'fullBanking');
  await setUserPermissions(tenantId, ids['noBanking']!, { templateId: null, overrides: { banking: 'none', invoices: 'full' } });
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

async function call(who: string, method: string, path: string): Promise<{ status: number; code: string | undefined }> {
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/ai${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
    // Never valid for any of the body schemas.
    ...(method === 'GET' ? {} : { body: JSON.stringify({ attachmentId: 'not-a-uuid', jobId: 'nope', transactions: 'nope' }) }),
  });
  const text = await r.text();
  let code: string | undefined;
  try { code = (JSON.parse(text) as { error?: { code?: string } }).error?.code; } catch { /* not JSON */ }
  return { status: r.status, code };
}

describe('/ai/parse/statement* needs the Banking permission (ai-statement-permission-v1)', () => {
  for (const [method, path] of WRITES) {
    it.each(['readonly', 'noBanking', 'viewBanking'])(`${method} ${path}: refuses %s with 403 PERMISSION_DENIED`, async (who) => {
      const r = await call(who, method, path);
      expect(r.status).toBe(403);
      expect(r.code).toBe('PERMISSION_DENIED');
    });

    it.each(['owner', 'accountant', 'bookkeeper', 'fullBanking'])(`${method} ${path}: lets %s past the guard`, async (who) => {
      const r = await call(who, method, path);
      // 200: deleting a job that does not exist is a no-op.
      expect([200, 400, 404]).toContain(r.status);
      expect(r.code).not.toBe('PERMISSION_DENIED');
    });
  }

  for (const [method, path] of READS) {
    it(`${method} ${path}: refuses a user with no Banking access`, async () => {
      const r = await call('noBanking', method, path);
      expect(r.status).toBe(403);
      expect(r.code).toBe('PERMISSION_DENIED');
    });

    it.each(['owner', 'accountant', 'bookkeeper', 'readonly', 'viewBanking', 'fullBanking'])(`${method} ${path}: lets %s read`, async (who) => {
      const r = await call(who, method, path);
      expect([200, 404]).toContain(r.status);
      expect(r.code).not.toBe('PERMISSION_DENIED');
    });
  }
});
