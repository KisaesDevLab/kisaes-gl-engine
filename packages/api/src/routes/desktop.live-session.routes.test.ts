// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A session that ended stops at once in the desktop app (lan-sessions-v1),
// through the REAL app.ts on its own database, with and without LAN mode: an
// access token is good while its sign-in is live, one for acting as another
// person while the acting main Admin's own sign-in is, and a download token
// while the sign-in it was made with is. The last part is the same in server
// mode.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { MemoryStore } from 'express-rate-limit';
import { startLanEngine, DEVICE_A, OWNER, type LanEngine } from '../desktop/lan.test-support.js';

const stores: MemoryStore[] = [];
vi.doMock('../utils/rate-limit-store.js', () => ({
  getRateLimitStore: () => { const s = new MemoryStore(); stores.push(s); return s; },
}));

type Reply = { status: number; json: any; cookies: string[] };
const answer = (r: Reply) => [r.status, r.json?.error?.code];
const ENDED = [401, 'SESSION_REVOKED'];
const AS_YOURSELF = [403, 'IMPERSONATING'];
const MEMBER = { email: 'member@example.test', password: 'member-password-123' };
const SWITCH = '/api/v1/auth/switch-tenant';

let e: LanEngine;
let ownerId = '';
let memberId = '';
let homeId = '';
let companyId = '';

const get = (p: string, token?: string): Promise<Reply> => e.call('host', p, { jwt: token });
const post = (p: string, body: unknown = {}, token?: string, headers?: Record<string, string>): Promise<Reply> =>
  e.call('host', p, { method: 'POST', body, jwt: token, headers });
const me = (token: string) => get('/api/v1/auth/me', token);
const claims = (token: string) => jwt.decode(token) as Record<string, any>;
const cookieToken = (r: Reply) => decodeURIComponent(r.cookies.map((c) => /^kb_refresh=([^;]+)/.exec(c)?.[1]).find((v) => v) ?? '');
const cookie = (refreshToken: string) => ({ cookie: `kb_refresh=${refreshToken}` });
const sessionCount = async (id: string) => (await e.query('SELECT 1 FROM sessions WHERE user_id = $1', [id])).length;

interface SignedIn { accessToken: string; refreshToken: string }
/** Signs in and opens the company, as the app does it: with the refresh cookie, so the sign-in goes on. */
async function inCompany(cred: { email: string; password: string } = OWNER): Promise<SignedIn> {
  const first = await e.login('host', cred);
  const r = await post(SWITCH, { tenantId: companyId }, first.accessToken, cookie(first.refreshToken));
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return { accessToken: r.json.tokens.accessToken, refreshToken: cookieToken(r) };
}
/** A token for acting as the member, opened in the company. */
async function actingAsMember(admin: SignedIn): Promise<string> {
  const start = await post(`/api/v1/admin/impersonate/${memberId}`, {}, admin.accessToken);
  expect(start.status, JSON.stringify(start.json)).toBe(200);
  const open = await post(SWITCH, { tenantId: companyId }, start.json.accessToken, cookie(admin.refreshToken));
  expect(open.status, JSON.stringify(open.json)).toBe(200);
  return open.json.tokens.accessToken as string;
}
const logout = (refreshToken: string) => post('/api/v1/auth/logout', { refreshToken });

async function addMember(): Promise<void> {
  const [u] = await e.query<{ id: string }>(
    `INSERT INTO users (tenant_id, email, password_hash, display_name, role) VALUES ($1, $2, $3, 'Max Member', 'bookkeeper') RETURNING id`,
    [homeId, MEMBER.email, await bcrypt.hash(MEMBER.password, 4)]);
  memberId = u!.id;
  await e.query(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'bookkeeper')`, [memberId, companyId]);
  if (homeId !== companyId) await e.query(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'readonly')`, [memberId, homeId]);
}
async function clean(): Promise<void> {
  for (const s of stores) s.resetAll();
  await e.query('DELETE FROM sessions');
  await e.query('DELETE FROM audit_log');
  await e.query('UPDATE users SET is_active = true');
  await e.query('UPDATE user_tenant_access SET is_active = true');
  await e.query('UPDATE users SET is_super_admin = (id = $1)', [ownerId]);
  await e.query('UPDATE users SET password_hash = $2, password_change_required = false WHERE id = $1', [memberId, await bcrypt.hash(MEMBER.password, 4)]);
}

describe.each(['desktop', 'lan'] as const)('in the desktop app (%s)', (mode) => {
  beforeAll(async () => {
    stores.length = 0;
    e = await startLanEngine({ mode });
    companyId = e.company;
    const [u] = await e.query<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM users WHERE email = $1', [OWNER.email]);
    ownerId = u!.id;
    homeId = u!.tenant_id;
    await addMember();
  }, 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);

  it('signing in, opening a company and refreshing keep one sign-in, and its tokens work', async () => {
    const first = await e.login('host');
    const company = await post(SWITCH, { tenantId: companyId }, first.accessToken, cookie(first.refreshToken));
    const refreshed = await post('/api/v1/auth/refresh', { refreshToken: cookieToken(company) });
    expect(refreshed.status).toBe(200);
    const tokens = [first.accessToken, company.json.tokens.accessToken, refreshed.json.tokens.accessToken] as string[];
    expect(new Set(tokens.map((t) => claims(t)['sid'])).size).toBe(1);
    for (const t of tokens) expect((await me(t)).status).toBe(200);
    expect(await sessionCount(ownerId)).toBe(1);
  });

  it('signing out ends the access token at the next request', async () => {
    const s = await inCompany();
    expect((await get('/api/v1/accounts', s.accessToken)).status).toBe(200);
    await logout(s.refreshToken);
    expect(answer(await get('/api/v1/accounts', s.accessToken))).toEqual(ENDED);
    expect(answer(await me(s.accessToken))).toEqual(ENDED);
  });

  it('a sign-in past the limit ends the oldest one', async () => {
    const all = [];
    for (let i = 0; i < 4; i++) all.push(await e.login('host'));
    expect(answer(await me(all[0]!.accessToken))).toEqual(ENDED);
    for (const s of all.slice(1)) expect((await me(s.accessToken)).status).toBe(200);
  });

  it('a session that ran out, a token without a session and one that names somebody else\'s are refused', async () => {
    const s = await e.login('host');
    const { iat: _i, exp: _e, sid, ...rest } = claims(s.accessToken);
    const sign = (c: Record<string, unknown>) => jwt.sign(c, 'test-secret-key-for-testing-only', { expiresIn: 600 });
    expect((await me(sign({ ...rest, sid }))).status).toBe(200);
    expect(answer(await me(sign(rest)))).toEqual(ENDED);
    expect(answer(await me(sign({ ...rest, sid: 'not-a-chain' })))).toEqual(ENDED);
    expect(answer(await me(sign({ ...rest, userId: memberId, sid })))).toEqual(ENDED);
    await e.query(`UPDATE sessions SET expires_at = now() - interval '1 minute'`);
    expect(answer(await me(s.accessToken))).toEqual(ENDED);
  });

  it('a session of another computer is refused on this one', async () => {
    const s = await e.login('host');
    await e.query('UPDATE sessions SET device_id = $1', [DEVICE_A]);
    expect(answer(await me(s.accessToken))).toEqual([401, 'SESSION_DEVICE_MISMATCH']);
  });

  it('a temporary password ends the person\'s sign-ins; they choose their own and go on', async () => {
    const before = await inCompany(MEMBER);
    const owner = await inCompany();
    const temp = await post(`/api/v1/company/users/${memberId}/temporary-password`, {}, owner.accessToken);
    expect(temp.status, JSON.stringify(temp.json)).toBe(200);
    expect((await get('/api/v1/accounts', before.accessToken)).status).not.toBe(200);
    const s = await e.login('host', { email: MEMBER.email, password: temp.json.temporaryPassword });
    expect(answer(await get('/api/v1/tenants', s.accessToken))).toEqual([403, 'PASSWORD_CHANGE_REQUIRED']);
    const changed = await post('/api/v1/auth/change-password',
      { currentPassword: temp.json.temporaryPassword, newPassword: 'my-own-password-1' }, s.accessToken);
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    expect((await me(changed.json.tokens.accessToken)).status).toBe(200);
    expect(answer(await me(s.accessToken))).toEqual(ENDED);
    expect(answer(await me(before.accessToken))).toEqual(ENDED);
  });

  it('a password change does not follow a sign-in that ended', async () => {
    const auth = await import('../services/auth.service.js');
    const s = await e.login('host', MEMBER);
    await logout(s.refreshToken);
    await expect(auth.changePassword(memberId, { currentPassword: MEMBER.password, newPassword: 'my-own-password-1' }, homeId,
      { userId: memberId, tenantId: homeId, role: 'readonly' }, claims(s.accessToken)['sid'])).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
    expect(await sessionCount(memberId)).toBe(0);
    expect((await post('/api/v1/auth/login', MEMBER)).status).toBe(200);
  });

  it('deactivating a person ends their sign-ins; activating them again brings none back', async () => {
    const theirs = await inCompany(MEMBER);
    const owner = await inCompany();
    const toggle = () => post(`/api/v1/admin/users/${memberId}/toggle-active`, {}, owner.accessToken);
    expect((await toggle()).json).toEqual({ isActive: false });
    expect(await sessionCount(memberId)).toBe(0);
    expect((await toggle()).json).toEqual({ isActive: true });
    expect(answer(await me(theirs.accessToken))).toEqual(ENDED);
    expect((await post('/api/v1/auth/refresh', { refreshToken: theirs.refreshToken })).status).toBe(401);
    expect((await get('/api/v1/accounts', (await inCompany(MEMBER)).accessToken)).status).toBe(200);
    const [row] = await e.query<{ after_data: unknown }>(`SELECT after_data FROM audit_log WHERE entity_type = 'user_active' ORDER BY id LIMIT 1`);
    expect(typeof row!.after_data === 'string' ? JSON.parse(row!.after_data) : row!.after_data).toEqual({ isActive: false, sessionsEnded: 1 });
  });

  it.each(['the team list', 'the user list'])('so does ending their access to a company (%s), also for a sign-in that has moved on to another', async (where) => {
    const [other] = await e.query<{ id: string }>(`INSERT INTO tenants (name, slug) VALUES ('Second Books', 'second-' || gen_random_uuid()) RETURNING id`);
    await e.query(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'bookkeeper')`, [memberId, other!.id]);
    const theirs = await inCompany(MEMBER);
    const moved = await post(SWITCH, { tenantId: other!.id }, theirs.accessToken, cookie(theirs.refreshToken));
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    const owner = await inCompany();
    const paths = where === 'the team list'
      ? ['deactivate', 'reactivate'].map((what) => `/api/v1/company/users/${memberId}/${what}`)
      : Array(2).fill(`/api/v1/admin/users/${memberId}/toggle-tenant-access`) as string[];
    for (const p of paths) {
      expect((await post(p, { tenantId: companyId }, owner.accessToken)).status).toBe(200);
      for (const t of [theirs.accessToken, moved.json.tokens.accessToken]) expect(answer(await me(t))).toEqual(ENDED);
    }
    expect((await get('/api/v1/accounts', (await inCompany(MEMBER)).accessToken)).status).toBe(200);
  });

  it('API keys and AI connections are not tied to a sign-in', async () => {
    const s = await inCompany();
    const key = await post('/api/v1/api-keys', { name: 'Reports', role: 'readonly' }, s.accessToken);
    expect(key.status, JSON.stringify(key.json)).toBe(201);
    const [book] = await e.query<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1', [companyId]);
    const ai = await e.call('host', '/api/v1/mcp-connections',
      { method: 'POST', jwt: s.accessToken, company: book!.id, body: { name: 'Assistant', role: 'accountant' } });
    expect(ai.status, JSON.stringify(ai.json)).toBe(201);
    const on = await e.call('host', '/api/v1/mcp-settings', { method: 'PUT', jwt: s.accessToken, company: book!.id, body: { enabled: true, read: true } });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    await logout(s.refreshToken);
    for (const apiKey of [key.json.apiKey, ai.json.apiKey]) {
      expect((await e.call('host', '/api/v1/accounts', { headers: { 'x-api-key': apiKey }, company: book!.id })).status).toBe(200);
    }
  });

  describe('acting as another person', () => {
    it('works in the person\'s company, without a session or a refresh token of theirs', async () => {
      const admin = await inCompany();
      const start = await post(`/api/v1/admin/impersonate/${memberId}`, {}, admin.accessToken);
      expect(claims(start.json.accessToken)).toMatchObject({ userId: memberId, impersonating: ownerId, acting_sid: claims(admin.accessToken)['sid'] });
      const open = await post(SWITCH, { tenantId: companyId }, start.json.accessToken, cookie(admin.refreshToken));
      expect(open.status, JSON.stringify(open.json)).toBe(200);
      expect(Object.keys(open.json.tokens)).toEqual(['accessToken']);
      expect(open.cookies).toEqual([]);
      const token = open.json.tokens.accessToken as string;
      expect(claims(token)).toMatchObject({ userId: memberId, tenantId: companyId, role: 'bookkeeper', isSuperAdmin: false, impersonating: ownerId });
      expect(claims(token)['exp']).toBe(claims(start.json.accessToken)['exp']);
      const who = await me(token);
      expect([who.status, who.json.user.id, who.json.activeTenantId]).toEqual([200, memberId, companyId]);
      expect((await get('/api/v1/accounts', token)).status).toBe(200);
      expect(await sessionCount(memberId)).toBe(0);
      // The admin's own sign-in goes on, also after a refresh.
      const refreshed = await post('/api/v1/auth/refresh', { refreshToken: admin.refreshToken });
      expect(refreshed.status).toBe(200);
      expect((await me(token)).status).toBe(200);
    });

    it('opens only a company the person may open', async () => {
      const admin = await inCompany();
      const token = await actingAsMember(admin);
      const [other] = await e.query<{ id: string }>(`INSERT INTO tenants (name, slug) VALUES ('Other', 'other-' || gen_random_uuid()) RETURNING id`);
      expect((await post(SWITCH, { tenantId: other!.id }, token)).status).toBe(403);
      expect(answer(await post(SWITCH, { tenantId: memberId }, token))).toEqual([404, 'TENANT_NOT_FOUND']);
    });

    it.each<[string, (admin: SignedIn) => Promise<unknown>]>([
      ['signs out', (admin) => logout(admin.refreshToken)],
      ['is no main Admin any more', () => e.query('UPDATE users SET is_super_admin = false WHERE id = $1', [ownerId])],
      ['is deactivated', () => e.query('UPDATE users SET is_active = false WHERE id = $1', [ownerId])],
    ])('ends when the acting person %s', async (_what, end) => {
      const admin = await inCompany();
      const token = await actingAsMember(admin);
      expect((await get('/api/v1/accounts', token)).status).toBe(200);
      await end(admin);
      expect(answer(await get('/api/v1/accounts', token))).toEqual(ENDED);
      expect(answer(await post(SWITCH, { tenantId: companyId }, token))).toEqual(ENDED);
    });

    it('does not change the password, sign-in settings, keys, AI connections or two-step sign-in', async () => {
      const admin = await inCompany();
      const [book] = await e.query<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1', [companyId]);
      const ai = await e.call('host', '/api/v1/mcp-connections',
        { method: 'POST', jwt: admin.accessToken, company: book!.id, body: { name: 'Assistant', role: 'readonly' } });
      const key = await post('/api/v1/api-keys', { name: 'Reports', role: 'readonly' }, admin.accessToken);
      expect([ai.status, key.status]).toEqual([201, 201]);
      const [passkey] = await e.query<{ id: string }>(
        `INSERT INTO passkeys (user_id, credential_id, public_key, device_name) VALUES ($1, 'credential', 'key', 'Laptop') RETURNING id`, [memberId]);
      await e.query(`UPDATE user_tenant_access SET role = 'owner' WHERE user_id = $1 AND tenant_id = $2`, [memberId, companyId]);
      try {
        const token = await actingAsMember(admin);
        expect(answer(await post('/api/v1/auth/change-password', { currentPassword: MEMBER.password, newPassword: 'my-own-password-1' }, token))).toEqual(AS_YOURSELF);
        expect(answer(await post('/api/v1/api-keys', { name: 'Key' }, token))).toEqual(AS_YOURSELF);
        expect(answer(await post('/api/v1/mcp-connections', { name: 'Assistant', role: 'readonly' }, token))).toEqual(AS_YOURSELF);
        expect(answer(await post(`/api/v1/mcp-connections/${ai.json.connection.id}/confirm`, {}, token))).toEqual(AS_YOURSELF);
        expect(answer(await post('/api/v1/auth/recovery-key/rotate', { password: MEMBER.password }, token))).toEqual(AS_YOURSELF);
        expect(answer(await post(`/api/v1/company/users/${ownerId}/temporary-password`, {}, token))).toEqual(AS_YOURSELF);
        const refused = [];
        const changes = [
          ['PUT', `/api-keys/${key.json.key.id}`, { name: 'Other' }], ['DELETE', `/api-keys/${key.json.key.id}`],
          ['PUT', `/auth/passkeys/me/${passkey!.id}`, { name: 'Other' }], ['DELETE', `/auth/passkeys/me/${passkey!.id}`],
          ['PUT', '/users/me/login-preference', { magicLinkEnabled: true }], ['DELETE', `/mcp-connections/${ai.json.connection.id}`],
        ] as const;
        for (const [method, path, body] of changes) {
          refused.push([method, path, ...answer(await e.call('host', `/api/v1${path}`, { method, jwt: token, body }))]);
        }
        expect(refused).toEqual(changes.map(([method, path]) => [method, path, ...AS_YOURSELF]));
        const TFA = '/api/v1/users/me/tfa';
        for (const [method, path] of [
          ['POST', '/enable'], ['POST', '/disable'], ['POST', '/methods/email'], ['POST', '/methods/sms'], ['POST', '/methods/sms/verify'],
          ['POST', '/methods/totp'], ['POST', '/methods/totp/verify'], ['POST', '/recovery-codes'], ['DELETE', '/methods/email'], ['DELETE', '/methods/sms'],
          ['DELETE', '/methods/totp'], ['PUT', '/preferred-method'], ['DELETE', '/devices'], ['DELETE', `/devices/${memberId}`],
        ] as const) {
          const r = await e.call('host', TFA + path, { method, jwt: token, body: { password: MEMBER.password, method: 'email' } });
          expect(answer(r), `${method} ${path}`).toEqual(AS_YOURSELF);
        }
        expect((await get(`${TFA}/status`, token)).status).toBe(200);
      } finally {
        await e.query(`UPDATE user_tenant_access SET role = 'bookkeeper' WHERE user_id = $1 AND tenant_id = $2`, [memberId, companyId]);
        await e.query('DELETE FROM passkeys');
      }
    });
  });

  describe('a download token', () => {
    const download = async (token: string) => {
      const r = await post('/api/v1/downloads/token', {}, token);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      return () => get(`/api/v1/accounts?_dl=${encodeURIComponent(r.json.token)}`);
    };

    it('ends with the sign-in it was made with', async () => {
      const s = await inCompany();
      const open = await download(s.accessToken);
      expect((await open()).status).toBe(200);
      await logout(s.refreshToken);
      expect(answer(await open())).toEqual(ENDED);
    });

    it('made while acting as another person ends with the acting person\'s sign-in', async () => {
      const admin = await inCompany();
      const open = await download(await actingAsMember(admin));
      expect((await open()).status).toBe(200);
      await logout(admin.refreshToken);
      expect(answer(await open())).toEqual(ENDED);
    });

    it('made with an API key works without a sign-in, until the key is turned off', async () => {
      const s = await inCompany();
      const key = await post('/api/v1/api-keys', { name: 'Reports', role: 'readonly' }, s.accessToken);
      await logout(s.refreshToken);
      const r = await post('/api/v1/downloads/token', {}, undefined, { 'x-api-key': key.json.apiKey });
      const open = () => get(`/api/v1/accounts?_dl=${encodeURIComponent(r.json.token)}`);
      expect((await open()).status).toBe(200);
      const again = await inCompany();
      expect((await e.call('host', `/api/v1/api-keys/${key.json.key.id}`, { method: 'DELETE', jwt: again.accessToken })).status).toBe(200);
      expect((await open()).status).toBe(401);
    });

    it('has the main Admin right only while the person has it', async () => {
      const s = await inCompany();
      const { token } = (await post('/api/v1/downloads/token', {}, s.accessToken)).json;
      const open = () => get(`/api/v1/admin/stats?_dl=${encodeURIComponent(token)}`);
      expect((await open()).status).toBe(200);
      await e.query('UPDATE users SET is_super_admin = false WHERE id = $1', [ownerId]);
      expect((await open()).status).toBe(403);
    });
  });
});

describe('in server mode', () => {
  beforeAll(async () => {
    stores.length = 0;
    e = await startLanEngine({ mode: 'server' });
    const [t] = await e.query<{ id: string }>(`INSERT INTO tenants (name, slug) VALUES ('Server Books', 'server-books') RETURNING id`);
    homeId = companyId = t!.id;
    const [u] = await e.query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, display_name, role, is_super_admin) VALUES ($1, $2, $3, 'Pat Owner', 'owner', true) RETURNING id`,
      [homeId, OWNER.email, await bcrypt.hash(OWNER.password, 4)]);
    ownerId = u!.id;
    await e.query(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'owner')`, [ownerId, homeId]);
    await addMember();
  }, 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);

  it('an access token is good until it expires', async () => {
    const s = await e.login('host');
    await logout(s.refreshToken);
    expect((await me(s.accessToken)).status).toBe(200);
  });

  it('acting as another person and download tokens carry no sign-in, and a switch makes a session', async () => {
    const s = await e.login('host');
    const start = await post(`/api/v1/admin/impersonate/${memberId}`, {}, s.accessToken);
    expect(claims(start.json.accessToken)).not.toHaveProperty('acting_sid');
    const { token } = (await post('/api/v1/downloads/token', {}, s.accessToken)).json;
    expect(Object.keys(claims(token)).sort()).toEqual(['companyId', 'exp', 'iat', 'isSuperAdmin', 'tenantId', 'typ', 'userId', 'userRole']);
    await logout(s.refreshToken);
    expect((await me(start.json.accessToken)).status).toBe(200);
    expect((await get(`/api/v1/accounts?_dl=${encodeURIComponent(token)}`)).status).toBe(200);
    const open = await post(SWITCH, { tenantId: companyId }, start.json.accessToken);
    expect(open.status).toBe(200);
    expect(cookieToken(open)).not.toBe('');
    expect(await sessionCount(memberId)).toBe(1);
    expect((await post('/api/v1/auth/change-password', { currentPassword: MEMBER.password, newPassword: 'my-own-password-1' }, start.json.accessToken)).status).toBe(200);
  });
});
