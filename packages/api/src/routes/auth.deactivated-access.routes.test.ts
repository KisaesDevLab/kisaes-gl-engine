// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Team > Deactivate must really remove access. One rule
// (authService.resolveSignInContext) decides the client a new session opens
// in, on every sign-in path and on the token refresh:
//   - password                      authService.login
//   - 2FA code                      POST /auth/tfa/verify
//   - 2FA recovery code             POST /auth/tfa/verify-recovery
//   - login link                    magicLinkService.verifyMagicLink
//   - login link + 2FA              POST /auth/magic-link/tfa/verify
//   - passkey                       calls the same resolver (the WebAuthn
//                                   ceremony is not reproduced here)
//   - refresh                       authService.refresh
// and Deactivate itself ends the person's sessions and API keys for that
// client and is audited.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, inArray, like } from 'drizzle-orm';
import type { JwtPayload } from '@kis-books/shared';
import { db } from '../db/index.js';
import {
  tenants, users, sessions, companies, accounts, auditLog, userTenantAccess, apiKeys, magicLinks, passwordResetTokens, tfaConfig,
} from '../db/schema/index.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

// The 2FA code check itself is not under test: '424242' is a good code.
vi.mock('../services/tfa.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tfa.service.js')>();
  return {
    ...actual,
    assertLoginTfaMethodAllowed: vi.fn(async () => undefined),
    verifyCode: vi.fn(async (_userId: string, code: string) => ({ valid: code === '424242' })),
  };
});

const { authRouter } = await import('./auth.routes.js');
const { magicLinkRouter } = await import('./magic-link.routes.js');
const authService = await import('../services/auth.service.js');
const magicLinkService = await import('../services/magic-link.service.js');
const tfaService = await import('../services/tfa.service.js');
const adminService = await import('../services/admin.service.js');

const OWNER_EMAIL = 'deact-access-owner@example.com';
const MEMBER_EMAIL = 'deact-access-member@example.com';
const OTHER_SLUG_PREFIX = 'deact-access-other-';
const REMOVED = /Your access has been removed/;

// Each test registers and signs in several people (bcrypt cost 12 each);
// on a busy machine that alone can pass the 30 s default.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let server: Server | null = null;
let port = 0;

async function cleanDb() {
  const owned = await db.select({ id: users.tenantId }).from(users).where(inArray(users.email, [OWNER_EMAIL, MEMBER_EMAIL]));
  const others = await db.select({ id: tenants.id }).from(tenants).where(like(tenants.slug, `${OTHER_SLUG_PREFIX}%`));
  const tenantIds = [...new Set([...owned, ...others].map((r) => r.id))];
  if (tenantIds.length === 0) return;
  const userIds = db.select({ id: users.id }).from(users).where(inArray(users.tenantId, tenantIds));
  await db.delete(auditLog).where(inArray(auditLog.tenantId, tenantIds));
  await db.delete(apiKeys).where(inArray(apiKeys.tenantId, tenantIds));
  await db.delete(magicLinks).where(inArray(magicLinks.userId, userIds));
  await db.delete(passwordResetTokens).where(inArray(passwordResetTokens.userId, userIds));
  await db.delete(userTenantAccess).where(inArray(userTenantAccess.tenantId, tenantIds));
  await db.delete(userTenantAccess).where(inArray(userTenantAccess.userId, userIds));
  await db.delete(accounts).where(inArray(accounts.tenantId, tenantIds));
  await db.delete(companies).where(inArray(companies.tenantId, tenantIds));
  await db.delete(sessions).where(inArray(sessions.userId, userIds));
  await db.delete(users).where(inArray(users.tenantId, tenantIds));
  await db.delete(tenants).where(inArray(tenants.id, tenantIds));
}

async function startApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/auth/magic-link', magicLinkRouter);
  app.use((err: Error & { statusCode?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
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

type Reply = { status: number; json: { error?: { message?: string; code?: string }; tokens?: { accessToken?: string } } };

function post(pathname: string, body: unknown, token: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        hostname: '127.0.0.1', port, path: pathname, method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Content-Length': String(data.length) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) as Reply['json'] : {} }); }
          catch { resolve({ status: res.statusCode ?? 0, json: {} }); }
        });
      },
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

const claims = (accessToken: string) => jwt.verify(accessToken, env.JWT_SECRET) as JwtPayload;

/** An owner, and a team member invited into the owner's client (their home). */
async function setup() {
  const reg = await authService.register({
    email: OWNER_EMAIL, password: 'password123', displayName: 'Owner', companyName: 'Deactivate Co',
  });
  const invited = await authService.inviteUser(reg.user.tenantId, {
    email: MEMBER_EMAIL, displayName: 'Member', role: 'accountant',
  }, reg.user.id);
  return {
    homeTenantId: reg.user.tenantId,
    ownerId: reg.user.id,
    memberId: invited.user.id,
    password: invited.temporaryPassword!,
  };
}

/** A second client the member can also open, as a bookkeeper. */
async function grantOtherClient(memberId: string): Promise<string> {
  const [other] = await db.insert(tenants).values({ name: 'Other Client', slug: OTHER_SLUG_PREFIX + crypto.randomUUID() }).returning();
  await db.insert(userTenantAccess).values({ userId: memberId, tenantId: other!.id, role: 'bookkeeper', isActive: true });
  return other!.id;
}

async function newLoginLink(memberId: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  await db.insert(magicLinks).values({
    userId: memberId,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    expiresAt: new Date(Date.now() + 10 * 60_000),
  });
  return token;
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

describe('Team > Deactivate: what it ends', () => {
  it('ends the sessions and API keys for that client, audits, and keeps the other client', async () => {
    const { homeTenantId, ownerId, memberId, password } = await setup();
    const otherTenantId = await grantOtherClient(memberId);
    const home = await authService.login({ email: MEMBER_EMAIL, password });
    const inOther = await authService.switchTenant(memberId, otherTenantId);
    const mkKey = (tenantId: string, n: string) => db.insert(apiKeys).values({
      tenantId, userId: memberId, name: n, keyPrefix: 'sk_live_test', keyHash: crypto.randomUUID(), role: 'readonly',
    }).returning();
    const [homeKey] = await mkKey(homeTenantId, 'home key');
    const [otherKey] = await mkKey(otherTenantId, 'other key');

    await authService.deactivateUser(homeTenantId, memberId, ownerId);

    const left = await db.select({ tenantId: sessions.tenantId }).from(sessions).where(eq(sessions.userId, memberId));
    expect(left.map((s) => s.tenantId)).toEqual([otherTenantId]);
    expect((await db.query.apiKeys.findFirst({ where: eq(apiKeys.id, homeKey!.id) }))!.isActive).toBe(false);
    expect((await db.query.apiKeys.findFirst({ where: eq(apiKeys.id, otherKey!.id) }))!.isActive).toBe(true);

    const audit = await db.select().from(auditLog).where(and(
      eq(auditLog.tenantId, homeTenantId), eq(auditLog.entityType, 'user_tenant_access'), eq(auditLog.entityId, memberId),
    ));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.userId).toBe(ownerId);
    expect(JSON.stringify(audit[0]!.afterData)).toContain('sessionsEnded');

    // The home session is gone; the other client's session still refreshes there.
    await expect(authService.refresh(home.tokens.refreshToken)).rejects.toThrow('Invalid refresh token');
    const again = await authService.refresh(inOther.refreshToken);
    expect(claims(again.accessToken).tenantId).toBe(otherTenantId);
  });

  it('refuses deactivating yourself, and reactivation is audited and restores sign-in', async () => {
    const { homeTenantId, ownerId, memberId, password } = await setup();
    await expect(authService.deactivateUser(homeTenantId, memberId, memberId)).rejects.toMatchObject({ code: 'CANNOT_DEACTIVATE_SELF' });

    await authService.deactivateUser(homeTenantId, memberId, ownerId);
    await expect(authService.login({ email: MEMBER_EMAIL, password })).rejects.toThrow(REMOVED);

    await authService.reactivateUser(homeTenantId, memberId, ownerId);
    const ok = await authService.login({ email: MEMBER_EMAIL, password });
    expect(claims(ok.tokens.accessToken).tenantId).toBe(homeTenantId);
    const audit = await db.select().from(auditLog).where(and(
      eq(auditLog.tenantId, homeTenantId), eq(auditLog.entityType, 'user_tenant_access'), eq(auditLog.entityId, memberId),
    ));
    expect(audit).toHaveLength(2);

    await expect(authService.reactivateUser(homeTenantId, crypto.randomUUID(), ownerId)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('Admin > Users switching tenant access off ends sessions and keys the same way', async () => {
    const { homeTenantId, ownerId, memberId, password } = await setup();
    await authService.login({ email: MEMBER_EMAIL, password });
    await db.insert(apiKeys).values({
      tenantId: homeTenantId, userId: memberId, name: 'k', keyPrefix: 'sk_live_test', keyHash: crypto.randomUUID(), role: 'readonly',
    });

    await adminService.toggleTenantAccess(memberId, homeTenantId, ownerId);

    expect(await db.select().from(sessions).where(eq(sessions.userId, memberId))).toHaveLength(0);
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.userId, memberId));
    expect(keys.every((k) => k.isActive === false)).toBe(true);
    await expect(authService.login({ email: MEMBER_EMAIL, password })).rejects.toThrow(REMOVED);
  });
});

describe('the shared sign-in rule (resolveSignInContext)', () => {
  it('home when its row is on; the other client when home is off; refusal when nothing is on', async () => {
    const { homeTenantId, ownerId, memberId } = await setup();
    const member = await authService.getMe(memberId);
    expect(await authService.resolveSignInContext(member)).toEqual({ tenantId: homeTenantId, role: 'accountant' });

    const otherTenantId = await grantOtherClient(memberId);
    expect(await authService.resolveSignInContext(member)).toEqual({ tenantId: homeTenantId, role: 'accountant' });

    await authService.deactivateUser(homeTenantId, memberId, ownerId);
    expect(await authService.resolveSignInContext(member)).toEqual({ tenantId: otherTenantId, role: 'bookkeeper' });

    await db.update(userTenantAccess).set({ isActive: false }).where(eq(userTenantAccess.userId, memberId));
    const refused = await authService.resolveSignInContext(member);
    expect(refused).toBeInstanceOf(AppError);
    expect(refused).toMatchObject({ statusCode: 403, code: 'NO_ACTIVE_ACCESS' });
  });

  it('never refuses a person with no access rows at all, nor a super admin', async () => {
    const { homeTenantId, memberId } = await setup();
    const member = await authService.getMe(memberId);

    // Only an explicit "off" row takes the home client away.
    await db.delete(userTenantAccess).where(eq(userTenantAccess.userId, memberId));
    expect(await authService.resolveSignInContext(member)).toEqual({ tenantId: homeTenantId, role: member.role });

    await db.insert(userTenantAccess).values({ userId: memberId, tenantId: homeTenantId, role: 'accountant', isActive: false });
    expect(await authService.resolveSignInContext({ ...member, isSuperAdmin: true }))
      .toEqual({ tenantId: homeTenantId, role: member.role });
  });
});

describe('a deactivated person on each sign-in path', () => {
  it('password: refused with a clear message when no client is left, else lands in the other client', async () => {
    const { homeTenantId, ownerId, memberId, password } = await setup();
    await authService.deactivateUser(homeTenantId, memberId, ownerId);
    await expect(authService.login({ email: MEMBER_EMAIL, password }))
      .rejects.toMatchObject({ statusCode: 403, code: 'NO_ACTIVE_ACCESS', message: expect.stringMatching(REMOVED) });
    expect(await db.select().from(sessions).where(eq(sessions.userId, memberId))).toHaveLength(0);

    const otherTenantId = await grantOtherClient(memberId);
    const ok = await authService.login({ email: MEMBER_EMAIL, password });
    expect(claims(ok.tokens.accessToken)).toMatchObject({ tenantId: otherTenantId, role: 'bookkeeper' });
  });

  it('2FA code: refused, and with another client lands there (not in the old home client)', async () => {
    const { homeTenantId, ownerId, memberId } = await setup();
    await authService.deactivateUser(homeTenantId, memberId, ownerId);

    const refused = await post('/api/auth/tfa/verify', { code: '424242', method: 'totp' }, tfaService.generateTfaToken(memberId));
    expect(refused.status).toBe(403);
    expect(refused.json.error?.code).toBe('NO_ACTIVE_ACCESS');
    expect(refused.json.error?.message).toMatch(REMOVED);
    expect(await db.select().from(sessions).where(eq(sessions.userId, memberId))).toHaveLength(0);

    const otherTenantId = await grantOtherClient(memberId);
    const ok = await post('/api/auth/tfa/verify', { code: '424242', method: 'totp' }, tfaService.generateTfaToken(memberId));
    expect(ok.status).toBe(200);
    expect(claims(ok.json.tokens!.accessToken!)).toMatchObject({ tenantId: otherTenantId, role: 'bookkeeper' });
  });

  it('2FA recovery code: refused', async () => {
    const { homeTenantId, ownerId, memberId } = await setup();
    await db.update(users).set({
      tfaRecoveryCodesEncrypted: JSON.stringify([await bcrypt.hash('ABCD1234', 4), await bcrypt.hash('EFGH5678', 4)]),
      tfaRecoveryCodesRemaining: 2,
    }).where(eq(users.id, memberId));

    // Still active: the recovery code opens the home client.
    const ok = await post('/api/auth/tfa/verify-recovery', { code: 'ABCD-1234' }, tfaService.generateTfaToken(memberId));
    expect(ok.status).toBe(200);
    expect(claims(ok.json.tokens!.accessToken!)).toMatchObject({ tenantId: homeTenantId, role: 'accountant' });

    await authService.deactivateUser(homeTenantId, memberId, ownerId);
    const refused = await post('/api/auth/tfa/verify-recovery', { code: 'EFGH-5678' }, tfaService.generateTfaToken(memberId));
    expect(refused.status).toBe(403);
    expect(refused.json.error?.code).toBe('NO_ACTIVE_ACCESS');
    expect(await db.select().from(sessions).where(eq(sessions.userId, memberId))).toHaveLength(0);
  });

  it('login link: refused, and with another client lands there', async () => {
    // Login links are a system-wide switch (a global singleton row that the
    // suites share by design, as magic-link.hardening.test.ts does).
    await db.delete(tfaConfig);
    await db.insert(tfaConfig).values({ magicLinkEnabled: true });
    const { homeTenantId, ownerId, memberId } = await setup();
    await authService.deactivateUser(homeTenantId, memberId, ownerId);

    await expect(magicLinkService.verifyMagicLink(await newLoginLink(memberId)))
      .rejects.toMatchObject({ statusCode: 403, code: 'NO_ACTIVE_ACCESS' });
    expect(await db.select().from(sessions).where(eq(sessions.userId, memberId))).toHaveLength(0);

    const otherTenantId = await grantOtherClient(memberId);
    const ok = await magicLinkService.verifyMagicLink(await newLoginLink(memberId));
    expect(ok.loggedIn).toBe(true);
    if (ok.loggedIn) expect(claims(ok.accessToken)).toMatchObject({ tenantId: otherTenantId, role: 'bookkeeper' });
  });

  it('login link + 2FA: refused', async () => {
    const { homeTenantId, ownerId, memberId } = await setup();
    await authService.deactivateUser(homeTenantId, memberId, ownerId);
    const refused = await post('/api/auth/magic-link/tfa/verify', { code: '424242', method: 'totp' },
      tfaService.generateTfaToken(memberId, 'magic_link'));
    expect(refused.status).toBe(403);
    expect(refused.json.error?.code).toBe('NO_ACTIVE_ACCESS');
    expect(await db.select().from(sessions).where(eq(sessions.userId, memberId))).toHaveLength(0);
  });
});

describe('token refresh re-checks the access row', () => {
  const offDirectly = (memberId: string, tenantId: string) =>
    // Straight in the database, so the session survives and refresh itself must refuse.
    db.update(userTenantAccess).set({ isActive: false })
      .where(and(eq(userTenantAccess.userId, memberId), eq(userTenantAccess.tenantId, tenantId)));

  it('an open home-client session cannot refresh once the home row is off', async () => {
    const { homeTenantId, memberId, password } = await setup();
    const login = await authService.login({ email: MEMBER_EMAIL, password });
    await offDirectly(memberId, homeTenantId);

    await expect(authService.refresh(login.tokens.refreshToken))
      .rejects.toMatchObject({ statusCode: 401, code: 'ACCESS_REVOKED', message: expect.stringMatching(REMOVED) });
    // The refused token is spent and no new session was written.
    expect(await db.select().from(sessions).where(eq(sessions.userId, memberId))).toHaveLength(0);
  });

  it('moves to the other client when the home row is off but another is on', async () => {
    const { homeTenantId, memberId, password } = await setup();
    const otherTenantId = await grantOtherClient(memberId);
    const login = await authService.login({ email: MEMBER_EMAIL, password });
    expect(claims(login.tokens.accessToken).tenantId).toBe(homeTenantId);
    await offDirectly(memberId, homeTenantId);

    const refreshed = await authService.refresh(login.tokens.refreshToken);
    expect(claims(refreshed.accessToken)).toMatchObject({ tenantId: otherTenantId, role: 'bookkeeper' });
  });

  it('a session in another client whose access went off does not fall back into a home client that is off', async () => {
    const { homeTenantId, memberId } = await setup();
    const otherTenantId = await grantOtherClient(memberId);
    const inOther = await authService.switchTenant(memberId, otherTenantId);
    await offDirectly(memberId, otherTenantId);
    await offDirectly(memberId, homeTenantId);

    await expect(authService.refresh(inOther.refreshToken)).rejects.toMatchObject({ statusCode: 401, code: 'ACCESS_REVOKED' });
  });

  it('a person with no home access row still refreshes into home', async () => {
    const { homeTenantId, memberId, password } = await setup();
    const login = await authService.login({ email: MEMBER_EMAIL, password });
    await db.delete(userTenantAccess).where(eq(userTenantAccess.userId, memberId));

    const refreshed = await authService.refresh(login.tokens.refreshToken);
    expect(claims(refreshed.accessToken).tenantId).toBe(homeTenantId);
  });
});

describe('a successful password reset clears the lockout (audited)', () => {
  it('unlocks, lets the new password in, and writes user_login_unlocked', async () => {
    const { homeTenantId, memberId, password } = await setup();
    for (let i = 0; i < 5; i++) {
      await expect(authService.login({ email: MEMBER_EMAIL, password: 'wrong-password' })).rejects.toThrow('Invalid email or password');
    }
    await expect(authService.login({ email: MEMBER_EMAIL, password })).rejects.toThrow(/locked/i);

    const token = crypto.randomBytes(32).toString('hex');
    await db.insert(passwordResetTokens).values({
      userId: memberId,
      tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    await authService.resetPassword(token, 'a-brand-new-passphrase-9!');

    const after = await authService.getMe(memberId);
    expect(after.loginFailedAttempts).toBe(0);
    expect(after.loginLockedUntil).toBeNull();
    const ok = await authService.login({ email: MEMBER_EMAIL, password: 'a-brand-new-passphrase-9!' });
    expect(ok.tokens.accessToken).toBeTruthy();

    const audit = await db.select().from(auditLog).where(and(
      eq(auditLog.tenantId, homeTenantId), eq(auditLog.entityType, 'user_login_unlocked'), eq(auditLog.entityId, memberId),
    ));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]!.afterData)).toContain('password_reset');
  });
});
