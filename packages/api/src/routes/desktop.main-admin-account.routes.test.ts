// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The main Admin's account in the desktop app (main-admin-account-v1),
// through the REAL app.ts on its own database: main Admin rights are given at
// first run only, passkeys are not offered, nothing emailed signs a main Admin
// in, and a changed password ends the sign-ins and passkeys before it. The
// same routes in server mode do what they always did (second half).

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import pg from 'pg';
import { MemoryStore } from 'express-rate-limit';
import { startLanEngine, OWNER, type LanEngine } from '../desktop/lan.test-support.js';

const stores: MemoryStore[] = [];
vi.doMock('../utils/rate-limit-store.js', () => ({
  getRateLimitStore: () => { const s = new MemoryStore(); stores.push(s); return s; },
}));
// The two messages that carry a way in; nothing is really sent.
const resetMail = vi.fn(async (_to: string, _token: string) => undefined);
const actionMail = vi.fn(async (_m: { to: string; bodyText: string; cta?: { url: string } }) => undefined);
/** Before each engine: the rest of the module belongs to that engine's database. */
const mockMail = () => vi.doMock('../services/system-email.service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()), sendPasswordResetEmail: resetMail, sendActionEmail: actionMail,
}));

const PASSKEYS = '/api/v1/auth/passkeys';
const SWITCH = '/api/v1/auth/switch-tenant';
const NEW_PASSWORD = 'a-brand-new-password-1';
const UNKNOWN = 'nobody@example.test';
type Reply = { status: number; json: any };

const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const answer = (r: Reply) => [r.status, r.json?.error?.code];
const NOT_OFFERED = [404, 'NOT_AVAILABLE_IN_DESKTOP'];

let e: LanEngine;
let ownerId = '';
let homeId = '';
/** The company the tests work in. */
let companyId = '';

async function addUser(name: string, role: string, superAdmin = false): Promise<{ id: string; email: string; password: string }> {
  const cred = { email: `${name}@example.test`, password: `${name}-password-123` };
  const [u] = await e.query<{ id: string }>(
    `INSERT INTO users (tenant_id, email, password_hash, display_name, role, is_super_admin) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [homeId, cred.email, await bcrypt.hash(cred.password, 4), name, role, superAdmin]);
  for (const t of new Set([homeId, companyId])) {
    await e.query('INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, $3)', [u!.id, t, role]);
  }
  return { id: u!.id, ...cred };
}

async function addPasskey(userId: string): Promise<{ id: string; credentialId: string }> {
  const credentialId = `cred-${crypto.randomUUID()}`;
  const [p] = await e.query<{ id: string }>(
    `INSERT INTO passkeys (user_id, credential_id, public_key, device_name) VALUES ($1, $2, 'cHVibGlj', 'Key') RETURNING id`, [userId, credentialId]);
  return { id: p!.id, credentialId };
}
const passkeyCount = async (userId: string) =>
  Number((await e.query<{ n: string }>('SELECT count(*) n FROM passkeys WHERE user_id = $1', [userId]))[0]!.n);

async function addResetToken(userId: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  await e.query(`INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')`, [userId, sha(token)]);
  return token;
}
async function addMagicLink(userId: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('base64url');
  await e.query(`INSERT INTO magic_links (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '15 minutes')`, [userId, sha(token)]);
  return token;
}
const tokenCount = async (userId: string) =>
  Number((await e.query<{ n: string }>('SELECT count(*) n FROM password_reset_tokens WHERE user_id = $1', [userId]))[0]!.n);
const auditCount = async () => Number((await e.query<{ n: string }>('SELECT count(*) n FROM audit_log'))[0]!.n);
const user = async (id: string) => (await e.query<Record<string, any>>('SELECT * FROM users WHERE id = $1', [id]))[0]!;
const passwordIs = async (id: string, password: string) => bcrypt.compare(password, (await user(id))['password_hash'] as string);

const post = (p: string, body: unknown = {}, jwt?: string) => e.call('host', p, { method: 'POST', body, jwt });
/** Signs in and opens the company. */
async function inCompany(cred: { email: string; password: string } = OWNER): Promise<string> {
  const { accessToken } = await e.login('host', cred);
  const r = await post(SWITCH, { tenantId: companyId }, accessToken);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.tokens.accessToken as string;
}
const refresh = (refreshToken: string) => post('/api/v1/auth/refresh', { refreshToken });
const forgot = (email: string) => post('/api/v1/auth/forgot-password', { email });
const resetWith = (token: string) => post('/api/v1/auth/reset-password', { token, newPassword: NEW_PASSWORD });
const change = (jwt: string, currentPassword: string) => post('/api/v1/auth/change-password', { currentPassword, newPassword: NEW_PASSWORD }, jwt);
const cookieToken = (r: { cookies: string[] }) =>
  decodeURIComponent(r.cookies.map((c) => /^kb_refresh=([^;]+)/.exec(c)?.[1]).find((v) => v) ?? '');

async function everyEmailedWayOn(): Promise<void> {
  await e.query('DELETE FROM tfa_config');
  await e.query('INSERT INTO tfa_config (is_enabled, passkeys_enabled, magic_link_enabled) VALUES (true, true, true)');
}
async function clean(): Promise<void> {
  for (const s of stores) s.resetAll();
  resetMail.mockClear();
  actionMail.mockClear();
  for (const t of ['passkeys', 'password_reset_tokens', 'magic_links', 'sessions', 'tfa_codes']) await e.query(`DELETE FROM ${t}`);
  await e.query(
    `UPDATE users SET password_hash = $2, is_active = true, is_super_admin = true, password_change_required = false, login_failed_attempts = 0,
       login_locked_until = NULL, tfa_enabled = false, tfa_methods = '' WHERE id = $1`, [ownerId, await bcrypt.hash(OWNER.password, 4)]);
}
/** Runs `fn` with console output captured; resolves to what was printed. */
async function printed(fn: () => Promise<unknown>): Promise<string[]> {
  const out: string[] = [];
  const spies = (['log', 'info', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a) => { out.push(a.map(String).join(' ')); }));
  try { await fn(); } finally { spies.forEach((s) => s.mockRestore()); }
  return out;
}

describe('in the desktop app', () => {
  beforeAll(async () => {
    mockMail();
    e = await startLanEngine({ mode: 'desktop' });
    const [u] = await e.query<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM users WHERE email = $1', [OWNER.email]);
    ownerId = u!.id;
    homeId = u!.tenant_id;
    companyId = e.company;
    await everyEmailedWayOn();
  }, 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);

  it('advertises main-admin-account-v1', async () => {
    expect((await e.call('host', '/api/v1/desktop/info')).json.capabilities).toContain('main-admin-account-v1');
  });

  describe('main Admin rights', () => {
    it('are not given or taken away', async () => {
      const other = await addUser('rights-owner', 'owner');
      const second = await addUser('rights-second', 'owner', true);
      const jwt = await inCompany();
      const before = await auditCount();
      for (const [id, is] of [[other.id, false], [second.id, true], [ownerId, true]] as const) {
        expect(answer(await post(`/api/v1/admin/users/${id}/toggle-super-admin`, {}, jwt))).toEqual(NOT_OFFERED);
        expect((await user(id))['is_super_admin']).toBe(is);
      }
      expect(await auditCount()).toBe(before);
      // A second one from before is switched off instead.
      expect((await post(`/api/v1/admin/users/${second.id}/toggle-active`, {}, jwt)).json).toEqual({ isActive: false });
      expect((await post('/api/v1/auth/login', { email: second.email, password: second.password })).status).toBe(403);
    });

    it('no field of a user body gives them', async () => {
      const flags = { isSuperAdmin: true, is_super_admin: true, superAdmin: true };
      const jwt = await inCompany();
      await post('/api/v1/admin/users/create', { email: 'made@example.test', password: 'made-password-123', tenantId: companyId, role: 'owner', ...flags }, jwt);
      await post('/api/v1/company/invite-user', { email: 'invited@example.test', displayName: 'Invited', role: 'accountant', ...flags }, jwt);
      const other = await addUser('flags', 'accountant');
      await e.call('host', `/api/v1/company/users/${other.id}`, { method: 'PATCH', jwt, body: { displayName: 'Renamed', role: 'owner', ...flags } });
      await post(`/api/v1/admin/users/${other.id}/set-role`, { role: 'owner', ...flags }, jwt);
      await post(`/api/v1/admin/users/${other.id}/grant-tenant-access`, { tenantId: companyId, role: 'owner', ...flags }, jwt);
      await e.call('host', '/api/v1/users/me/login-preference', { method: 'PUT', jwt: await inCompany(other), body: { preferredLoginMethod: 'password', ...flags } });
      const admins = await e.query<{ email: string }>("SELECT email FROM users WHERE is_super_admin AND email IN ('made@example.test', 'invited@example.test', 'flags@example.test')");
      expect(admins).toEqual([]);
      expect(await e.query("SELECT 1 FROM users WHERE email IN ('made@example.test', 'invited@example.test')")).toHaveLength(2);
    });

    it('self-registration and the setup wizard are not offered', async () => {
      expect(answer(await post('/api/v1/auth/register', { email: 'x@example.test', password: 'some-password-123', displayName: 'X', companyName: 'X' }))).toEqual(NOT_OFFERED);
      expect(answer(await post('/api/setup/initialize', {}))).toEqual(NOT_OFFERED);
      expect(answer(await post('/api/v1/desktop/initialize', { admin: { ...OWNER, email: 'x@example.test' } }))).toEqual([409, 'ALREADY_INITIALIZED']);
    });

    it('the admin password reset is for people who are not a main Admin', async () => {
      const second = await addUser('reset-second', 'owner', true);
      const other = await addUser('reset-other', 'bookkeeper');
      const jwt = await inCompany();
      const set = (id: string) => post(`/api/v1/admin/users/${id}/reset-password`, { password: NEW_PASSWORD }, jwt);
      expect(answer(await set(second.id))).toEqual([403, 'SUPER_ADMIN_TARGET']);
      expect(await passwordIs(second.id, second.password)).toBe(true);
      expect(answer(await set(ownerId))).toEqual([403, 'CANNOT_TARGET_SELF']);
      expect((await set(other.id)).status).toBe(200);
      expect(await passwordIs(other.id, NEW_PASSWORD)).toBe(true);
    });
  });

  describe('passkeys', () => {
    it('are not offered: neither step of adding one or of signing in with one', async () => {
      const earlier = await addPasskey(ownerId);
      const jwt = await inCompany();
      expect(answer(await post(`${PASSKEYS}/register/options`, {}, jwt))).toEqual(NOT_OFFERED);
      expect(answer(await post(`${PASSKEYS}/register/verify`, { response: {}, name: 'x' }, jwt))).toEqual(NOT_OFFERED);
      expect(answer(await post(`${PASSKEYS}/login/options`, { email: OWNER.email }))).toEqual(NOT_OFFERED);
      expect(answer(await post(`${PASSKEYS}/login/options`))).toEqual(NOT_OFFERED);
      expect(answer(await post(`${PASSKEYS}/login/verify`, { id: earlier.credentialId, response: { clientDataJSON: 'e30' } }))).toEqual(NOT_OFFERED);
      const { loginMethods } = (await e.call('host', '/api/v1/auth/methods')).json;
      expect(loginMethods).toEqual({ password: true, magicLink: false, passkey: false });
    });

    it('one from before is listed and removed by its user', async () => {
      const mine = await addPasskey(ownerId);
      const jwt = await inCompany();
      expect((await e.call('host', `${PASSKEYS}/me`, { jwt })).json.passkeys).toEqual([expect.objectContaining({ id: mine.id })]);
      expect((await e.call('host', `${PASSKEYS}/me/${mine.id}`, { method: 'DELETE', jwt })).json).toEqual({ removed: true });
      expect(await passkeyCount(ownerId)).toBe(0);
    });

    const lastAudit = async (type: string) => JSON.parse(
      (await e.query<{ after_data: string }>('SELECT after_data FROM audit_log WHERE entity_type = $1 ORDER BY created_at DESC LIMIT 1', [type]))[0]!.after_data);

    it('go with the old password: a password change, the recovery key, an admin reset, a temporary password, an emailed reset', async () => {
      const bystander = await addUser('bystander', 'owner');
      await addPasskey(bystander.id);
      const person = await addUser('person', 'accountant');

      await addPasskey(ownerId);
      await addPasskey(ownerId);
      expect((await change(await inCompany(), OWNER.password)).status).toBe(200);
      expect(await passkeyCount(ownerId)).toBe(0);
      expect(await lastAudit('user_password_change')).toEqual({ sessionsRevoked: true, passkeysRemoved: 2 });

      await addPasskey(ownerId);
      const key = await (await import('../services/desktop-recovery-key.service.js')).issueRecoveryKey(ownerId);
      expect((await post('/api/v1/desktop/recover-password', { email: OWNER.email, recoveryKey: key, newPassword: OWNER.password })).status).toBe(200);
      expect(await passkeyCount(ownerId)).toBe(0);
      expect(await lastAudit('user_password_recovery')).toMatchObject({ sessionsRevoked: true, passkeysRemoved: 1 });

      const jwt = await inCompany();
      await addPasskey(person.id);
      expect((await post(`/api/v1/admin/users/${person.id}/reset-password`, { password: NEW_PASSWORD }, jwt)).status).toBe(200);
      expect(await passkeyCount(person.id)).toBe(0);

      await addPasskey(person.id);
      expect((await post(`/api/v1/company/users/${person.id}/temporary-password`, {}, jwt)).status).toBe(200);
      expect(await passkeyCount(person.id)).toBe(0);

      await addPasskey(person.id);
      expect((await resetWith(await addResetToken(person.id))).status).toBe(200);
      expect(await passkeyCount(person.id)).toBe(0);

      expect(await passkeyCount(bystander.id)).toBe(1);
    });

    it('stay when the change does not go through', async () => {
      await addPasskey(ownerId);
      expect(answer(await change(await inCompany(), 'not-the-password-1'))).toEqual([400, 'INVALID_CURRENT_PASSWORD']);
      const key = await (await import('../services/desktop-recovery-key.service.js')).issueRecoveryKey(ownerId);
      await e.query(`CREATE FUNCTION refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit refused'; END $$`);
      await e.query(`CREATE TRIGGER refuse BEFORE INSERT ON audit_log FOR EACH ROW WHEN (NEW.entity_type = 'user_password_recovery') EXECUTE FUNCTION refuse_audit()`);
      try {
        expect((await post('/api/v1/desktop/recover-password', { email: OWNER.email, recoveryKey: key, newPassword: NEW_PASSWORD })).status).toBe(500);
      } finally {
        await e.query('DROP TRIGGER refuse ON audit_log');
        await e.query('DROP FUNCTION refuse_audit()');
      }
      expect(await passkeyCount(ownerId)).toBe(1);
      expect(await passwordIs(ownerId, OWNER.password)).toBe(true);
    });
  });

  describe('emailed links', () => {
    it('forgot-password answers a main Admin as an unknown address, and does as little', async () => {
      const seen: unknown[] = [];
      for (const email of [UNKNOWN, OWNER.email, ` ${OWNER.email.toUpperCase()} `.trim()]) {
        const before = await auditCount();
        let r: Reply | undefined;
        const out = await printed(async () => { r = await forgot(email); });
        seen.push({ status: r!.status, json: r!.json, lines: out.filter((l) => !l.includes('forgot-password')).length, audits: (await auditCount()) - before });
      }
      expect(seen[1]).toEqual(seen[0]);
      expect(seen[2]).toEqual(seen[0]);
      expect(seen[0]).toMatchObject({ status: 200, audits: 0 });
      expect(await tokenCount(ownerId)).toBe(0);
      expect(resetMail).not.toHaveBeenCalled();
    });

    it('forgot-password runs the same queries for a main Admin as for an unknown address', async () => {
      const { pool } = await import('../db/index.js');
      const queries = async (email: string) => {
        const spy = vi.spyOn(pool, 'query');
        try {
          await (await import('../services/auth.service.js')).forgotPassword(email);
          return spy.mock.calls.map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] as { text: string }).text));
        } finally { spy.mockRestore(); }
      };
      const unknown = await queries(UNKNOWN);
      expect(unknown).toHaveLength(1);
      expect(await queries(OWNER.email)).toEqual(unknown);
    });

    it('a reset link made before is refused for a main Admin, as an unknown one', async () => {
      const token = await addResetToken(ownerId);
      const refused = await resetWith(token);
      expect(refused.status).toBe(400);
      expect(refused.json).toEqual((await resetWith('f'.repeat(64))).json);
      // Whatever state it is in.
      await e.query(`UPDATE password_reset_tokens SET expires_at = now() - interval '1 minute'`);
      expect((await resetWith(token)).json).toEqual(refused.json);
      expect(await passwordIs(ownerId, OWNER.password)).toBe(true);
    });

    it('an Admin cannot have one sent to a main Admin', async () => {
      const second = await addUser('mail-second', 'owner', true);
      const jwt = await inCompany();
      for (const id of [ownerId, second.id]) {
        expect(answer(await post(`/api/v1/admin/users/${id}/send-password-reset`, {}, jwt))).toEqual([403, 'SUPER_ADMIN_TARGET']);
        expect(answer(await post(`/api/v1/company/users/${id}/send-password-reset`, {}, jwt))[0]).toBe(403);
        expect(await tokenCount(id)).toBe(0);
      }
      expect(resetMail).not.toHaveBeenCalled();
    });

    it('everyone else gets and uses a reset link as before', async () => {
      const other = await addUser('mail-other', 'bookkeeper');
      expect((await forgot(other.email)).json).toEqual((await forgot(UNKNOWN)).json);
      expect(resetMail).toHaveBeenCalledTimes(1);
      const [to, token] = resetMail.mock.calls[0]!;
      expect(to).toBe(other.email);
      expect((await resetWith(token)).status).toBe(200);
      expect(await passwordIs(other.id, NEW_PASSWORD)).toBe(true);
      // Also when an Admin has it sent.
      expect((await post(`/api/v1/admin/users/${other.id}/send-password-reset`, {}, await inCompany())).status).toBe(200);
      expect(resetMail).toHaveBeenCalledTimes(2);
    });

    it('sign-in links are not offered to anyone', async () => {
      const token = await addMagicLink(ownerId);
      for (const email of [OWNER.email, UNKNOWN]) {
        expect(answer(await post('/api/v1/auth/magic-link/send', { email }))).toEqual(NOT_OFFERED);
      }
      expect(answer(await e.call('host', `/api/v1/auth/magic-link/verify?token=${token}`))).toEqual(NOT_OFFERED);
      expect(await e.query('SELECT 1 FROM sessions')).toEqual([]);
    });

    it('behind the route too, a main Admin is an unknown address and a link made before is not valid', async () => {
      const magic = await import('../services/magic-link.service.js');
      let known: unknown;
      const out = await printed(async () => { known = await magic.sendMagicLink(OWNER.email, '127.0.0.1', 'test'); });
      expect(known).toEqual(await magic.sendMagicLink(UNKNOWN, '127.0.0.1', 'test'));
      expect(out).toEqual([]);
      expect(await e.query('SELECT 1 FROM magic_links')).toEqual([]);
      expect(actionMail).not.toHaveBeenCalled();

      const token = await addMagicLink(ownerId);
      const why = (t: string) => magic.verifyMagicLink(t).then(() => 'signed in', (err: Error) => err.message);
      expect(await why(token)).toBe(await why('unknown-token'));
      expect(await e.query('SELECT 1 FROM sessions')).toEqual([]);
    });
  });

  describe('the password stays the first step', () => {
    it('an emailed code is only a second step after it', async () => {
      await e.query(`UPDATE users SET tfa_enabled = true, tfa_methods = 'email' WHERE id = $1`, [ownerId]);
      const wrong = await post('/api/v1/auth/login', { email: OWNER.email, password: 'not-the-password-1' });
      expect(wrong.status).toBe(401);
      expect(wrong.json.tfa_token).toBeUndefined();
      expect((await post('/api/v1/auth/tfa/send-code', { method: 'email' })).status).toBe(401);
      expect((await post('/api/v1/auth/tfa/verify', { method: 'email', code: '123456' })).status).toBe(401);
      expect(actionMail).not.toHaveBeenCalled();

      const right = await post('/api/v1/auth/login', { email: OWNER.email, password: OWNER.password });
      expect(right.json).toMatchObject({ tfa_required: true, available_methods: ['email'] });
      expect((await post('/api/v1/auth/tfa/send-code', { method: 'email' }, right.json.tfa_token)).status).toBe(200);
      const code = /is: (\d+)/.exec(actionMail.mock.calls[0]![0].bodyText)![1]!;
      expect((await post('/api/v1/auth/tfa/verify', { method: 'email', code }, right.json.tfa_token)).status).toBe(200);
    });

    it('a main Admin\'s email is not changed from the Team page', async () => {
      const jwt = await inCompany();
      const r = await e.call('host', `/api/v1/company/users/${ownerId}`, { method: 'PATCH', jwt, body: { email: 'elsewhere@example.test' } });
      expect(answer(r)).toEqual([403, 'USER_MANAGED_ELSEWHERE']);
      expect((await user(ownerId))['email']).toBe(OWNER.email);
    });
  });

  describe('a sign-in ends with the old password', () => {
    const recover = async (newPassword = NEW_PASSWORD) => {
      const key = await (await import('../services/desktop-recovery-key.service.js')).issueRecoveryKey(ownerId);
      return () => post('/api/v1/desktop/recover-password', { email: OWNER.email, recoveryKey: key, newPassword });
    };

    it.each(['a password change', 'the recovery key'])('after %s an earlier access token opens no new session', async (how) => {
      const old = await e.login('host');
      const oldInCompany = await inCompany();
      if (how === 'a password change') expect((await change(await inCompany(), OWNER.password)).status).toBe(200);
      else expect((await (await recover())()).status).toBe(200);
      const live = await e.query('SELECT 1 FROM sessions');

      expect(answer(await refresh(old.refreshToken))[0]).toBe(401);
      for (const [path, jwt] of [[SWITCH, old.accessToken], [SWITCH, oldInCompany], ['/api/v2/tenants/switch', oldInCompany]] as const) {
        expect(answer(await post(path, { tenantId: companyId }, jwt)), path).toEqual([401, 'SESSION_REVOKED']);
      }
      expect(await e.query('SELECT 1 FROM sessions')).toHaveLength(live.length);
    });

    it('a live sign-in switches companies as before, with its refresh token or without', async () => {
      const t = await e.login('host');
      const bare = await post(SWITCH, { tenantId: companyId }, t.accessToken);
      expect(bare.status).toBe(200);
      expect((await refresh(cookieToken(bare))).status).toBe(200);
      const withCookie = await e.call('host', SWITCH, {
        method: 'POST', jwt: t.accessToken, body: { tenantId: companyId }, headers: { cookie: `kb_refresh=${encodeURIComponent(t.refreshToken)}` },
      });
      expect(withCookie.status).toBe(200);
      expect((await refresh(cookieToken(withCookie))).status).toBe(200);
      expect((await refresh(t.refreshToken)).status).toBe(401);
    });

    /** Holds `lock` on the database, starts `first` then `second` once `first` waits, and lets go. */
    async function overlap(lock: string, params: unknown[], first: () => Promise<Reply>, second: () => Promise<Reply>): Promise<Reply[]> {
      const c = new pg.Client({ connectionString: e.dbUrl });
      await c.connect();
      const waiting = async (n: number) => {
        for (let i = 0; i < 200; i++) {
          const [r] = await e.query<{ n: string }>(
            `SELECT count(*) n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
          if (Number(r!.n) >= n) return;
          await new Promise((res) => setTimeout(res, 25));
        }
        throw new Error(`fewer than ${n} waiting`);
      };
      try {
        await c.query('BEGIN');
        await c.query(lock, params);
        const a = first();
        await waiting(1);
        const b = second();
        await waiting(2);
        await c.query('COMMIT');
        return await Promise.all([a, b]);
      } finally {
        await c.end();
      }
    }

    it.each(['a refresh', 'a company switch'])('%s that is under way when the password changes does not outlive it', async (what) => {
      const t = await e.login('host');
      const go = await recover();
      const [mid, done] = what === 'a refresh'
        ? await overlap('LOCK TABLE user_tenant_access IN ACCESS EXCLUSIVE MODE', [], () => refresh(t.refreshToken), go)
        : await overlap('SELECT 1 FROM user_tenant_access WHERE user_id = $1 AND tenant_id = $2 FOR UPDATE', [ownerId, companyId],
          () => post(SWITCH, { tenantId: companyId }, t.accessToken), go);
      expect(done!.status, JSON.stringify(done!.json)).toBe(200);
      expect(await e.query('SELECT 1 FROM sessions WHERE user_id = $1', [ownerId])).toEqual([]);
      if (mid!.status === 200) expect((await refresh(cookieToken(mid as never))).status).toBe(401);
    });

    it('a password change ends every sign-in in the same transaction', async () => {
      const t = await e.login('host');
      const [mid, done] = await overlap('LOCK TABLE user_tenant_access IN ACCESS EXCLUSIVE MODE', [], () => refresh(t.refreshToken),
        async () => {
          await (await import('../services/auth.service.js')).changePassword(ownerId, { currentPassword: OWNER.password, newPassword: NEW_PASSWORD });
          return { status: 200, json: null };
        });
      expect([mid!.status, done!.status]).toEqual([200, 200]);
      expect(await e.query('SELECT 1 FROM sessions WHERE user_id = $1', [ownerId])).toEqual([]);
    });
  });
});

describe('in server mode nothing changes', () => {
  beforeAll(async () => {
    mockMail();
    e = await startLanEngine({ mode: 'server' });
    const [t] = await e.query<{ id: string }>(`INSERT INTO tenants (name, slug) VALUES ('Server Co', 'server-co') RETURNING id`);
    homeId = t!.id;
    companyId = homeId;
    ownerId = (await addUser('server-admin', 'owner', true)).id;
    await e.query('UPDATE users SET email = $2 WHERE id = $1', [ownerId, OWNER.email]);
    await everyEmailedWayOn();
  }, 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);
  const signIn = async () => (await e.login('host')).accessToken;

  it('super admin rights are switched on and off', async () => {
    const other = await addUser('server-rights', 'owner');
    const jwt = await signIn();
    expect((await post(`/api/v1/admin/users/${other.id}/toggle-super-admin`, {}, jwt)).json).toEqual({ isSuperAdmin: true });
    expect((await user(other.id))['is_super_admin']).toBe(true);
    expect((await post(`/api/v1/admin/users/${other.id}/toggle-super-admin`, {}, jwt)).json).toEqual({ isSuperAdmin: false });
  });

  it('a super admin sets another\'s password', async () => {
    const other = await addUser('server-reset', 'owner', true);
    await addPasskey(other.id);
    expect((await post(`/api/v1/admin/users/${other.id}/reset-password`, { password: NEW_PASSWORD }, await signIn())).json).toEqual({ message: 'Password reset' });
    expect(await passwordIs(other.id, NEW_PASSWORD)).toBe(true);
    expect(await passkeyCount(other.id)).toBe(1);
  });

  it('passkeys are offered', async () => {
    const jwt = await signIn();
    const options = await post(`${PASSKEYS}/register/options`, {}, jwt);
    expect(options.status).toBe(200);
    expect(options.json.challenge).toEqual(expect.any(String));
    expect((await post(`${PASSKEYS}/register/verify`, { response: {} }, jwt)).status).toBe(400);
    expect((await post(`${PASSKEYS}/login/options`, { email: OWNER.email })).json.challenge).toEqual(expect.any(String));
    expect((await post(`${PASSKEYS}/login/verify`, { id: 'unknown', response: {} })).json.error.message).toBe('Passkey not recognized.');
    expect((await e.call('host', '/api/v1/auth/methods')).json.loginMethods).toMatchObject({ password: true, passkey: true });
  });

  it('passkeys stay through a password change and an emailed reset, and its audit row is as it was', async () => {
    await addPasskey(ownerId);
    expect((await change(await signIn(), OWNER.password)).status).toBe(200);
    expect((await resetWith(await addResetToken(ownerId))).status).toBe(200);
    expect(await passkeyCount(ownerId)).toBe(1);
    const [row] = await e.query<{ after_data: string }>(`SELECT after_data FROM audit_log WHERE entity_type = 'user_password_change'`);
    expect(JSON.parse(row!.after_data)).toEqual({ sessionsRevoked: true });
  });

  it('a super admin is emailed a reset link and uses it, and an Admin has one sent', async () => {
    expect((await forgot(OWNER.email)).json).toEqual({ message: 'If an account exists with that email, a reset link has been sent' });
    expect(await tokenCount(ownerId)).toBe(1);
    expect(resetMail).toHaveBeenCalledTimes(1);
    expect((await resetWith(resetMail.mock.calls[0]![1])).json).toEqual({ message: 'Password has been reset' });
    const { accessToken } = await e.login('host', { email: OWNER.email, password: NEW_PASSWORD });
    expect((await post(`/api/v1/admin/users/${ownerId}/send-password-reset`, {}, accessToken)).json)
      .toEqual({ message: `Password reset email sent to ${OWNER.email}` });
    expect(resetMail).toHaveBeenCalledTimes(2);
  });

  it('a super admin signs in with an emailed link', async () => {
    expect((await post('/api/v1/auth/magic-link/send', { email: OWNER.email })).json).toEqual({ sent: true, expiresInMinutes: 15 });
    const token = new URL(actionMail.mock.calls[0]![0].cta!.url).searchParams.get('token')!;
    expect((await e.call('host', `/api/v1/auth/magic-link/verify?token=${token}`)).json).toMatchObject({ valid: true, loggedIn: true });
  });

  it('an access token switches tenants until it expires', async () => {
    const old = await e.login('host');
    expect((await change(await signIn(), OWNER.password)).status).toBe(200);
    expect((await post(SWITCH, { tenantId: companyId }, old.accessToken)).status).toBe(200);
  });
});
