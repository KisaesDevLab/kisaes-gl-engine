// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Two-step sign-in in the desktop app (main-admin-list-v1), through the
// REAL app.ts on its own database: turning it on or off, adding, verifying or
// removing a method and making recovery codes take the caller's current password, and a
// recovery turns it off. The last part is the same routes in server mode.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import bcrypt from 'bcrypt';
import pg from 'pg';
import { MemoryStore } from 'express-rate-limit';
import { generateSync, NobleCryptoPlugin, ScureBase32Plugin } from 'otplib';
import { startLanEngine, OWNER, type LanEngine } from '../desktop/lan.test-support.js';

const stores: MemoryStore[] = [];
vi.doMock('../utils/rate-limit-store.js', () => ({
  getRateLimitStore: () => { const s = new MemoryStore(); stores.push(s); return s; },
}));

type Reply = { status: number; json: any };
type Request = () => Promise<Reply>;
const answer = (r: Reply) => [r.status, r.json?.error?.code];
const TFA = '/api/v1/users/me/tfa';
const PHONE = '+15555550123';
const CODE = '123456';
const NEW_PASSWORD = 'a-brand-new-password-1';
const WRONG = [400, 'INVALID_CURRENT_PASSWORD'];

let e: LanEngine;
let ownerId = '';
let companyId = '';
let jwt = '';

const post = (p: string, body?: unknown, token?: string): Promise<Reply> => e.call('host', p, { method: 'POST', body, jwt: token });
const signIn = (password = OWNER.password) => post('/api/v1/auth/login', { email: OWNER.email, password });
const user = async () => (await e.query<Record<string, any>>('SELECT * FROM users WHERE id = $1', [ownerId]))[0]!;
const twoStep = async () => Object.fromEntries(Object.entries(await user()).filter(([k]) => k.startsWith('tfa_')));
const code = (secret: string) => generateSync({ secret, crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
const OFF = {
  tfa_enabled: false, tfa_methods: '', tfa_preferred_method: null, tfa_phone: null, tfa_phone_verified: false,
  tfa_totp_secret_encrypted: null, tfa_totp_verified: false, tfa_totp_last_step: null, tfa_recovery_codes_encrypted: null,
  tfa_recovery_codes_remaining: 0, tfa_failed_attempts: 0, tfa_locked_until: null,
};

/** Every request that takes the password, ready to succeed, and what it changes. */
const CHANGES: Record<string, { path: string; method?: 'DELETE'; body?: () => unknown; before?: () => Promise<void>; after: Record<string, unknown>; status?: number }> = {
  'turning it on': { path: '/enable', after: { tfa_enabled: true, tfa_methods: 'email', tfa_recovery_codes_remaining: 10 } },
  'adding codes by email': { path: '/methods/email', after: { tfa_methods: 'email' } },
  // The phone is stored; no code can be sent to it here (400).
  'setting a phone': { path: '/methods/sms', body: () => ({ phoneNumber: PHONE }), after: { tfa_phone: PHONE }, status: 400 },
  'verifying the phone': {
    path: '/methods/sms/verify', body: () => ({ code: CODE }),
    before: async () => {
      await e.query(`UPDATE users SET tfa_phone = $2 WHERE id = $1`, [ownerId, PHONE]);
      await e.query(`INSERT INTO tfa_codes (user_id, code_hash, method, expires_at) VALUES ($1, $2, 'sms', now() + interval '10 minutes')`, [ownerId, await bcrypt.hash(CODE, 4)]);
    },
    after: { tfa_methods: 'sms', tfa_phone_verified: true },
  },
  'setting up an authenticator app': { path: '/methods/totp', after: { tfa_totp_secret_encrypted: expect.any(String), tfa_totp_verified: false } },
  'verifying the authenticator app': {
    path: '/methods/totp/verify', body: () => ({ code: code(secret) }),
    before: async () => { secret = (await post(`${TFA}/methods/totp`, { password: OWNER.password }, jwt)).json.secret as string; },
    after: { tfa_methods: 'totp', tfa_totp_verified: true },
  },
  'making recovery codes': { path: '/recovery-codes', after: { tfa_recovery_codes_remaining: 10, tfa_recovery_codes_encrypted: expect.any(String) } },
  'removing a method': {
    path: '/methods/sms', method: 'DELETE',
    before: async () => { await e.query(`UPDATE users SET tfa_enabled = true, tfa_methods = 'email,sms', tfa_phone = $2, tfa_phone_verified = true WHERE id = $1`, [ownerId, PHONE]); },
    after: { tfa_enabled: true, tfa_methods: 'email', tfa_phone: null, tfa_phone_verified: false },
  },
  'removing the last method': {
    path: '/methods/email', method: 'DELETE',
    before: async () => { await post(`${TFA}/enable`, { password: OWNER.password }, jwt); },
    after: { tfa_enabled: false, tfa_methods: '' },
  },
  'removing the authenticator app': {
    path: '/methods/totp', method: 'DELETE',
    before: async () => { await e.query(`UPDATE users SET tfa_enabled = true, tfa_methods = 'email,totp', tfa_totp_secret_encrypted = 'x', tfa_totp_verified = true WHERE id = $1`, [ownerId]); },
    after: { tfa_methods: 'email', tfa_totp_secret_encrypted: null, tfa_totp_verified: false },
  },
  'turning it off': {
    path: '/disable', before: async () => { await post(`${TFA}/enable`, { password: OWNER.password }, jwt); },
    after: { tfa_enabled: false, tfa_methods: '', tfa_recovery_codes_encrypted: null },
  },
};
let secret = '';
const change = (what: string, password?: string) => {
  const c = CHANGES[what]!;
  return e.call('host', TFA + c.path, { method: c.method ?? 'POST', jwt, body: { ...(c.body?.() as object | undefined), ...(password === undefined ? {} : { password }) } });
};

/** Holds the user's row, starts each request once the ones before it wait, lets go, and resolves to the answers. */
async function inOrder(requests: Request[]): Promise<Reply[]> {
  const c = new pg.Client({ connectionString: e.dbUrl });
  await c.connect();
  const started: Array<Promise<Reply>> = [];
  try {
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [ownerId]);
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

async function clean(): Promise<void> {
  for (const s of stores) s.resetAll();
  for (const t of ['sessions', 'tfa_codes', 'tfa_trusted_devices', 'audit_log', 'tfa_config']) await e.query(`DELETE FROM ${t}`);
  await e.query(`INSERT INTO tfa_config (is_enabled, allowed_methods) VALUES (true, 'email,sms,totp')`);
  const set = Object.entries(OFF).map(([k, v]) => `${k} = ${v === null ? 'NULL' : typeof v === 'string' ? `'${v}'` : String(v)}`).join(', ');
  await e.query(`UPDATE users SET password_hash = $2, ${set} WHERE id = $1`, [ownerId, await bcrypt.hash(OWNER.password, 4)]);
  const first = await signIn();
  jwt = (await post('/api/v1/auth/switch-tenant', { tenantId: companyId }, first.json.tokens.accessToken)).json.tokens.accessToken as string;
}

describe('in the desktop app', () => {
  beforeAll(async () => {
    e = await startLanEngine({ mode: 'desktop' });
    companyId = e.company;
    ownerId = (await e.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]))[0]!.id;
  }, 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);

  describe.each(Object.keys(CHANGES))('%s', (what) => {
    const c = CHANGES[what]!;

    it('takes the current password', async () => {
      await c.before?.();
      const before = await twoStep();
      expect(answer(await change(what))).toEqual([400, 'VALIDATION_ERROR']);
      expect(answer(await change(what, ''))).toEqual([400, 'VALIDATION_ERROR']);
      expect(answer(await change(what, 'not-my-password'))).toEqual(WRONG);
      expect(await twoStep()).toEqual(before);
      const failed = await e.query<{ tenant_id: string; user_id: string }>(
        "SELECT tenant_id, user_id FROM audit_log WHERE entity_type = 'user_two_step_password_failed'");
      expect(failed).toEqual([{ tenant_id: companyId, user_id: ownerId }]);

      const r = await change(what, OWNER.password);
      expect(r.status, JSON.stringify(r.json)).toBe(c.status ?? 200);
      expect(await twoStep()).toMatchObject(c.after);
    });

    it('is for the password that was checked, not one set meanwhile', async () => {
      await c.before?.();
      const before = await twoStep();
      const newPassword = () => post('/api/v1/auth/change-password', { currentPassword: OWNER.password, newPassword: NEW_PASSWORD }, jwt);
      const [changed, r] = await inOrder([newPassword, () => change(what, OWNER.password)]);
      expect(changed!.status, JSON.stringify(changed!.json)).toBe(200);
      expect(r!.status, JSON.stringify(r!.json)).toBe(400);
      expect(await twoStep()).toEqual(before);
    });
  });

  it('five wrong passwords in 15 minutes are the limit, whichever request they are for', async () => {
    const all = Object.keys(CHANGES);
    for (let i = 0; i < 5; i++) expect(answer(await change(all[i]!, 'not-my-password'))).toEqual(WRONG);
    expect(answer(await change('turning it on', OWNER.password))).toEqual([429, 'RATE_LIMIT']);
    expect(await twoStep()).toEqual(OFF);
  });

  it('forgetting trusted devices takes no password', async () => {
    await e.query(`INSERT INTO tfa_trusted_devices (user_id, device_fingerprint_hash, expires_at) VALUES ($1, 'x', now() + interval '30 days')`, [ownerId]);
    expect((await e.call('host', `${TFA}/devices`, { method: 'DELETE', jwt })).json).toEqual({ revokedAll: true });
    expect(await e.query('SELECT is_active FROM tfa_trusted_devices')).toEqual([{ is_active: false }]);
  });

  it('setting it up with an app and signing in with it works, however many requests it takes', async () => {
    const password = OWNER.password;
    const on = await post(`${TFA}/enable`, { password }, jwt);
    expect(on.json).toMatchObject({ enabled: true, recoveryCodes: expect.any(Array) });
    for (let i = 0; i < 6; i++) secret = (await post(`${TFA}/methods/totp`, { password }, jwt)).json.secret as string;
    expect((await post(`${TFA}/methods/totp/verify`, { password, code: '000000' }, jwt)).json.error.message).toMatch(/Invalid code/);
    expect((await post(`${TFA}/methods/totp/verify`, { password, code: code(secret) }, jwt)).status).toBe(200);
    expect((await e.call('host', `${TFA}/status`, { jwt })).json).toMatchObject({ userEnabled: true, methods: ['email', 'totp'], totpConfigured: true });
    const first = await signIn();
    expect(first.json).toMatchObject({ tfa_required: true });
    await e.query('UPDATE users SET tfa_totp_last_step = NULL WHERE id = $1', [ownerId]);
    const second = await post('/api/v1/auth/tfa/verify', { method: 'totp', code: code(secret) }, first.json.tfa_token);
    expect(second.status, JSON.stringify(second.json)).toBe(200);
  });

  describe('once on', () => {
    const everythingOn = async () => {
      await e.query(
        `UPDATE users SET tfa_enabled = true, tfa_methods = 'email,sms,totp', tfa_preferred_method = 'totp', tfa_phone = $2, tfa_phone_verified = true,
           tfa_totp_secret_encrypted = 'x', tfa_totp_verified = true, tfa_totp_last_step = 5, tfa_recovery_codes_encrypted = '[]',
           tfa_recovery_codes_remaining = 3, tfa_failed_attempts = 2, tfa_locked_until = now() + interval '1 hour' WHERE id = $1`, [ownerId, PHONE]);
      await e.query(`INSERT INTO tfa_codes (user_id, code_hash, method, expires_at) VALUES ($1, 'x', 'email', now() + interval '10 minutes')`, [ownerId]);
      await e.query(`INSERT INTO tfa_trusted_devices (user_id, device_fingerprint_hash, expires_at) VALUES ($1, 'x', now() + interval '30 days')`, [ownerId]);
    };
    const recover = async (): Promise<Request> => {
      const recoveryKey = await (await import('../services/desktop-recovery-key.service.js')).issueRecoveryKey(ownerId);
      return () => post('/api/v1/desktop/recover-password', { email: OWNER.email, recoveryKey, newPassword: NEW_PASSWORD });
    };
    const recovered = async () => (await e.query<{ after_data: unknown }>("SELECT after_data FROM audit_log WHERE entity_type = 'user_password_recovery'"))
      .map((r) => (typeof r.after_data === 'string' ? JSON.parse(r.after_data) : r.after_data) as Record<string, unknown>);

    it('a password change leaves it on', async () => {
      await everythingOn();
      const before = await twoStep();
      expect((await post('/api/v1/auth/change-password', { currentPassword: OWNER.password, newPassword: NEW_PASSWORD }, jwt)).status).toBe(200);
      expect(await twoStep()).toEqual(before);
      expect((await signIn(NEW_PASSWORD)).json).toMatchObject({ tfa_required: true });
    });

    it('a recovery turns it off, with its codes and trusted devices, and says so in the audit row', async () => {
      await everythingOn();
      const r = await (await recover())();
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(await twoStep()).toEqual(OFF);
      expect(await e.query('SELECT 1 FROM tfa_codes')).toEqual([]);
      expect(await e.query('SELECT is_active FROM tfa_trusted_devices')).toEqual([{ is_active: false }]);
      expect(await recovered()).toEqual([expect.objectContaining({ twoStepTurnedOff: true })]);
      expect((await signIn(NEW_PASSWORD)).json).toMatchObject({ tokens: { accessToken: expect.any(String) } });
    });

    it('a recovery without it says nothing about it', async () => {
      expect((await (await recover())()).status).toBe(200);
      expect((await recovered())[0]).not.toHaveProperty('twoStepTurnedOff');
    });

    it('a change of it that a recovery overtakes does not turn it on again', async () => {
      const first = await recover();
      const [done, on] = await inOrder([first, () => post(`${TFA}/enable`, { password: OWNER.password }, jwt)]);
      expect(done!.status, JSON.stringify(done!.json)).toBe(200);
      expect(answer(on!)).toEqual(WRONG);
      expect(await twoStep()).toEqual(OFF);
    });

    it('a code tried or used, or a method removed, while a recovery runs brings nothing back', async () => {
      const tfa = await import('../services/tfa.service.js');
      const enrollment = await import('../services/tfa-enrollment.service.js');
      const tries: Array<[string, () => Promise<unknown>]> = [
        ['a recovery code', () => tfa.verifyRecoveryCode(ownerId, 'ABCD-1234')],
        ['a wrong code', () => tfa.verifyCode(ownerId, '000000', 'email')],
        ['the methods', () => tfa.checkTfaRequired(ownerId)],
        ['removing a method', async () => enrollment.removeMethodFromUser(ownerId, 'sms', { id: ownerId, passwordHash: (await user())['password_hash'] })],
      ];
      for (const [what, attempt] of tries) {
        await clean();
        await e.query(`UPDATE users SET tfa_enabled = true, tfa_methods = $3, tfa_recovery_codes_encrypted = $2, tfa_recovery_codes_remaining = 1 WHERE id = $1`,
          [ownerId, JSON.stringify([await bcrypt.hash('ABCD1234', 4)]), what === 'the methods' ? '' : 'email,sms']);
        const first = await recover();
        const [done] = await inOrder([first, async () => { await attempt().catch(() => undefined); return { status: 0, json: null }; }]);
        expect(done!.status, JSON.stringify(done!.json)).toBe(200);
        expect(await twoStep(), what).toEqual(OFF);
      }
    });
  });
});

describe('in server mode', () => {
  beforeAll(async () => {
    stores.length = 0;
    e = await startLanEngine({ mode: 'server' });
    const [t] = await e.query<{ id: string }>(`INSERT INTO tenants (name, slug) VALUES ('Server Books', 'server-books') RETURNING id`);
    companyId = t!.id;
    const [u] = await e.query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, display_name, role) VALUES ($1, $2, 'x', 'Pat Owner', 'owner') RETURNING id`, [companyId, OWNER.email]);
    ownerId = u!.id;
    await e.query(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'owner')`, [ownerId, companyId]);
  }, 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);

  it('the requests are as they were: a password only where there was one', async () => {
    expect((await post(`${TFA}/enable`, undefined, jwt)).json).toMatchObject({ enabled: true });
    expect((await post(`${TFA}/methods/email`, undefined, jwt)).json).toEqual({ method: 'email', added: true });
    expect((await e.call('host', `${TFA}/methods/email`, { method: 'DELETE', jwt })).json).toEqual({ method: 'email', removed: true });
    expect(await twoStep()).toMatchObject({ tfa_enabled: false, tfa_methods: '' });
    expect((await post(`${TFA}/enable`, undefined, jwt)).json).toMatchObject({ enabled: true });
    secret = (await post(`${TFA}/methods/totp`, undefined, jwt)).json.secret as string;
    expect((await post(`${TFA}/methods/totp/verify`, { code: code(secret) }, jwt)).json).toEqual({ method: 'totp', verified: true });
    for (let i = 0; i < 6; i++) {
      for (const p of ['/recovery-codes', '/disable']) {
        const r = await post(TFA + p, { password: 'not-my-password' }, jwt);
        expect([r.status, r.json.error.message]).toEqual([401, 'Invalid password']);
      }
    }
    expect((await post(`${TFA}/recovery-codes`, { password: OWNER.password }, jwt)).json.recoveryCodes).toHaveLength(10);
    expect((await post(`${TFA}/disable`, { password: OWNER.password }, jwt)).json).toEqual({ disabled: true });
    expect(await e.query("SELECT 1 FROM audit_log WHERE entity_type = 'user_two_step_password_failed'")).toEqual([]);
  });
});
