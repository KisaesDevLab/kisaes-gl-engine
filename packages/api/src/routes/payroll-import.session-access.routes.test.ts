// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Payroll import sessions span the tenant's companies. A session of a
// company the user is excluded from (accountant_company_exclusions) is left
// out of GET /sessions and is 404 on every /sessions/:id route. Before, the
// list returned every company's sessions and each by-id route read or acted
// on any session of the tenant (preview, mapping, validate, post, reverse,
// checks, delete), whatever company the user was excluded from.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies, users, accountantCompanyExclusions, payrollImportSessions } from '../db/schema/index.js';
import { payrollImportRouter } from './payroll-import.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';

interface SessionRow { id: string; companyId: string | null }
interface Body { data?: SessionRow[]; total?: number; session?: SessionRow; error?: { message?: string } }
interface Res { status: number; json: Body }

let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];

function call(method: string, pathname: string, token: string, companyId: string, body?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path: `/api/v1/payroll-import${pathname}`, method,
      headers: {
        Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Company-Id': companyId,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (ch) => chunks.push(ch));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: Body = {};
        try { json = text ? JSON.parse(text) as Body : {}; } catch { json = {}; }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function cleanTenant(tid: string) {
  await db.execute(sql`DELETE FROM accountant_company_exclusions WHERE company_id IN (SELECT id FROM companies WHERE tenant_id = ${tid})`);
  await db.execute(sql`DELETE FROM payroll_import_rows WHERE session_id IN (SELECT id FROM payroll_import_sessions WHERE tenant_id = ${tid})`);
  await db.execute(sql`DELETE FROM payroll_import_errors WHERE session_id IN (SELECT id FROM payroll_import_sessions WHERE tenant_id = ${tid})`);
  for (const tbl of ['payroll_import_sessions', 'audit_log', 'accounts', 'companies']) {
    await db.execute(sql`DELETE FROM ${sql.identifier(tbl)} WHERE tenant_id = ${tid}`);
  }
  await db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${tid})`);
  for (const tbl of ['user_permissions', 'user_tenant_access', 'users']) {
    await db.execute(sql`DELETE FROM ${sql.identifier(tbl)} WHERE tenant_id = ${tid}`);
  }
  await db.execute(sql`DELETE FROM tenants WHERE id = ${tid}`);
}

interface Seed {
  tenantId: string; companyA: string; companyB: string;
  /** Excluded from company B. */ excluded: string;
  /** Same role, not excluded. */ colleague: string;
  /** Excluded from company B on paper, but a super admin (exclusions never bind one). */ superAdmin: string;
  sessionA: string; sessionB: string; sessionNoCompany: string;
}

async function seedUser(tenantId: string, key: string, isSuperAdmin = false): Promise<{ id: string; token: string }> {
  const [u] = await db.insert(users).values({
    tenantId, email: `${key}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
    passwordHash: 'x', role: 'accountant', displayName: key, isSuperAdmin,
  }).returning();
  return { id: u!.id, token: jwt.sign({ userId: u!.id, tenantId, role: 'accountant', isSuperAdmin }, process.env['JWT_SECRET']!, { expiresIn: '10m' }) };
}

async function seedSession(tenantId: string, companyId: string | null, name: string): Promise<string> {
  const [s] = await db.insert(payrollImportSessions).values({
    tenantId, companyId, importMode: 'employee_level', originalFilename: `${name}.csv`,
    fileHash: `${name}-${Math.random().toString(36).slice(2)}`.padEnd(20, '0'), status: 'uploaded',
  }).returning();
  return s!.id;
}

async function seed(): Promise<Seed> {
  const reg = await authService.register({
    email: `payroll-sess-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'password123',
    displayName: 'Owner', companyName: 'Payroll Sessions Co',
  });
  const tenantId = reg.user.tenantId;
  tenantIds.push(tenantId);
  const companyA = (await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1))[0]!.id;
  const companyB = (await db.insert(companies).values({ tenantId, businessName: 'Second Co' }).returning())[0]!.id;
  const excluded = await seedUser(tenantId, 'excluded');
  const colleague = await seedUser(tenantId, 'colleague');
  const superAdmin = await seedUser(tenantId, 'super', true);
  await db.insert(accountantCompanyExclusions).values([
    { userId: excluded.id, companyId: companyB },
    { userId: superAdmin.id, companyId: companyB },
  ]);
  return {
    tenantId, companyA, companyB,
    excluded: excluded.token, colleague: colleague.token, superAdmin: superAdmin.token,
    sessionA: await seedSession(tenantId, companyA, 'company-a'),
    sessionB: await seedSession(tenantId, companyB, 'company-b'),
    sessionNoCompany: await seedSession(tenantId, null, 'no-company'),
  };
}

/** Every route that reads or acts on one session. Bodies are valid enough to reach the handler. */
const SESSION_ROUTES: Array<[method: string, suffix: string, body?: unknown]> = [
  ['GET', ''],
  ['GET', '/preview'],
  ['POST', '/apply-mapping', { mappings: {} }],
  ['GET', '/description-map'],
  ['PUT', '/description-map', { providerKey: 'x', mappings: [] }],
  ['POST', '/validate'],
  ['POST', '/generate-je', {}],
  ['POST', '/post', {}],
  ['POST', '/reverse', { reason: 'test' }],
  ['GET', '/checks'],
  ['GET', '/check-register'],
  ['POST', '/check-register/post', {}],
  ['POST', '/checks/post', {}],
  ['DELETE', ''],
];

beforeEach(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/payroll-import', payrollImportRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
});

afterEach(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  for (const tid of tenantIds.splice(0)) await cleanTenant(tid);
});

describe('payroll import sessions follow company access', () => {
  it('the list leaves out sessions of a company the user is excluded from (rows and total)', async () => {
    const s = await seed();
    const mine = await call('GET', '/sessions', s.excluded, s.companyA);
    expect(mine.status).toBe(200);
    expect(mine.json.data!.map((r) => r.id).sort()).toEqual([s.sessionA, s.sessionNoCompany].sort());
    expect(mine.json.total).toBe(2);

    // Asking for the excluded company by id gives an empty list, not its sessions.
    const asked = await call('GET', `/sessions?companyId=${s.companyB}`, s.excluded, s.companyA);
    expect(asked.status).toBe(200);
    expect(asked.json.data).toEqual([]);
    expect(asked.json.total).toBe(0);

    // A colleague who is not excluded, and a super admin, still see all three.
    for (const token of [s.colleague, s.superAdmin]) {
      const all = await call('GET', '/sessions', token, s.companyA);
      expect(all.json.total).toBe(3);
      expect(all.json.data!.map((r) => r.id)).toContain(s.sessionB);
      const byCompany = await call('GET', `/sessions?companyId=${s.companyB}`, token, s.companyA);
      expect(byCompany.json.data!.map((r) => r.id)).toEqual([s.sessionB]);
    }
  });

  for (const [method, suffix, body] of SESSION_ROUTES) {
    it(`${method} /sessions/:id${suffix} is 404 for a session of an excluded company`, async () => {
      const s = await seed();
      const res = await call(method, `/sessions/${s.sessionB}${suffix}`, s.excluded, s.companyA, body);
      expect(res.status, JSON.stringify(res.json)).toBe(404);
      expect(res.json.error?.message).toBe('Import session not found');
      // Nothing was touched: the session is still there, still as uploaded.
      const [row] = await db.select().from(payrollImportSessions).where(eq(payrollImportSessions.id, s.sessionB));
      expect(row?.status).toBe('uploaded');
    });
  }

  it('sessions the user may open still answer: own company, no company, and for others company B', async () => {
    const s = await seed();
    for (const id of [s.sessionA, s.sessionNoCompany]) {
      const res = await call('GET', `/sessions/${id}`, s.excluded, s.companyA);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.session?.id).toBe(id);
    }
    for (const token of [s.colleague, s.superAdmin]) {
      const res = await call('GET', `/sessions/${s.sessionB}`, token, s.companyA);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.session?.companyId).toBe(s.companyB);
    }
    // An unknown id is the same 404 as before.
    const unknown = await call('GET', '/sessions/00000000-0000-4000-8000-000000000000', s.excluded, s.companyA);
    expect(unknown.status).toBe(404);
    // The excluded user still deletes a draft of their own company.
    expect((await call('DELETE', `/sessions/${s.sessionA}`, s.excluded, s.companyA)).status).toBe(200);
    expect(await db.select().from(payrollImportSessions).where(eq(payrollImportSessions.id, s.sessionA))).toHaveLength(0);
  });
});
