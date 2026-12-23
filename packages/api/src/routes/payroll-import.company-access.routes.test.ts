// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// A company named in the payroll upload form or in the account-mappings path
// is tested as X-Company-Id is: it must belong to the request's tenant and
// the user must not be excluded from it (accountant_company_exclusions).
// Before, the upload filed a session under any company id sent in the form,
// and the account mappings of a company the user is excluded from could be
// read and written by naming it in the path.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { eq, sql } from 'drizzle-orm';
import { PayrollLineType } from '@kis-books/shared';
import { db } from '../db/index.js';
import { companies, accounts, users, accountantCompanyExclusions, payrollImportSessions, payrollAccountMapping } from '../db/schema/index.js';
import { payrollImportRouter } from './payroll-import.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';

let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];

interface Res { status: number; json: any }

function send(method: string, pathname: string, token: string, body: Buffer | undefined, headers: Record<string, string>): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Length': String(body.length) } : {}), ...headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (ch) => chunks.push(ch));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const json = (method: string, pathname: string, token: string, body?: unknown, headers: Record<string, string> = {}) =>
  send(method, pathname, token, body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined, { 'Content-Type': 'application/json', ...headers });

const CSV = 'Employee Name,Check Date,Gross Pay,Net Pay\nAda Lovelace,06/15/2026,1000.00,800.00\n';

/** POST /upload as multipart/form-data with the CSV and the given form fields. */
function upload(token: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Res> {
  const boundary = `----payroll${Date.now()}`;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  }
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="payroll.csv"\r\nContent-Type: text/csv\r\n\r\n${CSV}\r\n`);
  parts.push(`--${boundary}--\r\n`);
  return send('POST', '/api/v1/payroll-import/upload', token, Buffer.from(parts.join('')), {
    'Content-Type': `multipart/form-data; boundary=${boundary}`, ...headers,
  });
}

async function cleanTenant(tid: string) {
  await db.execute(sql`DELETE FROM accountant_company_exclusions WHERE company_id IN (SELECT id FROM companies WHERE tenant_id = ${tid})`);
  await db.execute(sql`DELETE FROM payroll_import_rows WHERE session_id IN (SELECT id FROM payroll_import_sessions WHERE tenant_id = ${tid})`);
  await db.execute(sql`DELETE FROM payroll_import_errors WHERE session_id IN (SELECT id FROM payroll_import_sessions WHERE tenant_id = ${tid})`);
  for (const tbl of ['payroll_import_sessions', 'payroll_account_mapping', 'audit_log', 'accounts', 'companies']) {
    await db.execute(sql`DELETE FROM ${sql.identifier(tbl)} WHERE tenant_id = ${tid}`);
  }
  await db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${tid})`);
  for (const tbl of ['user_permissions', 'user_tenant_access', 'users']) {
    await db.execute(sql`DELETE FROM ${sql.identifier(tbl)} WHERE tenant_id = ${tid}`);
  }
  await db.execute(sql`DELETE FROM tenants WHERE id = ${tid}`);
}

interface Seed { tenantId: string; token: string; userId: string; companyA: string; companyB: string; account: string }

async function seed(label: string): Promise<Seed> {
  const reg = await authService.register({
    email: `payroll-co-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'password123',
    displayName: 'Owner', companyName: `Payroll Co ${label}`,
  });
  const tenantId = reg.user.tenantId;
  tenantIds.push(tenantId);
  const companyA = (await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1))[0]!.id;
  const companyB = (await db.insert(companies).values({ tenantId, businessName: `Second ${label}` }).returning())[0]!.id;
  const account = (await db.insert(accounts).values({ tenantId, companyId: companyB, name: 'Wages', accountType: 'expense', accountNumber: '69000' }).returning())[0]!.id;
  return { tenantId, token: reg.tokens.accessToken, userId: reg.user.id, companyA, companyB, account };
}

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

describe('payroll import: a company named in the form or the path is access-checked', () => {
  it('upload refuses another tenant\'s company in the form field and files nothing', async () => {
    const mine = await seed('a');
    const other = await seed('b');
    const res = await upload(mine.token, { companyId: other.companyA });
    expect(res.status).toBe(403);
    const rows = await db.select().from(payrollImportSessions).where(eq(payrollImportSessions.tenantId, mine.tenantId));
    expect(rows).toHaveLength(0);
    const leaked = await db.select().from(payrollImportSessions).where(eq(payrollImportSessions.companyId, other.companyA));
    expect(leaked).toHaveLength(0);
  });

  it('upload refuses a company the user is excluded from; an allowed one still works', async () => {
    const s = await seed('c');
    // The exclusion only binds non-super-admin users.
    await db.update(users).set({ isSuperAdmin: false }).where(eq(users.id, s.userId));
    await db.insert(accountantCompanyExclusions).values({ userId: s.userId, companyId: s.companyB });

    const refused = await upload(s.token, { companyId: s.companyB }, { 'X-Company-Id': s.companyA });
    expect(refused.status).toBe(403);

    const ok = await upload(s.token, { companyId: s.companyA });
    expect(ok.status).toBe(201);
    expect(ok.json.session.companyId).toBe(s.companyA);

    // The header alone (what the web sends) files under the active company.
    await db.delete(accountantCompanyExclusions).where(eq(accountantCompanyExclusions.userId, s.userId));
    const byHeader = await upload(s.token, {}, { 'X-Company-Id': s.companyB });
    expect(byHeader.status).toBe(201);
    expect(byHeader.json.session.companyId).toBe(s.companyB);
  });

  it('account mappings refuse another tenant\'s company and an excluded company', async () => {
    const s = await seed('d');
    const other = await seed('e');
    const mappings = { [PayrollLineType.GROSS_WAGES_EXPENSE]: s.account };

    // Another tenant's company in the path.
    expect((await json('GET', `/api/v1/payroll-import/account-mappings/${other.companyA}`, s.token)).status).toBe(403);
    expect((await json('PUT', `/api/v1/payroll-import/account-mappings/${other.companyA}`, s.token, { mappings })).status).toBe(403);
    expect((await json('POST', `/api/v1/payroll-import/account-mappings/${other.companyA}/auto-map`, s.token)).status).toBe(403);
    expect(await db.select().from(payrollAccountMapping).where(eq(payrollAccountMapping.companyId, other.companyA))).toHaveLength(0);

    // Own company: allowed.
    expect((await json('PUT', `/api/v1/payroll-import/account-mappings/${s.companyB}`, s.token, { mappings })).status).toBe(200);
    const read = await json('GET', `/api/v1/payroll-import/account-mappings/${s.companyB}`, s.token);
    expect(read.status).toBe(200);
    expect(read.json.mappings).toHaveLength(1);

    // Excluded from company B: its mappings can no longer be read or written.
    await db.update(users).set({ isSuperAdmin: false }).where(eq(users.id, s.userId));
    await db.insert(accountantCompanyExclusions).values({ userId: s.userId, companyId: s.companyB });
    const hdr = { 'X-Company-Id': s.companyA };
    expect((await json('GET', `/api/v1/payroll-import/account-mappings/${s.companyB}`, s.token, undefined, hdr)).status).toBe(403);
    expect((await json('PUT', `/api/v1/payroll-import/account-mappings/${s.companyB}`, s.token, { mappings }, hdr)).status).toBe(403);
    expect((await json('POST', `/api/v1/payroll-import/account-mappings/${s.companyB}/auto-map`, s.token, undefined, hdr)).status).toBe(403);
  });
});
