// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Who may reset a forgotten closing date password
// (POST /company/closing-password/reset, Q-239). The web app now has a
// "Forgot password" button on it (owner decision 2026-12-22, fourth Q&A), so
// the rule is pinned by route and by role: the company owner or a super
// admin, with their own sign-in password, in both engine modes. The people
// who may set / change / clear the password with the CURRENT one
// (accountant, firm admin of the managing firm) may NOT reset it, even with
// a correct sign-in password. Every reset and every refusal is audited,
// never with a password or a hash. The rule itself is not changed here.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { eq, and } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, companies, auditLog, firms, firmUsers, tenantFirmAssignments, tenantFeatureFlags,
} from '../db/schema/index.js';
import { companyRouter } from './company.routes.js';
import { tbRouter } from './tb.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { _setOwnerOnlyGatesForTests } from '../services/owner-only-gates.js';
import { hashClosingPassword, closingPasswordMatches } from '../services/closing-password.service.js';
import { clearAuthExtension, registerAuthExtension } from '../services/auth-extension.js';

interface Body {
  error?: { code?: string; message?: string }; closingPasswordSet?: boolean; resetNeedsAccountPassword?: boolean;
}

const FORGOTTEN = 'forgotten-closing-pass';
const FRESH = 'fresh-closing-pass-1';
const SIGN_IN = 'my-sign-in-pass-1';
const ROUTE = '/api/v1/company/closing-password/reset';

let server: Server | null = null;
let port = 0;
let tenantId = '';
let companyId = '';
let firmId = '';
let forgottenHash = '';
let signInHash = '';
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

function post(who: string, body: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; json: Body }> {
  return send('POST', ROUTE, who, body, extraHeaders);
}

function send(method: string, path: string, who: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; json: Body }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(body === undefined ? '' : JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1', port, path, method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokens[who]!}`,
        'X-Company-Id': companyId,
        'Content-Length': String(data.length),
        ...extraHeaders,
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

// Everyone has the SAME, correct sign-in password: a refusal below is about
// who is asking, never about a wrong password.
async function seedUser(key: string, role: string, isSuperAdmin = false) {
  const [u] = await db.insert(users).values({
    tenantId, email: `${key}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
    passwordHash: signInHash, role, displayName: key, isSuperAdmin,
  }).returning();
  ids[key] = u!.id;
  tokens[key] = jwt.sign({ userId: u!.id, tenantId, role, isSuperAdmin }, process.env['JWT_SECRET']!, { expiresIn: '10m' });
}

async function storedHash(): Promise<string | null> {
  const [row] = await db.select({ hash: companies.closingPasswordHash }).from(companies).where(eq(companies.id, companyId));
  return row?.hash ?? null;
}

async function auditRows(entityType: string) {
  const rows = await db.select().from(auditLog)
    .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, entityType)));
  return rows.map((r) => ({
    userId: r.userId,
    after: (typeof r.afterData === 'string' ? JSON.parse(r.afterData) : r.afterData) as Record<string, unknown> | null,
  }));
}

async function auditText(): Promise<string> {
  const rows = await db.select().from(auditLog).where(eq(auditLog.tenantId, tenantId));
  return JSON.stringify(rows);
}

const ALLOWED = ['owner', 'superAdmin'] as const;
// Refused by the reset rule itself (they pass the company settings permission).
const REFUSED = ['accountant', 'bookkeeper', 'firmAdminBookkeeper', 'firmStaffBookkeeper'] as const;

beforeAll(async () => {
  _setOwnerOnlyGatesForTests(false); // server mode
  forgottenHash = await hashClosingPassword(FORGOTTEN);
  signInHash = await bcrypt.hash(SIGN_IN, 4);
  const sfx = Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const [t] = await db.insert(tenants).values({ name: 'Password Reset', slug: 'closing-pw-reset-' + sfx }).returning();
  tenantId = t!.id;
  const [c] = await db.insert(companies).values({ tenantId, businessName: 'Password Reset Co', setupComplete: true }).returning();
  companyId = c!.id;
  const [f] = await db.insert(firms).values({ name: 'Managing Firm', slug: 'closing-pw-reset-firm-' + sfx }).returning();
  firmId = f!.id;
  await db.insert(tenantFirmAssignments).values({ tenantId, firmId });
  // For GET /tb/closing-date, the Trial Balance screen's status route.
  await db.insert(tenantFeatureFlags).values({ tenantId, flagKey: 'TRIAL_BALANCE_V1', enabled: true });

  await seedUser('owner', 'owner');
  await seedUser('accountant', 'accountant');
  await seedUser('bookkeeper', 'bookkeeper');
  await seedUser('readonly', 'readonly');
  await seedUser('superAdmin', 'bookkeeper', true);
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
  await db.delete(tenantFeatureFlags).where(eq(tenantFeatureFlags.tenantId, tenantId));
  await db.delete(firmUsers).where(eq(firmUsers.firmId, firmId));
  await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, tenantId));
  await db.delete(firms).where(eq(firms.id, firmId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

beforeEach(async () => {
  _setOwnerOnlyGatesForTests(false);
  await db.update(companies).set({ lockDate: '2026-06-30', closingPasswordHash: forgottenHash })
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
});

describe('forgotten closing date password: who may reset it', () => {
  for (const who of ALLOWED) {
    it(`${who} replaces it with their sign-in password, and can remove it; audited without any password`, async () => {
      const replaced = await post(who, { accountPassword: SIGN_IN, newPassword: FRESH });
      expect(replaced.status, JSON.stringify(replaced.json)).toBe(200);
      expect(replaced.json).toEqual({ closingPasswordSet: true });
      expect(await closingPasswordMatches(await storedHash(), FRESH)).toBe(true);
      expect(await closingPasswordMatches(await storedHash(), FORGOTTEN)).toBe(false);

      const removed = await post(who, { accountPassword: SIGN_IN, newPassword: null });
      expect(removed.status, JSON.stringify(removed.json)).toBe(200);
      expect(removed.json).toEqual({ closingPasswordSet: false });
      expect(await storedHash()).toBeNull();

      const rows = await auditRows('closing_password_reset');
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.userId === ids[who])).toBe(true);
      expect(rows.map((r) => r.after?.['closingDateProtected'])).toEqual([true, false]);
      const text = await auditText();
      for (const secret of [FORGOTTEN, FRESH, SIGN_IN, '$2']) expect(text).not.toContain(secret);
    });
  }

  for (const who of REFUSED) {
    it(`${who} is refused even with a correct sign-in password; nothing changes and the try is audited`, async () => {
      for (const newPassword of [FRESH, null]) {
        const res = await post(who, { accountPassword: SIGN_IN, newPassword });
        expect(res.status, JSON.stringify(res.json)).toBe(403);
        expect(res.json.error?.code).toBe('CLOSING_PASSWORD_OWNER_REQUIRED');
      }
      expect(await storedHash()).toBe(forgottenHash);
      expect(await auditRows('closing_password_reset')).toHaveLength(0);
      const failed = await auditRows('closing_password_failed');
      expect(failed).toHaveLength(2);
      expect(failed.every((r) => r.userId === ids[who] && r.after?.['context'] === 'reset_not_owner')).toBe(true);
      const text = await auditText();
      for (const secret of [FORGOTTEN, FRESH, SIGN_IN, '$2']) expect(text).not.toContain(secret);
    });
  }

  it('read-only is refused by the company settings permission', async () => {
    const res = await post('readonly', { accountPassword: SIGN_IN, newPassword: null });
    expect(res.status).toBe(403);
    expect(await storedHash()).toBe(forgottenHash);
    expect(await auditRows('closing_password_reset')).toHaveLength(0);
  });

  it('the owner with a wrong sign-in password: refused, nothing changes, audited without the password', async () => {
    const res = await post('owner', { accountPassword: 'not-my-sign-in-pass', newPassword: null });
    expect(res.status).toBe(403);
    expect(res.json.error?.code).toBe('ACCOUNT_PASSWORD_INVALID');
    expect(await storedHash()).toBe(forgottenHash);
    const failed = await auditRows('closing_password_reset_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.userId).toBe(ids['owner']);
    expect(await auditText()).not.toContain('not-my-sign-in-pass');
  });

  it('desktop mode: the same rule (owner and super admin only)', async () => {
    _setOwnerOnlyGatesForTests(true);
    for (const who of ['accountant', 'firmAdminBookkeeper']) {
      const res = await post(who, { accountPassword: SIGN_IN, newPassword: null });
      expect(res.status, who).toBe(403);
    }
    expect(await storedHash()).toBe(forgottenHash);
    const ok = await post('owner', { accountPassword: SIGN_IN, newPassword: null });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(await storedHash()).toBeNull();
  });
});

// closing-password-reset-sso-v1 (owner decision 2026-12-23, fifth Q&A): an
// owner whose session came from single sign-on may reset without a sign-in
// password. "Came from single sign-on" is the sign-in extension's own
// record of the session chain (stubbed here by user + chain id), never
// anything the request says. Everyone and everything else is as above.
describe('forgotten closing date password: reset from a single sign-on session', () => {
  const ssoChains = new Set<string>();
  let extensionFails = false;

  // A second session of an already seeded user, with a chain id; `sso`
  // records the chain the way the extension does at its callback.
  function session(key: string, of: string, role: string, opts: { sso: boolean; isSuperAdmin?: boolean }) {
    const sid = crypto.randomUUID();
    tokens[key] = jwt.sign({ userId: ids[of]!, tenantId, role, isSuperAdmin: opts.isSuperAdmin === true, sid },
      process.env['JWT_SECRET']!, { expiresIn: '10m' });
    if (opts.sso) ssoChains.add(`${ids[of]!}:${sid}`);
  }

  beforeAll(() => {
    session('ownerSso', 'owner', 'owner', { sso: true });
    session('ownerPw', 'owner', 'owner', { sso: false });
    session('superAdminSso', 'superAdmin', 'bookkeeper', { sso: true, isSuperAdmin: true });
    session('accountantSso', 'accountant', 'accountant', { sso: true });
    session('bookkeeperSso', 'bookkeeper', 'bookkeeper', { sso: true });
    session('firmAdminSso', 'firmAdminBookkeeper', 'bookkeeper', { sso: true });
    session('readonlySso', 'readonly', 'readonly', { sso: true });
  });

  beforeEach(() => {
    extensionFails = false;
    registerAuthExtension({
      name: 'test-sso',
      mountPath: '/auth',
      handler: (_req, _res, next) => next(),
      isExtensionSession: async ({ userId, sid }) => {
        if (extensionFails) throw new Error('store down');
        return ssoChains.has(`${userId}:${sid}`);
      },
    });
  });

  afterEach(() => clearAuthExtension());

  for (const who of ['ownerSso', 'superAdminSso']) {
    it(`${who}: resets and removes without a sign-in password; audited as sso_session`, async () => {
      const replaced = await post(who, { newPassword: FRESH });
      expect(replaced.status, JSON.stringify(replaced.json)).toBe(200);
      expect(replaced.json).toEqual({ closingPasswordSet: true });
      expect(await closingPasswordMatches(await storedHash(), FRESH)).toBe(true);

      const removed = await post(who, { newPassword: null });
      expect(removed.status, JSON.stringify(removed.json)).toBe(200);
      expect(await storedHash()).toBeNull();

      const rows = await auditRows('closing_password_reset');
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.after?.['method'] === 'sso_session')).toBe(true);
      expect(rows.every((r) => r.userId === ids[who === 'ownerSso' ? 'owner' : 'superAdmin'])).toBe(true);
      const text = await auditText();
      for (const secret of [FORGOTTEN, FRESH, '$2']) expect(text).not.toContain(secret);
    });
  }

  it('the owner on a password session must still send the sign-in password: missing is refused, audited, nothing changes', async () => {
    for (const who of ['ownerPw', 'owner']) { // a chain single sign-on did not make, and a token with no chain
      const res = await post(who, { newPassword: null });
      expect(res.status, who).toBe(400);
      expect(res.json.error?.code).toBe('ACCOUNT_PASSWORD_REQUIRED');
    }
    expect(await storedHash()).toBe(forgottenHash);
    expect(await auditRows('closing_password_reset')).toHaveLength(0);
    const failed = await auditRows('closing_password_failed');
    expect(failed).toHaveLength(2);
    expect(failed.every((r) => r.userId === ids['owner'] && r.after?.['context'] === 'reset_account_password_missing')).toBe(true);

    const wrong = await post('ownerPw', { accountPassword: 'not-my-sign-in-pass', newPassword: null });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error?.code).toBe('ACCOUNT_PASSWORD_INVALID');
    expect(await storedHash()).toBe(forgottenHash);

    const ok = await post('ownerPw', { accountPassword: SIGN_IN, newPassword: null });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const rows = await auditRows('closing_password_reset');
    expect(rows.map((r) => r.after?.['method'])).toEqual(['account_password']);
  });

  it('nothing the browser sends can stand in for the session record', async () => {
    const claims = { newPassword: null, sso: true, signInMethod: 'sso', resetNeedsAccountPassword: false, sessionChainId: 'x' };
    const res = await post('ownerPw', claims, { 'X-Sign-In-Method': 'sso', 'X-SSO': '1' });
    expect(res.status).toBe(400);
    expect(res.json.error?.code).toBe('ACCOUNT_PASSWORD_REQUIRED');
    // An empty password is not "no password".
    const empty = await post('ownerSso', { accountPassword: '', newPassword: null });
    expect(empty.status).toBe(400);
    expect(await storedHash()).toBe(forgottenHash);
  });

  it('a sign-in password that IS sent is checked, also on a single sign-on session', async () => {
    const wrong = await post('ownerSso', { accountPassword: 'not-my-sign-in-pass', newPassword: null });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error?.code).toBe('ACCOUNT_PASSWORD_INVALID');
    expect(await storedHash()).toBe(forgottenHash);
    expect(await auditRows('closing_password_reset_failed')).toHaveLength(1);
  });

  for (const who of ['accountantSso', 'bookkeeperSso', 'firmAdminSso']) {
    it(`${who}: refused on a single sign-on session, with and without a sign-in password`, async () => {
      for (const body of [{ newPassword: null }, { newPassword: FRESH }, { accountPassword: SIGN_IN, newPassword: null }]) {
        const res = await post(who, body);
        expect(res.status, JSON.stringify(body)).toBe(403);
        expect(res.json.error?.code).toBe('CLOSING_PASSWORD_OWNER_REQUIRED');
      }
      expect(await storedHash()).toBe(forgottenHash);
      expect(await auditRows('closing_password_reset')).toHaveLength(0);
      const failed = await auditRows('closing_password_failed');
      expect(failed).toHaveLength(3);
      expect(failed.every((r) => r.after?.['context'] === 'reset_not_owner')).toBe(true);
    });
  }

  it('read-only on a single sign-on session is refused by the company settings permission', async () => {
    const res = await post('readonlySso', { newPassword: null });
    expect(res.status).toBe(403);
    expect(await storedHash()).toBe(forgottenHash);
  });

  it('fails closed: the extension errors, or none is registered', async () => {
    extensionFails = true;
    const down = await post('ownerSso', { newPassword: null });
    expect(down.status).toBe(400);
    expect(down.json.error?.code).toBe('ACCOUNT_PASSWORD_REQUIRED');
    clearAuthExtension();
    const none = await post('ownerSso', { newPassword: null });
    expect(none.status).toBe(400);
    expect(none.json.error?.code).toBe('ACCOUNT_PASSWORD_REQUIRED');
    expect(await storedHash()).toBe(forgottenHash);
    // The sign-in password still works without the extension.
    const ok = await post('ownerSso', { accountPassword: SIGN_IN, newPassword: null });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  });

  it('both status routes tell the screen whether to ask for the sign-in password', async () => {
    for (const path of ['/api/v1/company/closing-password', '/api/v1/tb/closing-date']) {
      const sso = await send('GET', path, 'ownerSso');
      expect(sso.status, path).toBe(200);
      expect(sso.json.resetNeedsAccountPassword, path).toBe(false);
      expect((await send('GET', path, 'ownerPw')).json.resetNeedsAccountPassword, path).toBe(true);
      expect((await send('GET', path, 'owner')).json.resetNeedsAccountPassword, path).toBe(true);
      extensionFails = true;
      expect((await send('GET', path, 'ownerSso')).json.resetNeedsAccountPassword, path).toBe(true);
      extensionFails = false;
    }
    clearAuthExtension();
    for (const path of ['/api/v1/company/closing-password', '/api/v1/tb/closing-date']) {
      expect((await send('GET', path, 'ownerSso')).json.resetNeedsAccountPassword, path).toBe(true);
    }
  });
});
