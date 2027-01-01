// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// closing-password-editors-v1: setting, changing and clearing the closing
// date password (PUT /company/closing-password) follows the rule for the
// closing date itself (canChangeClosingDate). Server mode: owner, super
// admin, the accountant role and a firm admin of the managing firm.
// Before this, in server mode anyone with company settings update who knew
// the current password could change or clear it (a bookkeeper too), while
// only the owner could set the first one. Desktop mode keeps owner / super
// admin only. Every set / change / clear is audited without the password.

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
  tenants, users, companies, auditLog, firms, firmUsers, tenantFirmAssignments,
} from '../db/schema/index.js';
import { companyRouter } from './company.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { _setOwnerOnlyGatesForTests } from '../services/owner-only-gates.js';
import { hashClosingPassword, closingPasswordMatches } from '../services/closing-password.service.js';

interface Body { error?: { code?: string; message?: string }; closingPasswordSet?: boolean }

const CURRENT = 'current-closing-pass';
const NEXT = 'next-closing-pass-1';
const ROUTE = '/api/v1/company/closing-password';

let server: Server | null = null;
let port = 0;
let tenantId = '';
let companyId = '';
let firmId = '';
let otherFirmId = '';
let currentHash = '';
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

function put(who: string, body: unknown): Promise<{ status: number; json: Body }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1', port, path: ROUTE, method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokens[who]!}`,
        'X-Company-Id': companyId,
        'Content-Length': String(data.length),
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
    req.write(data);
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

async function storedHash(): Promise<string | null> {
  const [row] = await db.select({ hash: companies.closingPasswordHash }).from(companies).where(eq(companies.id, companyId));
  return row?.hash ?? null;
}

async function withPassword() {
  await db.update(companies).set({ closingPasswordHash: currentHash })
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
}

async function auditRows(entityType: string) {
  const rows = await db.select().from(auditLog)
    .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, entityType)))
    .orderBy(auditLog.id);
  return rows.map((r) => ({
    userId: r.userId,
    after: (typeof r.afterData === 'string' ? JSON.parse(r.afterData) : r.afterData) as Record<string, unknown> | null,
  }));
}

async function auditText(): Promise<string> {
  const rows = await db.select().from(auditLog).where(eq(auditLog.tenantId, tenantId));
  return JSON.stringify(rows);
}

const ALLOWED = ['owner', 'accountant', 'superAdmin', 'firmAdminBookkeeper'] as const;
const REFUSED = ['bookkeeper', 'firmStaffBookkeeper', 'otherFirmAdminBookkeeper'] as const;

beforeAll(async () => {
  _setOwnerOnlyGatesForTests(false); // server mode
  currentHash = await hashClosingPassword(CURRENT);
  const sfx = Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const [t] = await db.insert(tenants).values({ name: 'Password Editors', slug: 'closing-pw-ed-' + sfx }).returning();
  tenantId = t!.id;
  const [c] = await db.insert(companies).values({ tenantId, businessName: 'Password Editors Co', setupComplete: true }).returning();
  companyId = c!.id;
  const [f] = await db.insert(firms).values({ name: 'Managing Firm', slug: 'closing-pw-firm-' + sfx }).returning();
  firmId = f!.id;
  const [o] = await db.insert(firms).values({ name: 'Other Firm', slug: 'closing-pw-other-' + sfx }).returning();
  otherFirmId = o!.id;
  await db.insert(tenantFirmAssignments).values({ tenantId, firmId });

  await seedUser('owner', 'owner');
  await seedUser('accountant', 'accountant');
  await seedUser('bookkeeper', 'bookkeeper');
  await seedUser('readonly', 'readonly');
  await seedUser('superAdmin', 'bookkeeper', true);
  // Firm people whose role in the company is bookkeeper: only the admin of the MANAGING firm may.
  await seedUser('firmAdminBookkeeper', 'bookkeeper');
  await seedUser('firmStaffBookkeeper', 'bookkeeper');
  await seedUser('otherFirmAdminBookkeeper', 'bookkeeper');
  await db.insert(firmUsers).values({ firmId, userId: ids['firmAdminBookkeeper']!, firmRole: 'firm_admin' });
  await db.insert(firmUsers).values({ firmId, userId: ids['firmStaffBookkeeper']!, firmRole: 'firm_staff' });
  await db.insert(firmUsers).values({ firmId: otherFirmId, userId: ids['otherFirmAdminBookkeeper']!, firmRole: 'firm_admin' });

  const app = express();
  app.use(express.json());
  app.use('/api/v1/company', companyRouter);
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
  await db.delete(firmUsers).where(eq(firmUsers.firmId, otherFirmId));
  await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, tenantId));
  await db.delete(firms).where(eq(firms.id, firmId));
  await db.delete(firms).where(eq(firms.id, otherFirmId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

beforeEach(async () => {
  _setOwnerOnlyGatesForTests(false);
  await db.update(companies).set({ lockDate: '2026-06-30', closingPasswordHash: null })
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
});

describe('closing date password: who may set, change or clear it (server mode)', () => {
  for (const who of ALLOWED) {
    it(`${who} sets, changes and clears it; each is audited without the password`, async () => {
      const set = await put(who, { newPassword: CURRENT });
      expect(set.status, JSON.stringify(set.json)).toBe(200);
      expect(set.json).toEqual({ closingPasswordSet: true });
      expect(await closingPasswordMatches(await storedHash(), CURRENT)).toBe(true);

      const changed = await put(who, { currentPassword: CURRENT, newPassword: NEXT });
      expect(changed.status, JSON.stringify(changed.json)).toBe(200);
      expect(await closingPasswordMatches(await storedHash(), NEXT)).toBe(true);

      const cleared = await put(who, { currentPassword: NEXT, newPassword: null });
      expect(cleared.status, JSON.stringify(cleared.json)).toBe(200);
      expect(cleared.json).toEqual({ closingPasswordSet: false });
      expect(await storedHash()).toBeNull();

      const rows = await auditRows('closing_password');
      expect(rows.map((r) => r.after?.['change'])).toEqual(['set', 'change', 'clear']);
      expect(rows.every((r) => r.userId === ids[who])).toBe(true);
      const text = await auditText();
      expect(text).not.toContain(CURRENT);
      expect(text).not.toContain(NEXT);
      expect(text).not.toContain('$2'); // no bcrypt hash either
    });
  }

  for (const who of REFUSED) {
    it(`${who} who knows the current password can not change or clear it`, async () => {
      await withPassword();
      for (const body of [
        { currentPassword: CURRENT, newPassword: NEXT },
        { currentPassword: CURRENT, newPassword: null },
        // A wrong guess gets the same answer: the route tells them nothing about the password.
        { currentPassword: 'a-wrong-guess-123', newPassword: null },
      ]) {
        const r = await put(who, body);
        expect(r.status, JSON.stringify(r.json)).toBe(403);
        expect(r.json.error?.code).toBe('CLOSING_DATE_ADMIN_ONLY');
      }
      expect(await storedHash()).toBe(currentHash);
      expect(await auditRows('closing_password')).toHaveLength(0);
      const failed = await auditRows('closing_password_failed');
      expect(failed.map((r) => r.after?.['context'])).toEqual([
        'change_password_not_admin', 'change_password_not_admin', 'change_password_not_admin',
      ]);
      expect(failed.every((r) => r.userId === ids[who])).toBe(true);
      expect(await auditText()).not.toContain('a-wrong-guess-123');
    });

    it(`${who} can not set a first password`, async () => {
      const r = await put(who, { newPassword: NEXT });
      expect(r.status, JSON.stringify(r.json)).toBe(403);
      expect(r.json.error?.code).toBe('CLOSING_PASSWORD_OWNER_REQUIRED');
      expect(await storedHash()).toBeNull();
      expect(await auditRows('closing_password')).toHaveLength(0);
    });
  }

  it('a read-only user is refused by the route permission, with or without a password set', async () => {
    expect((await put('readonly', { newPassword: NEXT })).status).toBe(403);
    await withPassword();
    expect((await put('readonly', { currentPassword: CURRENT, newPassword: null })).status).toBe(403);
    expect(await storedHash()).toBe(currentHash);
  });

  it('an allowed person still needs the current password (wrong: 403, audited, nothing changed)', async () => {
    await withPassword();
    const none = await put('accountant', { newPassword: NEXT });
    expect(none.status).toBe(403);
    expect(none.json.error?.code).toBe('CLOSING_PASSWORD_INVALID');
    const wrong = await put('accountant', { currentPassword: 'a-wrong-guess-123', newPassword: null });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error?.code).toBe('CLOSING_PASSWORD_INVALID');
    expect(await storedHash()).toBe(currentHash);
    const failed = await auditRows('closing_password_failed');
    expect(failed.map((r) => r.after?.['context'])).toEqual(['change_password', 'change_password']);
    expect(await auditText()).not.toContain('a-wrong-guess-123');
  });
});

describe('closing date password: desktop mode stays owner or super admin only', () => {
  beforeEach(() => _setOwnerOnlyGatesForTests(true));

  for (const who of ['accountant', 'firmAdminBookkeeper', 'bookkeeper'] as const) {
    it(`${who} can not set, change or clear it`, async () => {
      const first = await put(who, { newPassword: NEXT });
      expect(first.status).toBe(403);
      expect(first.json.error?.code).toBe('CLOSING_PASSWORD_OWNER_REQUIRED');
      await withPassword();
      for (const newPassword of [NEXT, null]) {
        const r = await put(who, { currentPassword: CURRENT, newPassword });
        expect(r.status).toBe(403);
        expect(r.json.error?.code).toBe('CLOSING_DATE_ADMIN_ONLY');
      }
      expect(await storedHash()).toBe(currentHash);
    });
  }

  for (const who of ['owner', 'superAdmin'] as const) {
    it(`${who} sets and clears it`, async () => {
      expect((await put(who, { newPassword: CURRENT })).status).toBe(200);
      expect((await put(who, { currentPassword: CURRENT, newPassword: null })).status).toBe(200);
      expect(await storedHash()).toBeNull();
    });
  }
});
