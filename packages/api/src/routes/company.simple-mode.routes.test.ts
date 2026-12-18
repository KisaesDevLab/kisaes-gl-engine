// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-343 (simple-mode-v1): companies.simple_mode on GET / PUT /company and
// GET / PUT /company/settings. Off by default; turning it on sets cash basis
// in the same update whatever method is sent; turning it off leaves the
// method; the method can change back while it is on; audited with the
// company row; a readonly user can't write it.

import 'express-async-errors';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, userTenantAccess, sessions, companies, auditLog, userPermissions, accounts } from '../db/schema/index.js';
import { companyRouter } from './company.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';

let server: Server | null = null;
let port = 0;
const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);

interface Res { status: number; json: Record<string, unknown> & { company?: Record<string, unknown>; settings?: Record<string, unknown> }; raw: string }

function send(method: string, pathname: string, token: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': String(data.length) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (ch) => chunks.push(ch));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: unknown = {};
        try { json = raw ? JSON.parse(raw) : {}; } catch { json = { raw }; }
        resolve({ status: res.statusCode ?? 0, json: json as Res['json'], raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

let tenantId = '';
let companyId = '';
let ownerToken = '';
let readonlyToken = '';
let bookkeeperToken = '';

async function staffUser(role: 'readonly' | 'bookkeeper') {
  const [u] = await db.insert(users).values({
    tenantId, email: `sm-${role}-${suffix()}@example.com`, passwordHash: 'x', displayName: role, role,
  }).returning();
  await db.insert(userTenantAccess).values({ userId: u!.id, tenantId, role });
  return (await authService.issueSession({ userId: u!.id, tenantId, role, email: u!.email } as never)).accessToken;
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/company', companyRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
  const reg = await authService.register({
    email: `u343-${suffix()}@example.com`, password: 'password123', displayName: 'Owner', companyName: 'Cash Only Landscaping',
  });
  tenantId = reg.user.tenantId;
  ownerToken = reg.tokens.accessToken;
  const [co] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  companyId = co!.id;
  readonlyToken = await staffUser('readonly');
  bookkeeperToken = await staffUser('bookkeeper');
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (!tenantId) return;
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  const staff = await db.select({ id: users.id }).from(users).where(eq(users.tenantId, tenantId));
  if (staff.length) await db.delete(sessions).where(inArray(sessions.userId, staff.map((u) => u.id)));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(userPermissions).where(eq(userPermissions.tenantId, tenantId));
  await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

beforeEach(async () => {
  await db.update(companies).set({ simpleMode: false, accountingMethod: 'accrual' }).where(eq(companies.id, companyId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
});

const H = () => ({ 'X-Company-Id': companyId });

async function stored() {
  const [row] = await db.select({ simpleMode: companies.simpleMode, method: companies.accountingMethod })
    .from(companies).where(eq(companies.id, companyId));
  return row!;
}

describe('U-343: simple-mode-v1', () => {
  it('is advertised as a capability', () => {
    expect(DESKTOP_CAPABILITIES).toContain('simple-mode-v1');
  });

  it('is off for a new company, on the company and its settings', async () => {
    const g = await send('GET', '/api/v1/company', ownerToken, undefined, H());
    expect(g.status, g.raw).toBe(200);
    expect(g.json.company?.['simpleMode']).toBe(false);
    const s = await send('GET', '/api/v1/company/settings', ownerToken, undefined, H());
    expect(s.status, s.raw).toBe(200);
    expect(s.json.settings?.['simpleMode']).toBe(false);
  });

  it('turning it on sets cash basis in the same update, even when accrual is sent; audited with the company row', async () => {
    const p = await send('PUT', '/api/v1/company/settings', ownerToken, { simpleMode: true, accountingMethod: 'accrual' }, H());
    expect(p.status, p.raw).toBe(200);
    expect(p.json.settings).toMatchObject({ simpleMode: true, accountingMethod: 'cash' });
    expect(await stored()).toEqual({ simpleMode: true, method: 'cash' });
    const rows = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'company'), eq(auditLog.entityId, companyId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.beforeData).toMatchObject({ simpleMode: false, accountingMethod: 'accrual' });
    expect(rows[0]!.afterData).toMatchObject({ simpleMode: true, accountingMethod: 'cash' });
  });

  it('the method can be changed back while it stays on; turning it off leaves the method', async () => {
    await send('PUT', '/api/v1/company/settings', ownerToken, { simpleMode: true }, H());
    const back = await send('PUT', '/api/v1/company/settings', ownerToken, { accountingMethod: 'accrual' }, H());
    expect(back.status, back.raw).toBe(200);
    expect(await stored()).toEqual({ simpleMode: true, method: 'accrual' });
    // Sending simpleMode: true again while on doesn't switch the method.
    await send('PUT', '/api/v1/company/settings', ownerToken, { simpleMode: true }, H());
    expect(await stored()).toEqual({ simpleMode: true, method: 'accrual' });
    await send('PUT', '/api/v1/company/settings', ownerToken, { accountingMethod: 'cash' }, H());
    const off = await send('PUT', '/api/v1/company/settings', ownerToken, { simpleMode: false }, H());
    expect(off.status, off.raw).toBe(200);
    expect(await stored()).toEqual({ simpleMode: false, method: 'cash' });
  });

  it('PUT /company takes it too', async () => {
    const p = await send('PUT', '/api/v1/company', ownerToken, { simpleMode: true }, H());
    expect(p.status, p.raw).toBe(200);
    expect(p.json.company).toMatchObject({ simpleMode: true, accountingMethod: 'cash' });
  });

  it('needs a company settings write: readonly 403; a bookkeeper (default rights) may', async () => {
    const ro = await send('PUT', '/api/v1/company/settings', readonlyToken, { simpleMode: true }, H());
    expect(ro.status, ro.raw).toBe(403);
    expect(await stored()).toEqual({ simpleMode: false, method: 'accrual' });
    const bk = await send('PUT', '/api/v1/company/settings', bookkeeperToken, { simpleMode: true }, H());
    expect(bk.status, bk.raw).toBe(200);
    expect(await stored()).toEqual({ simpleMode: true, method: 'cash' });
  });

  it('a non-boolean is 400', async () => {
    const r = await send('PUT', '/api/v1/company/settings', ownerToken, { simpleMode: 'yes' }, H());
    expect(r.status, r.raw).toBe(400);
  });
});
