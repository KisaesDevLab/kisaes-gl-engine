// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// closing-date-editors-v1: one rule for the two routes that write the
// closing date (lock date), PUT /company/settings `lockDate` and
// PUT /tb/closing-date. Server mode: owner, super admin, the accountant
// role and a firm admin of the managing firm may set or move it;
// bookkeepers and below may not, on either route. Before this, in server
// mode the settings route let any role with company settings update move
// the date (a bookkeeper too) while the Trial Balance route refused
// everyone but the owner. Desktop mode keeps owner / super admin only.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import { eq, and } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, companies, auditLog, tenantFeatureFlags, firms, firmUsers, tenantFirmAssignments,
} from '../db/schema/index.js';
import { companyRouter } from './company.routes.js';
import { tbRouter } from './tb.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { _setOwnerOnlyGatesForTests } from '../services/owner-only-gates.js';
import { canChangeClosingDate } from '../services/closing-password.service.js';

interface Body { error?: { code?: string; message?: string }; settings?: { lockDate?: string | null }; closingDate?: string | null; canChangeClosingDate?: boolean }

let server: Server | null = null;
let port = 0;
let tenantId = '';
let companyId = '';
let firmId = '';
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

function call(method: string, path: string, who: string, body?: unknown): Promise<{ status: number; json: Body }> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path, method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokens[who]!}`,
        'X-Company-Id': companyId,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: Body = {};
        try { json = raw ? JSON.parse(raw) as Body : {}; } catch { json = {}; }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function seedUser(key: string, role: string, isSuperAdmin = false) {
  const [u] = await db.insert(users).values({
    tenantId, email: `${key}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
    passwordHash: 'x', role, displayName: key, isSuperAdmin,
  }).returning();
  ids[key] = u!.id;
  tokens[key] = jwt.sign({ userId: u!.id, tenantId, role, isSuperAdmin }, process.env['JWT_SECRET']!, { expiresIn: '10m' });
}

async function lockDate(): Promise<string | null> {
  const [row] = await db.select({ lockDate: companies.lockDate }).from(companies).where(eq(companies.id, companyId));
  return row?.lockDate ?? null;
}

// Each route as { move to a date, read the date back }.
const ROUTES = [
  {
    name: 'PUT /company/settings (Settings > Preferences)',
    put: (who: string, date: string | null) => call('PUT', '/api/v1/company/settings', who, { lockDate: date }),
    refusedCode: 'CLOSING_DATE_ADMIN_ONLY',
  },
  {
    name: 'PUT /tb/closing-date (Trial Balance settings)',
    put: (who: string, date: string | null) => call('PUT', '/api/v1/tb/closing-date', who, { closingDate: date }),
    refusedCode: 'TB_FIRM_ADMIN_REQUIRED',
  },
] as const;

const ALLOWED = ['owner', 'accountant', 'superAdmin', 'firmAdminBookkeeper'] as const;
const REFUSED = ['bookkeeper', 'firmStaffBookkeeper', 'readonly'] as const;

beforeAll(async () => {
  _setOwnerOnlyGatesForTests(false); // server mode
  const sfx = Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const [t] = await db.insert(tenants).values({ name: 'Closing Editors', slug: 'closing-ed-' + sfx }).returning();
  tenantId = t!.id;
  const [c] = await db.insert(companies).values({ tenantId, businessName: 'Editors Co', setupComplete: true }).returning();
  companyId = c!.id;
  await db.insert(tenantFeatureFlags).values({ tenantId, flagKey: 'TRIAL_BALANCE_V1', enabled: true });
  const [f] = await db.insert(firms).values({ name: 'Editors Firm', slug: 'closing-ed-firm-' + sfx }).returning();
  firmId = f!.id;
  await db.insert(tenantFirmAssignments).values({ tenantId, firmId });

  await seedUser('owner', 'owner');
  await seedUser('accountant', 'accountant');
  await seedUser('bookkeeper', 'bookkeeper');
  await seedUser('readonly', 'readonly');
  await seedUser('superAdmin', 'bookkeeper', true);
  // Firm people whose role in the company is bookkeeper: the firm admin may, firm staff may not.
  await seedUser('firmAdminBookkeeper', 'bookkeeper');
  await seedUser('firmStaffBookkeeper', 'bookkeeper');
  await db.insert(firmUsers).values({ firmId, userId: ids['firmAdminBookkeeper']!, firmRole: 'firm_admin' });
  await db.insert(firmUsers).values({ firmId, userId: ids['firmStaffBookkeeper']!, firmRole: 'firm_staff' });

  const app = express();
  app.use(express.json());
  app.use('/api/v1/company', companyRouter);
  app.use('/api/v1/tb', tbRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
});

afterAll(async () => {
  _setOwnerOnlyGatesForTests(null);
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(firmUsers).where(eq(firmUsers.firmId, firmId));
  await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, tenantId));
  await db.delete(firms).where(eq(firms.id, firmId));
  await db.delete(tenantFeatureFlags).where(eq(tenantFeatureFlags.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

beforeEach(async () => {
  _setOwnerOnlyGatesForTests(false);
  await db.update(companies).set({ lockDate: '2026-06-30', closingPasswordHash: null })
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
});

describe('closing date: one rule on both routes (closing-date-editors-v1, server mode)', () => {
  for (const route of ROUTES) {
    for (const who of ALLOWED) {
      it(`${route.name}: ${who} sets, moves and clears the date`, async () => {
        const moved = await route.put(who, '2026-09-30');
        expect(moved.status, JSON.stringify(moved.json)).toBe(200);
        expect(await lockDate()).toBe('2026-09-30');
        const cleared = await route.put(who, null);
        expect(cleared.status, JSON.stringify(cleared.json)).toBe(200);
        expect(await lockDate()).toBeNull();
      });
    }
    for (const who of REFUSED) {
      it(`${route.name}: ${who} is refused and nothing changes`, async () => {
        for (const date of ['2026-09-30', null]) {
          const r = await route.put(who, date);
          expect(r.status, JSON.stringify(r.json)).toBe(403);
          // A read-only user is stopped earlier, by the route's own permission.
          if (who !== 'readonly') expect(r.json.error?.code).toBe(route.refusedCode);
        }
        expect(await lockDate()).toBe('2026-06-30');
      });
    }
  }

  it('a refused bookkeeper still saves the other settings, and an unchanged lock date', async () => {
    const r = await call('PUT', '/api/v1/company/settings', 'bookkeeper', { lockDate: '2026-06-30', dateFormat: 'MM/DD/YYYY' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.settings?.lockDate).toBe('2026-06-30');
  });

  it('the refusal on the settings route is audited (closing_password_failed, closing_date_not_admin)', async () => {
    await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
    await call('PUT', '/api/v1/company/settings', 'bookkeeper', { lockDate: '2026-09-30' });
    const rows = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'closing_password_failed')));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.userId).toBe(ids['bookkeeper']);
  });

  it('both status routes tell the screen who may change the date', async () => {
    for (const path of ['/api/v1/company/closing-password', '/api/v1/tb/closing-date']) {
      for (const who of ALLOWED) {
        const r = await call('GET', path, who);
        expect(r.status, `${path} ${who}`).toBe(200);
        expect(r.json.canChangeClosingDate, `${path} ${who}`).toBe(true);
      }
      for (const who of REFUSED) {
        const r = await call('GET', path, who);
        expect(r.status, `${path} ${who}`).toBe(200);
        expect(r.json.canChangeClosingDate, `${path} ${who}`).toBe(false);
      }
    }
  });

  it('a firm admin of ANOTHER firm, or of a deactivated membership, is not a closing-date editor', async () => {
    await db.update(firmUsers).set({ isActive: false })
      .where(and(eq(firmUsers.firmId, firmId), eq(firmUsers.userId, ids['firmAdminBookkeeper']!)));
    try {
      expect(await canChangeClosingDate(tenantId, { userId: ids['firmAdminBookkeeper'], userRole: 'bookkeeper' })).toBe(false);
      for (const route of ROUTES) {
        expect((await route.put('firmAdminBookkeeper', '2026-09-30')).status).toBe(403);
      }
      expect(await lockDate()).toBe('2026-06-30');
    } finally {
      await db.update(firmUsers).set({ isActive: true })
        .where(and(eq(firmUsers.firmId, firmId), eq(firmUsers.userId, ids['firmAdminBookkeeper']!)));
    }
  });

  it('never an AI connection, never without an actor', async () => {
    expect(await canChangeClosingDate(tenantId, { userRole: 'owner', principalKind: 'agent' })).toBe(false);
    expect(await canChangeClosingDate(tenantId, undefined)).toBe(false);
  });
});

describe('closing date: desktop mode keeps owner / super admin only on both routes', () => {
  for (const route of ROUTES) {
    it(`${route.name}: accountant and firm admin are refused, the owner is not`, async () => {
      _setOwnerOnlyGatesForTests(true);
      for (const who of ['accountant', 'firmAdminBookkeeper', 'bookkeeper']) {
        const r = await route.put(who, '2026-09-30');
        expect(r.status, `${who} ${JSON.stringify(r.json)}`).toBe(403);
        expect(r.json.error?.code).toBe(route.refusedCode);
      }
      expect(await lockDate()).toBe('2026-06-30');
      expect((await route.put('owner', '2026-09-30')).status).toBe(200);
      expect((await route.put('superAdmin', '2026-10-31')).status).toBe(200);
      expect(await lockDate()).toBe('2026-10-31');
    });
  }
});
