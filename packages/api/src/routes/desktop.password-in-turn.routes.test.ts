// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Desktop: a password that is checked and a password that is set take turns
// (main-admin-account-v1), through the REAL app.ts on its own database, with
// and without LAN mode. A sign-in, its second step, a password change and a
// failed try hold for the password they were checked against only; after a
// recovery the new password signs in at once. The timing is forced by holding
// a lock until the requests wait for it, in a known order. The last part is
// the same routes in server mode.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import jsonwebtoken from 'jsonwebtoken';
import pg from 'pg';
import { MemoryStore } from 'express-rate-limit';
import { startLanEngine, OWNER, type LanEngine } from '../desktop/lan.test-support.js';

const KID = 'r2026a';
const signer = crypto.generateKeyPairSync('ed25519');
vi.doMock('../desktop/portal-reset-keys.js', () => ({
  PORTAL_RESET_KEYS: [{ kid: KID, publicKey: signer.publicKey.export({ format: 'jwk' }).x! }],
}));
const stores = new Map<string, MemoryStore[]>();
vi.doMock('../utils/rate-limit-store.js', () => ({
  getRateLimitStore: (name: string) => {
    const s = new MemoryStore();
    stores.set(name, [...(stores.get(name) ?? []), s]);
    return s;
  },
}));
/** The minute limit on every sign-in route has its own tests. */
const nextMinute = () => stores.get('auth')!.forEach((s) => { s.resetAll(); });

const FIRM = 'firm_01JABCDEFGHJKMNPQRSTVWXYZ0';
const NEW_PASSWORD = 'a-brand-new-password-1';
const CHANGED = 'changed-password-77';
const CODE = '123456';
const RECOVERY_CODE = 'ABCD-1234';

type Reply = { status: number; json: any; cookies: string[] };
type Request = () => Promise<Reply>;
const answer = (r: Reply) => [r.status, r.json?.error?.code];
const WRONG_PASSWORD = { message: 'Invalid email or password', code: 'INVALID_CREDENTIALS' };
const STALE_TOKEN = { message: 'Invalid or expired TFA token' };

let e: LanEngine;
let ownerId = '';

const post = (p: string, body: unknown = {}, jwt?: string): Promise<Reply> => e.call('host', p, { method: 'POST', body, jwt });
const signIn = (password = OWNER.password, email = OWNER.email) => post('/api/v1/auth/login', { email, password });
const change = (jwt: string) => post('/api/v1/auth/change-password', { currentPassword: OWNER.password, newPassword: CHANGED }, jwt);
const refresh = (refreshToken: string) => post('/api/v1/auth/refresh', { refreshToken });
const cookieToken = (r: Reply) => decodeURIComponent(r.cookies.map((c) => /^kb_refresh=([^;]+)/.exec(c)?.[1]).find((v) => v) ?? '');

const user = async (id = ownerId) => (await e.query<Record<string, any>>('SELECT * FROM users WHERE id = $1', [id]))[0]!;
const passwordIs = async (password: string, id = ownerId) => bcrypt.compare(password, (await user(id))['password_hash']);
const sessionCount = async (id = ownerId) => (await e.query('SELECT 1 FROM sessions WHERE user_id = $1', [id])).length;
const auditRows = async (type: string, action = 'update') =>
  (await e.query('SELECT 1 FROM audit_log WHERE entity_type = $1 AND action = $2', [type, action])).length;

/** The two ways back in without the password, each ready to be used once. */
const RECOVERIES = {
  'a portal reset': async (): Promise<Request> => {
    const { accessToken } = await e.login('host');
    const link = await e.call('host', '/api/v1/auth/portal-reset',
      { method: 'PUT', jwt: accessToken, body: { firmId: FIRM, firmName: 'Example CPA', password: OWNER.password } });
    expect(link.status, JSON.stringify(link.json)).toBe(200);
    const { requestCode } = (await post('/api/v1/desktop/portal-reset/request')).json;
    const signature = crypto.sign(null, Buffer.from(`VMFC1.${KID}.${FIRM}.${requestCode}`, 'ascii'), signer.privateKey).toString('base64url');
    return () => post('/api/v1/desktop/portal-reset/complete', { resetCode: `VMFC1.${KID}.${signature}`, newPassword: NEW_PASSWORD });
  },
  'the recovery key': async (): Promise<Request> => {
    const recoveryKey = await (await import('../services/desktop-recovery-key.service.js')).issueRecoveryKey(ownerId);
    return () => post('/api/v1/desktop/recover-password', { email: OWNER.email, recoveryKey, newPassword: NEW_PASSWORD });
  },
};
type Way = keyof typeof RECOVERIES;
const WAYS = Object.keys(RECOVERIES) as Way[];

const OWNER_ROW = 'SELECT 1 FROM users WHERE id = $1 FOR UPDATE';
/** A sign-in reads it between checking the password and starting its session; a recovery reads it after setting the password. */
const COMPANY_LIST = 'LOCK TABLE user_tenant_access IN ACCESS EXCLUSIVE MODE';

/** Holds `lock`, starts each request once the ones before it wait, lets go, and resolves to the answers. */
async function inOrder(requests: Request[], lock = OWNER_ROW, params: unknown[] = [ownerId]): Promise<Reply[]> {
  const c = new pg.Client({ connectionString: e.dbUrl });
  await c.connect();
  const started: Array<Promise<Reply>> = [];
  try {
    await c.query('BEGIN');
    await c.query(lock, params);
    for (const request of requests) {
      started.push(request());
      await expect.poll(async () => (await e.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length, { timeout: 10_000 })
        .toBeGreaterThanOrEqual(started.length);
    }
    await c.query('COMMIT');
    return await Promise.all(started);
  } finally {
    await c.end();
  }
}

/** A second step by emailed code or by a recovery code, both ready. */
async function withSecondStep(id = ownerId): Promise<void> {
  await e.query(`UPDATE users SET tfa_enabled = true, tfa_methods = 'email', tfa_recovery_codes_encrypted = $2 WHERE id = $1`,
    [id, JSON.stringify([await bcrypt.hash(RECOVERY_CODE.replace('-', ''), 4)])]);
  await e.query(`INSERT INTO tfa_codes (user_id, code_hash, method, expires_at) VALUES ($1, $2, 'email', now() + interval '10 minutes')`,
    [id, await bcrypt.hash(CODE, 4)]);
}
const SECOND_STEPS: Record<string, (token: string) => Promise<Reply>> = {
  'an emailed code': (token) => post('/api/v1/auth/tfa/verify', { method: 'email', code: CODE }, token),
  'a recovery code': (token) => post('/api/v1/auth/tfa/verify-recovery', { code: RECOVERY_CODE }, token),
};
async function firstStep(): Promise<string> {
  const r = await signIn();
  expect(r.json).toMatchObject({ tfa_required: true, tfa_token: expect.any(String) });
  await e.query('DELETE FROM sessions');
  return r.json.tfa_token as string;
}

async function clean(): Promise<void> {
  for (const all of stores.values()) for (const s of all) s.resetAll();
  for (const t of ['sessions', 'tfa_codes', 'desktop_portal_reset', 'password_reset_tokens', 'audit_log', 'tfa_config']) await e.query(`DELETE FROM ${t}`);
  await e.query('INSERT INTO tfa_config (is_enabled) VALUES (true)');
  await e.query(
    `UPDATE users SET password_hash = $2, is_active = true, login_failed_attempts = 0, login_locked_until = NULL, tfa_enabled = false, tfa_methods = '',
       tfa_recovery_codes_encrypted = NULL WHERE id = $1`, [ownerId, await bcrypt.hash(OWNER.password, 4)]);
}

describe.each(['desktop', 'lan'] as const)('in the desktop app (%s)', (mode) => {
  beforeAll(async () => {
    stores.clear();
    e = await startLanEngine({ mode });
    ownerId = (await e.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]))[0]!.id;
  }, 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);

  describe('a sign-in', () => {
    it.each(WAYS)('with the password that %s replaces meanwhile is a wrong password', async (way) => {
      const recover = await RECOVERIES[way]();
      const [done, login] = await inOrder([recover, () => signIn()]);
      expect(done!.status, JSON.stringify(done!.json)).toBe(200);
      expect([login!.status, login!.json.error]).toEqual([401, WRONG_PASSWORD]);
      expect(cookieToken(login!)).toBe('');
      expect(await sessionCount()).toBe(0);
      expect((await signIn(NEW_PASSWORD)).status).toBe(200);
    });

    it('is checked again where it starts: a recovery that comes after the first check counts too', async () => {
      const recover = await RECOVERIES['the recovery key']();
      const [login, done] = await inOrder([() => signIn(), recover], COMPANY_LIST, []);
      expect(done!.status, JSON.stringify(done!.json)).toBe(200);
      expect([login!.status, login!.json.error]).toEqual([401, WRONG_PASSWORD]);
      expect(await sessionCount()).toBe(0);
    });

    it('with the password that a password change replaces meanwhile is a wrong password', async () => {
      const { accessToken } = await e.login('host');
      const [done, login] = await inOrder([() => change(accessToken), () => signIn()]);
      expect(done!.status, JSON.stringify(done!.json)).toBe(200);
      expect(login!.json.error).toEqual(WRONG_PASSWORD);
      // The one session is the change's own.
      expect(await sessionCount()).toBe(1);
      expect((await refresh(cookieToken(done!))).status).toBe(200);
    });

    it('of someone who is deactivated meanwhile is refused', async () => {
      const [login] = await inOrder([() => signIn()], 'UPDATE users SET is_active = false WHERE id = $1');
      expect([login!.status, login!.json.error]).toEqual([401, WRONG_PASSWORD]);
      expect(await sessionCount()).toBe(0);
    });

    it('does not get in the way of another: several at once all succeed', async () => {
      const logins = await inOrder(Array.from({ length: 3 }, () => () => signIn()));
      expect(logins.map((r) => r.status)).toEqual([200, 200, 200]);
      for (const r of logins) expect((await refresh(cookieToken(r))).status).toBe(200);
    });
  });

  describe('the second step', () => {
    it.each(Object.keys(SECOND_STEPS))('with %s finishes the sign-in', async (step) => {
      await withSecondStep();
      const r = await SECOND_STEPS[step]!(await firstStep());
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect((await refresh(cookieToken(r))).status).toBe(200);
    });

    it.each(WAYS)('is for the password of the first: after %s it is over', async (way) => {
      const recover = await RECOVERIES[way]();
      await withSecondStep();
      const token = await firstStep();
      expect((await recover()).status).toBe(200);
      const tries = [...Object.values(SECOND_STEPS).map((step) => () => step(token)), () => post('/api/v1/auth/tfa/send-code', { method: 'email' }, token)];
      for (const attempt of tries) {
        const r = await attempt();
        expect([r.status, r.json.error]).toEqual([401, STALE_TOKEN]);
      }
      expect(await sessionCount()).toBe(0);
      // The recovery turned the second step off, and none of the tries brought any of it back.
      expect(await e.query('SELECT used FROM tfa_codes')).toEqual([]);
      expect(await user()).toMatchObject({
        tfa_enabled: false, tfa_methods: '', tfa_recovery_codes_encrypted: null, tfa_recovery_codes_remaining: 0, tfa_failed_attempts: 0,
      });
      expect((await signIn(NEW_PASSWORD)).json).toMatchObject({ tokens: { accessToken: expect.any(String) } });
    });

    it.each(Object.keys(SECOND_STEPS))('with %s starts no session when the password is replaced meanwhile', async (step) => {
      const recover = await RECOVERIES['a portal reset']();
      await withSecondStep();
      const token = await firstStep();
      const [done, r] = await inOrder([recover, () => SECOND_STEPS[step]!(token)]);
      expect(done!.status, JSON.stringify(done!.json)).toBe(200);
      expect([r!.status, r!.json.error]).toEqual([401, STALE_TOKEN]);
      expect(await sessionCount()).toBe(0);
      expect(await user()).toMatchObject({ tfa_enabled: false, tfa_methods: '', tfa_recovery_codes_encrypted: null });
    });

    it.each(Object.keys(SECOND_STEPS))('with %s starts no session when the password is replaced after the code was right', async (step) => {
      const recover = await RECOVERIES['a portal reset']();
      await withSecondStep();
      const token = await firstStep();
      const [r, done] = await inOrder([() => SECOND_STEPS[step]!(token), recover], COMPANY_LIST, []);
      expect(done!.status, JSON.stringify(done!.json)).toBe(200);
      expect([r!.status, r!.json.error]).toEqual([401, STALE_TOKEN]);
      expect(await sessionCount()).toBe(0);
      expect(await user()).toMatchObject({ tfa_enabled: false, tfa_methods: '', tfa_recovery_codes_encrypted: null });
    });

    it('is refused to someone deactivated since the first', async () => {
      await withSecondStep();
      const token = await firstStep();
      await e.query('UPDATE users SET is_active = false WHERE id = $1', [ownerId]);
      const r = await SECOND_STEPS['an emailed code']!(token);
      expect([r.status, r.json.error]).toEqual([401, STALE_TOKEN]);
    });

    it('has a token that says nothing about the password', async () => {
      await withSecondStep();
      const token = await firstStep();
      const hash = (await user())['password_hash'] as string;
      const claims = jsonwebtoken.decode(token) as Record<string, unknown>;
      expect(Object.keys(claims).sort()).toEqual(['exp', 'iat', 'origin', 'pwf', 'tfa_pending', 'userId']);
      expect(claims['pwf']).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(claims['pwf']).not.toBe(crypto.createHash('sha256').update(hash).digest('base64url'));
      expect(JSON.stringify(claims)).not.toContain(hash);
    });
  });

  describe('a password change', () => {
    it('of someone who is deactivated meanwhile is refused', async () => {
      const { accessToken } = await e.login('host');
      const [r] = await inOrder([() => change(accessToken)], 'UPDATE users SET is_active = false WHERE id = $1');
      expect(answer(r!)).toEqual([400, 'INVALID_CURRENT_PASSWORD']);
      expect(await passwordIs(OWNER.password)).toBe(true);
    });

    it('loses to a portal reset that was first', async () => {
      const recover = await RECOVERIES['a portal reset']();
      const { accessToken } = await e.login('host');
      const [done, changed] = await inOrder([recover, () => change(accessToken)]);
      expect(done!.status, JSON.stringify(done!.json)).toBe(200);
      expect(answer(changed!)).toEqual([400, 'INVALID_CURRENT_PASSWORD']);
      expect(cookieToken(changed!)).toBe('');
      expect(await passwordIs(NEW_PASSWORD)).toBe(true);
      expect(await sessionCount()).toBe(0);
      expect(await auditRows('user_password_change')).toBe(0);
    });

    it('that was first cancels the portal reset and keeps its own session', async () => {
      const recover = await RECOVERIES['a portal reset']();
      const { accessToken } = await e.login('host');
      const [changed, done] = await inOrder([() => change(accessToken), recover]);
      expect(changed!.status, JSON.stringify(changed!.json)).toBe(200);
      expect(answer(done!)).toEqual([409, 'RESET_REQUEST_EXPIRED']);
      expect(await passwordIs(CHANGED)).toBe(true);
      expect(await sessionCount()).toBe(1);
      expect((await refresh(cookieToken(changed!))).status).toBe(200);
    });

    it('gives a session that ends with the next recovery', async () => {
      const recover = await RECOVERIES['the recovery key']();
      const { accessToken } = await e.login('host');
      const [changed, done] = await inOrder([() => change(accessToken), recover]);
      expect([changed!.status, done!.status]).toEqual([200, 200]);
      expect(await passwordIs(NEW_PASSWORD)).toBe(true);
      expect(await sessionCount()).toBe(0);
      expect((await refresh(cookieToken(changed!))).status).toBe(401);
    });

    it('twice at once: one is made', async () => {
      const { accessToken } = await e.login('host');
      const replies = await inOrder([() => change(accessToken), () => change(accessToken)]);
      expect(replies.map(answer)).toEqual([[200, undefined], [400, 'INVALID_CURRENT_PASSWORD']]);
      expect(await sessionCount()).toBe(1);
    });
  });

  it('an emailed reset link sets one password, however many use it at once', async () => {
    const [{ tenant_id: home }] = await e.query<{ tenant_id: string }>('SELECT tenant_id FROM users WHERE id = $1', [ownerId]) as [{ tenant_id: string }];
    const [u] = await e.query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, display_name, role) VALUES ($1, 'link@example.test', $2, 'Link', 'accountant') RETURNING id`,
      [home, await bcrypt.hash('link-password-123', 4)]);
    const token = crypto.randomBytes(32).toString('hex');
    await e.query(`INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')`,
      [u!.id, crypto.createHash('sha256').update(token).digest('hex')]);
    const use = (newPassword: string) => () => post('/api/v1/auth/reset-password', { token, newPassword });
    const replies = await inOrder([use('first-by-the-link-1'), use('second-by-the-link-2')], OWNER_ROW, [u!.id]);
    expect(replies.map((r) => [r.status, r.json.message ?? r.json.error.message]))
      .toEqual([[200, 'Password has been reset'], [400, 'This reset link has already been used']]);
    expect(await passwordIs('first-by-the-link-1', u!.id)).toBe(true);
  });

  describe('a failed try', () => {
    it.each(WAYS)('at the password that %s replaces meanwhile counts for nothing', async (way) => {
      const recover = await RECOVERIES[way]();
      await e.query('UPDATE users SET login_failed_attempts = 4 WHERE id = $1', [ownerId]);
      const [done, login] = await inOrder([recover, () => signIn('not-the-password-1')]);
      expect(done!.status, JSON.stringify(done!.json)).toBe(200);
      expect(login!.json.error).toEqual(WRONG_PASSWORD);
      expect(await user()).toMatchObject({ login_failed_attempts: 0, login_locked_until: null });
      expect((await signIn(NEW_PASSWORD)).status).toBe(200);
    });

    it('at the current password counts, and the fifth locks', async () => {
      for (let i = 1; i <= 5; i++) {
        expect((await signIn('not-the-password-1')).json.error).toEqual(WRONG_PASSWORD);
        expect((await user())['login_failed_attempts']).toBe(i);
      }
      expect((await user())['login_locked_until']).not.toBeNull();
      expect(answer(await signIn())).toEqual([403, 'ACCOUNT_LOCKED']);
      expect(await auditRows('user_login_failed', 'login')).toBe(5);
    });
  });

  describe('the sign-in limit of an account', () => {
    /** Uses up the ten tries of an address. */
    async function useUp(email: string): Promise<void> {
      let last: Reply;
      let tries = 0;
      do {
        nextMinute();
        last = await signIn('not-the-password-1', email);
      } while (last.status === 401 && ++tries < 11);
      expect(answer(last)).toEqual([429, 'ACCOUNT_RATE_LIMIT']);
    }

    it.each(WAYS)('starts again after %s, for that account only', async (way) => {
      const recover = await RECOVERIES[way]();
      await useUp('someone-else@example.test');
      await useUp(OWNER.email.toUpperCase());
      expect((await recover()).status).toBe(200);
      nextMinute();
      const r = await signIn(NEW_PASSWORD);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(answer(await signIn('not-the-password-1', 'someone-else@example.test'))).toEqual([429, 'ACCOUNT_RATE_LIMIT']);
      // It counts from there: nine more tries, then the limit.
      for (let i = 0; i < 9; i++) {
        nextMinute();
        expect((await signIn('not-the-password-1')).status).toBe(401);
      }
      nextMinute();
      expect(answer(await signIn(NEW_PASSWORD))).toEqual([429, 'ACCOUNT_RATE_LIMIT']);
    });

    it('stays after a recovery that fails', async () => {
      await RECOVERIES['a portal reset']();
      await useUp(OWNER.email);
      expect((await post('/api/v1/desktop/recover-password', { email: OWNER.email, recoveryKey: 'AAAAA-BBBBB', newPassword: NEW_PASSWORD })).status).toBe(401);
      expect((await post('/api/v1/desktop/portal-reset/complete', { resetCode: 'VMFC1.x.y', newPassword: NEW_PASSWORD })).status).toBe(401);
      nextMinute();
      expect(answer(await signIn())).toEqual([429, 'ACCOUNT_RATE_LIMIT']);
    });
  });
});

describe('in server mode', () => {
  beforeAll(async () => {
    stores.clear();
    e = await startLanEngine({ mode: 'server' });
    const [t] = await e.query<{ id: string }>(`INSERT INTO tenants (name, slug) VALUES ('Server Co', 'server-co') RETURNING id`);
    const [u] = await e.query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, display_name, role) VALUES ($1, $2, 'x', 'Pat Owner', 'owner') RETURNING id`, [t!.id, OWNER.email]);
    ownerId = u!.id;
    await e.query(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'owner')`, [ownerId, t!.id]);
  }, 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);

  it('the second step has the token it always had', async () => {
    await withSecondStep();
    const token = await firstStep();
    expect(Object.keys(jsonwebtoken.decode(token) as object).sort()).toEqual(['exp', 'iat', 'origin', 'tfa_pending', 'userId']);
    const r = await SECOND_STEPS['an emailed code']!(token);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await refresh(cookieToken(r))).status).toBe(200);
  });

  it('a password change ends the other sessions and keeps this one', async () => {
    const other = await e.login('host');
    const { accessToken } = await e.login('host');
    const r = await change(accessToken);
    expect([r.status, r.json]).toEqual([200, { message: 'Password changed', tokens: { accessToken: expect.any(String) } }]);
    expect(await sessionCount()).toBe(1);
    expect((await refresh(other.refreshToken)).status).toBe(401);
    expect((await refresh(cookieToken(r))).status).toBe(200);
    expect(await passwordIs(CHANGED)).toBe(true);
  });

  it('failed tries count, and the fifth locks', async () => {
    for (let i = 0; i < 5; i++) expect((await signIn('not-the-password-1')).json.error).toEqual(WRONG_PASSWORD);
    expect(await user()).toMatchObject({ login_failed_attempts: 5, login_locked_until: expect.any(Date) });
    expect(answer(await signIn())).toEqual([403, 'ACCOUNT_LOCKED']);
  });
});
