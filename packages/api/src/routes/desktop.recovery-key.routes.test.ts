// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Desktop recovery key (U-23, recovery-key-v1) through the REAL app.ts:
// POST /desktop/recover-password and POST /auth/recovery-key/rotate. A key
// works once (the reply carries a fresh one), a wrong key is 401 and audited
// without the key, recovery clears the lockout and ends sessions, rotation
// needs the password and makes the old key fail, and the server mounts
// neither route.
// (/desktop/initialize returning the key: desktop/workspace.test.ts.)

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcrypt';
import { desktopToken } from '../desktop/session.test-support.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { db } from '../db/index.js';
import { auditLog, sessions, tenants, users } from '../db/schema/index.js';

const TOKEN = 'rktest_' + 'k'.repeat(44);
const SLUG = 'rk-routes-test';
const OWNER_EMAIL = `owner-${SLUG}@example.com`;
const BK_EMAIL = `bk-${SLUG}@example.com`;
const CO_PASSWORD = 'co-owner-password-1';

let tenantId = '';
let ownerId = '';
let ownerJwt = '';
let bkJwt = '';
let coOwnerId = '';
let coOwnerJwt = '';

async function cleanup(): Promise<void> {
  const rows = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, SLUG));
  for (const t of rows) {
    const us = await db.select({ id: users.id }).from(users).where(eq(users.tenantId, t.id));
    if (us.length) await db.delete(sessions).where(inArray(sessions.userId, us.map((u) => u.id)));
    await db.delete(auditLog).where(eq(auditLog.tenantId, t.id));
    await db.delete(users).where(eq(users.tenantId, t.id));
  }
  await db.delete(tenants).where(eq(tenants.slug, SLUG));
}

/** A recovery ends the sign-ins, so the tests start with new ones. */
async function signOwnersIn(): Promise<void> {
  ownerJwt = await desktopToken({ userId: ownerId, tenantId, role: 'owner', isSuperAdmin: true });
  coOwnerJwt = await desktopToken({ userId: coOwnerId, tenantId, role: 'owner', isSuperAdmin: false });
}

beforeAll(async () => {
  await cleanup();
  const [tenant] = await db.insert(tenants).values({ name: 'RK Tenant', slug: SLUG }).returning();
  tenantId = tenant!.id;
  const [owner] = await db.insert(users).values({
    tenantId, email: OWNER_EMAIL, passwordHash: await bcrypt.hash('old-password-123', 4), displayName: 'Owner', role: 'owner', isSuperAdmin: true,
  }).returning();
  const [bk] = await db.insert(users).values({
    tenantId, email: BK_EMAIL, passwordHash: 'x', displayName: 'BK', role: 'bookkeeper',
  }).returning();
  // An owner who is not a super admin.
  const [coOwner] = await db.insert(users).values({
    tenantId, email: `co-${SLUG}@example.com`, passwordHash: await bcrypt.hash(CO_PASSWORD, 4), displayName: 'Co-owner', role: 'owner',
  }).returning();
  ownerId = owner!.id;
  coOwnerId = coOwner!.id;
  const secret = process.env['JWT_SECRET']!;
  await signOwnersIn();
  bkJwt = await desktopToken({ userId: bk!.id, tenantId, role: 'bookkeeper', isSuperAdmin: false });
});

afterAll(async () => { await cleanup(); });

afterEach(async () => { (await import('../desktop/profile.js'))._resetDesktopProfileForTests(); });

async function loadApp(mode: 'desktop' | 'server'): Promise<Express> {
  vi.resetModules();
  const profile = await import('../desktop/profile.js');
  if (mode === 'desktop') {
    profile.loadDesktopProfile({ CL_MODE: 'desktop', CL_TOKEN: TOKEN, CL_BIND: '127.0.0.1:0', CL_DATA_DIR: path.join(os.tmpdir(), 'cl-rk-test') });
  } else {
    profile.loadDesktopProfile({});
  }
  return (await import('../app.js')).app;
}

type Call = (p: string, init?: { method?: string; body?: unknown; jwt?: string }) => Promise<{ status: number; text: string; json: any }>;

async function withServer<T>(app: Express, fn: (call: Call) => Promise<T>): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const { setDesktopBoundAddress } = await import('../middleware/desktop-gate.js');
  setDesktopBoundAddress('127.0.0.1', port);
  const call: Call = async (p, init = {}) => {
    const headers: Record<string, string> = { 'x-cl-token': TOKEN };
    if (init.jwt) headers['authorization'] = `Bearer ${init.jwt}`;
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, text, json };
  };
  try {
    return await fn(call);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const recover = (call: Call, recoveryKey: string, newPassword = 'a-brand-new-password-1', email = OWNER_EMAIL) =>
  call('/api/v1/desktop/recover-password', { method: 'POST', body: { email, recoveryKey, newPassword } });

describe('desktop recovery key', () => {
  it('a key works once, clears the lockout, ends sessions and returns a fresh key', async () => {
    const svc = await import('../services/desktop-recovery-key.service.js');
    const key = await svc.issueRecoveryKey(ownerId);
    expect(key).toMatch(/^[A-HJ-NP-Z2-9]{5}(-[A-HJ-NP-Z2-9]{5}){4}$/);
    const stored = (await db.select({ h: users.recoveryKeyHash }).from(users).where(eq(users.id, ownerId)))[0]!.h;
    expect(stored).toBe(svc.hashRecoveryKey(key));
    expect(stored).not.toContain(key.replace(/-/g, ''));
    await db.update(users).set({ loginFailedAttempts: 5, loginLockedUntil: new Date(Date.now() + 60_000), passwordChangeRequired: true })
      .where(eq(users.id, ownerId));
    await db.insert(sessions).values({ userId: ownerId, refreshTokenHash: `rk-${Date.now()}`, expiresAt: new Date(Date.now() + 60_000) } as never);

    const app = await loadApp('desktop');
    await withServer(app, async (call) => {
      // Wrong key: 401, audited without the key.
      const wrong = await recover(call, 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE');
      expect(wrong.status).toBe(401);
      expect(wrong.json.error.code).toBe('INVALID_CREDENTIALS');
      const unknown = await recover(call, key, 'a-brand-new-password-1', `nobody-${SLUG}@example.com`);
      expect(unknown.status).toBe(401);
      expect(unknown.json.error.code).toBe('INVALID_CREDENTIALS');

      // The right key, typed lowercase with spaces.
      const typed = key.toLowerCase().replace(/-/g, ' ');
      const ok = await recover(call, typed);
      expect(ok.status, ok.text).toBe(200);
      expect(ok.json.recovered).toBe(true);
      expect(ok.json.recoveryKey).toMatch(/^[A-HJ-NP-Z2-9]{5}(-[A-HJ-NP-Z2-9]{5}){4}$/);
      expect(ok.json.recoveryKey).not.toBe(key);

      const [u] = await db.select().from(users).where(eq(users.id, ownerId));
      expect(u!.loginFailedAttempts).toBe(0);
      expect(u!.loginLockedUntil).toBeNull();
      expect(u!.passwordChangeRequired).toBe(false);
      expect(u!.recoveryKeyHash).toBe(svc.hashRecoveryKey(ok.json.recoveryKey));
      expect(await bcrypt.compare('a-brand-new-password-1', u!.passwordHash)).toBe(true);
      expect(await db.select().from(sessions).where(eq(sessions.userId, ownerId))).toHaveLength(0);

      // A used key stops working.
      const again = await recover(call, key, 'another-new-password-2');
      expect(again.status).toBe(401);

      // Audit rows: one success, failures with a reason; never the key.
      const rows = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityId, ownerId)));
      const types = rows.map((r) => r.entityType);
      expect(types).toContain('user_password_recovery');
      expect(types).toContain('user_password_recovery_failed');
      const blob = JSON.stringify(rows);
      for (const k of [key, ok.json.recoveryKey]) {
        expect(blob).not.toContain(k);
        expect(blob).not.toContain(k.replace(/-/g, ''));
      }
      expect(blob).not.toContain('a-brand-new-password-1');

      // Rotate: owner gets a new key, the previous one fails; a bookkeeper is 403.
      await signOwnersIn();
      const rot = await call('/api/v1/auth/recovery-key/rotate', { method: 'POST', jwt: ownerJwt, body: { password: 'a-brand-new-password-1' } });
      expect(rot.status, rot.text).toBe(200);
      expect(rot.json.recoveryKey).toMatch(/^[A-HJ-NP-Z2-9]{5}(-[A-HJ-NP-Z2-9]{5}){4}$/);
      expect((await recover(call, ok.json.recoveryKey, 'third-new-password-3')).status).toBe(401);
      const bk = await call('/api/v1/auth/recovery-key/rotate', { method: 'POST', jwt: bkJwt });
      expect(bk.status).toBe(403);
      expect(bk.json.error.code).toBe('OWNER_REQUIRED');
      expect((await recover(call, rot.json.recoveryKey, 'third-new-password-3')).status).toBe(200);
    });
  });

  describe('a new key needs the password', () => {
    const rotate = (call: Call, token: string, body?: unknown) => call('/api/v1/auth/recovery-key/rotate', { method: 'POST', jwt: token, body });
    const PASSWORD = 'rotate-password-123';
    const answer = (r: { status: number; json: any }) => [r.status, r.json?.error?.code];
    const hashOf = async (id: string) => (await db.select({ h: users.recoveryKeyHash }).from(users).where(eq(users.id, id)))[0]!.h;
    const auditsOf = async (type: string) => (await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, type))));

    beforeEach(async () => {
      await signOwnersIn();
      await db.update(users).set({ passwordHash: await bcrypt.hash(PASSWORD, 4) }).where(eq(users.id, ownerId));
      await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
    });

    it('works with the right one, for a super admin and for an owner who is not one', async () => {
      const { hashRecoveryKey } = await import('../services/desktop-recovery-key.service.js');
      const app = await loadApp('desktop');
      await withServer(app, async (call) => {
        for (const [token, id, password] of [[ownerJwt, ownerId, PASSWORD], [coOwnerJwt, coOwnerId, CO_PASSWORD]] as const) {
          const r = await rotate(call, token, { password });
          expect(r.status, r.text).toBe(200);
          expect(Object.keys(r.json)).toEqual(['recoveryKey']);
          expect(await hashOf(id)).toBe(hashRecoveryKey(r.json.recoveryKey));
        }
      });
      const rows = await auditsOf('user_recovery_key');
      expect(rows.map((r) => r.userId).sort()).toEqual([ownerId, coOwnerId].sort());
      expect(JSON.stringify(rows)).not.toContain(PASSWORD);
    });

    it('refuses a wrong or missing one, or another field; the old key still works', async () => {
      const { issueRecoveryKey } = await import('../services/desktop-recovery-key.service.js');
      const key = await issueRecoveryKey(ownerId);
      const before = await hashOf(ownerId);
      const app = await loadApp('desktop');
      await withServer(app, async (call) => {
        expect(answer(await rotate(call, ownerJwt, { password: 'not-my-password' }))).toEqual([400, 'INVALID_CURRENT_PASSWORD']);
        for (const body of [undefined, {}, { password: '' }, { password: PASSWORD, extra: 1 }]) {
          expect(answer(await rotate(call, ownerJwt, body))).toEqual([400, 'VALIDATION_ERROR']);
        }
        expect(await hashOf(ownerId)).toBe(before);
        expect(await auditsOf('user_recovery_key')).toEqual([]);
        const failed = await auditsOf('user_recovery_key_failed');
        expect(failed.map((r) => [r.userId, typeof r.afterData === 'string' ? JSON.parse(r.afterData) : r.afterData]))
          .toEqual([[ownerId, { reason: 'wrong_password' }]]);
        expect(JSON.stringify(failed)).not.toContain('not-my-password');
        const [u] = await db.select().from(users).where(eq(users.id, ownerId));
        expect([u!.loginFailedAttempts, u!.loginLockedUntil]).toEqual([0, null]);
        // Those were five tries: the sixth is refused, whatever the password.
        expect(answer(await rotate(call, ownerJwt, { password: PASSWORD }))).toEqual([429, 'RATE_LIMIT']);
        expect((await recover(call, key)).status).toBe(200);
      });
    });

    it('a bookkeeper is 403, with or without a password', async () => {
      const app = await loadApp('desktop');
      await withServer(app, async (call) => {
        for (const body of [undefined, { password: PASSWORD }]) {
          expect(answer(await rotate(call, bkJwt, body))).toEqual([403, 'OWNER_REQUIRED']);
        }
      });
    });

    it('changes nothing when its audit row cannot be written', async () => {
      const { issueRecoveryKey } = await import('../services/desktop-recovery-key.service.js');
      const key = await issueRecoveryKey(ownerId);
      const app = await loadApp('desktop');
      await withServer(app, async (call) => {
        await db.execute(sql`CREATE FUNCTION refuse_rk_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit refused'; END $$`);
        await db.execute(sql`CREATE TRIGGER refuse_rk_audit BEFORE INSERT ON audit_log FOR EACH ROW WHEN (NEW.entity_type = 'user_recovery_key') EXECUTE FUNCTION refuse_rk_audit()`);
        try {
          expect((await rotate(call, ownerJwt, { password: PASSWORD })).status).toBe(500);
        } finally {
          await db.execute(sql`DROP TRIGGER refuse_rk_audit ON audit_log`);
          await db.execute(sql`DROP FUNCTION refuse_rk_audit()`);
        }
        expect((await recover(call, key)).status).toBe(200);
      });
    });
  });

  it('a short password is 400 and nothing changes', async () => {
    const svc = await import('../services/desktop-recovery-key.service.js');
    const key = await svc.issueRecoveryKey(ownerId);
    const app = await loadApp('desktop');
    await withServer(app, async (call) => {
      const r = await recover(call, key, 'short');
      expect(r.status).toBe(400);
      expect((await recover(call, key)).status).toBe(200);
    });
  });

  it('wrong keys are rate-limited per email', async () => {
    const app = await loadApp('desktop');
    await withServer(app, async (call) => {
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) codes.push((await recover(call, 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ', 'a-brand-new-password-1', BK_EMAIL)).status);
      expect(codes.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
      expect(codes[5]).toBe(429);
    });
  });

  it('the server has neither route', async () => {
    const app = await loadApp('server');
    await withServer(app, async (call) => {
      expect((await recover(call, 'AAAAA')).status).toBe(404);
      expect((await call('/api/v1/auth/recovery-key/rotate', { method: 'POST', jwt: ownerJwt })).status).toBe(404);
    });
  });
});
