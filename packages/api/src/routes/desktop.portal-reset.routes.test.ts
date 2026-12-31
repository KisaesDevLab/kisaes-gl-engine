// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Resetting the main Admin's password through the firm's page
// (portal-reset-v1) through the REAL app.ts on its own database, with a
// freshly made trusted key in place of the shipped (empty) list: the link,
// the request, the completion, everything that cancels a request, a restored
// database, both races, the limits, and what must never leave the process.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import pg from 'pg';
import { MemoryStore } from 'express-rate-limit';
import { startLanEngine, OWNER, type LanEngine } from '../desktop/lan.test-support.js';

const KID = 'r2026a';
const signer = crypto.generateKeyPairSync('ed25519');
const stranger = crypto.generateKeyPairSync('ed25519');
vi.doMock('../desktop/portal-reset-keys.js', () => ({
  PORTAL_RESET_KEYS: [{ kid: KID, publicKey: signer.publicKey.export({ format: 'jwk' }).x! }],
}));
// Every limiter gets a store the tests can empty (limits have their own cases below).
const stores: MemoryStore[] = [];
vi.doMock('../utils/rate-limit-store.js', () => ({
  getRateLimitStore: () => { const s = new MemoryStore(); stores.push(s); return s; },
}));

const FIRM = 'firm_01JABCDEFGHJKMNPQRSTVWXYZ0';
const OTHER_FIRM = 'firm_01JABCDEFGHJKMNPQRSTVWXYZ1';
const LINK = '/api/v1/auth/portal-reset';
const REQUEST = '/api/v1/desktop/portal-reset/request';
const COMPLETE = '/api/v1/desktop/portal-reset/complete';
const NEW_PASSWORD = 'a-brand-new-password-1';
const KEY = /^[A-HJ-NP-Z2-9]{5}(-[A-HJ-NP-Z2-9]{5}){4}$/;

let e: LanEngine;
let ownerId = '';
let workspaceId = '';

/** What the firm's page does. */
function sign(requestCode: string, firmId = FIRM, by = signer, kid = KID): string {
  const signature = crypto.sign(null, Buffer.from(`VMFC1.${kid}.${firmId}.${requestCode}`, 'ascii'), by.privateKey);
  return `VMFC1.${kid}.${signature.toString('base64url')}`;
}

const session = async (password = OWNER.password) => (await e.login('host', { email: OWNER.email, password })).accessToken;
const link = (jwt: string, over: Record<string, unknown> = {}) =>
  e.call('host', LINK, { method: 'PUT', jwt, body: { firmId: FIRM, firmName: 'Example CPA', password: OWNER.password, ...over } });
const request = (body: unknown = {}) => e.call('host', REQUEST, { method: 'POST', body });
const complete = (resetCode: string, newPassword = NEW_PASSWORD) =>
  e.call('host', COMPLETE, { method: 'POST', body: { resetCode, newPassword } });
const answer = (r: { status: number; json: { error?: { code?: string } } }) => [r.status, r.json.error?.code];
const ENDED = [409, 'RESET_REQUEST_EXPIRED'];
const WRONG = [401, 'RESET_CODE_INVALID'];

async function linkedWithRequest(): Promise<string> {
  expect((await link(await session())).status).toBe(200);
  const r = await request();
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.requestCode as string;
}

const owner = async () => (await e.query<Record<string, unknown>>('SELECT * FROM users WHERE id = $1', [ownerId]))[0]!;
const row = async () => (await e.query<Record<string, unknown>>('SELECT * FROM desktop_portal_reset'))[0];
const audits = (type: string) => e.query<{ after_data: string; tenant_id: string }>(
  'SELECT after_data, tenant_id FROM audit_log WHERE entity_type = $1 ORDER BY created_at', [type]);
const passwordIs = async (password: string) => bcrypt.compare(password, (await owner())['password_hash'] as string);

async function addUser(name: string, role: string, superAdmin: boolean): Promise<{ id: string; email: string; password: string }> {
  const cred = { email: `${name}@example.test`, password: `${name}-password-123` };
  const [u] = await e.query<{ id: string }>(
    `INSERT INTO users (tenant_id, email, password_hash, display_name, role, is_super_admin) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [workspaceId, cred.email, await bcrypt.hash(cred.password, 4), name, role, superAdmin]);
  for (const t of [workspaceId, e.company]) {
    await e.query('INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, $3)', [u!.id, t, role]);
  }
  return { id: u!.id, ...cred };
}

beforeAll(async () => {
  e = await startLanEngine();
  const [u] = await e.query<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM users WHERE email = $1', [OWNER.email]);
  ownerId = u!.id;
  workspaceId = u!.tenant_id;
}, 300_000);
afterAll(async () => { await e?.close(); });

beforeEach(async () => {
  for (const s of stores) s.resetAll();
  await e.query('DELETE FROM desktop_portal_reset');
  await e.query("DELETE FROM audit_log WHERE entity_type LIKE 'user_%'");
  await e.query(
    `UPDATE users SET password_hash = $2, is_active = true, is_super_admin = true, login_failed_attempts = 0, login_locked_until = NULL WHERE id = $1`,
    [ownerId, await bcrypt.hash(OWNER.password, 4)]);
});

describe('the link', () => {
  it('is advertised, starts off, and turns on, changes and off again', async () => {
    expect((await e.call('host', '/api/v1/desktop/info')).json.capabilities).toContain('portal-reset-v1');
    const off = { linked: false, firmId: null, firmName: null, linkedAt: null };
    const jwt = await session();
    expect((await e.call('host', LINK, { jwt })).json).toEqual(off);

    const on = await link(jwt, { firmName: '  Example CPA  ' });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    expect(on.json).toEqual({ linked: true, firmId: FIRM, firmName: 'Example CPA', linkedAt: expect.stringMatching(/^\d{4}-.*Z$/) });
    expect((await e.call('host', LINK, { jwt })).json).toEqual(on.json);

    expect((await link(jwt, { firmId: OTHER_FIRM, firmName: 'Other' })).json).toMatchObject({ firmId: OTHER_FIRM, firmName: 'Other' });
    expect(await e.query('SELECT id FROM desktop_portal_reset')).toEqual([{ id: 1 }]);

    for (let i = 0; i < 2; i++) {
      const gone = await e.call('host', LINK, { method: 'DELETE', jwt });
      expect([gone.status, gone.json]).toEqual([200, off]);
    }
    expect(await row()).toBeUndefined();

    // One row per change, in the company's own log (the workspace's cannot be read); none for the DELETE that did nothing.
    const rows = await audits('user_portal_reset_link');
    expect(rows.map((r) => JSON.parse(r.after_data))).toEqual([
      { linked: true, firmId: FIRM, firmName: 'Example CPA' },
      { linked: true, firmId: OTHER_FIRM, firmName: 'Other' },
      { linked: false, firmId: OTHER_FIRM, firmName: 'Other' },
    ]);
    expect(rows.every((r) => r.tenant_id === e.company)).toBe(true);
  });

  it('needs the right password: 400, audited, five tries', async () => {
    const jwt = await session();
    for (let i = 0; i < 5; i++) expect(answer(await link(jwt, { password: 'not-the-password' }))).toEqual([400, 'INVALID_CURRENT_PASSWORD']);
    expect(answer(await link(jwt))).toEqual([429, 'RATE_LIMIT']);
    expect(await row()).toBeUndefined();
    expect((await owner())['login_failed_attempts']).toBe(0);
    const rows = await audits('user_portal_reset_link_failed');
    expect(rows).toHaveLength(5);
    expect(JSON.stringify(rows)).not.toContain('not-the-password');
  });

  it('refuses a bad body', async () => {
    const jwt = await session();
    const bad = [
      { firmId: 'firm_1' }, { firmId: `${FIRM}.` }, { firmId: FIRM.toLowerCase() }, { firmId: 7 },
      { firmName: '   ' }, { firmName: 'x'.repeat(201) }, { firmName: 'a\u0000b' }, { firmName: 'a\nb' }, { password: '' }, { extra: 1 },
    ];
    for (const over of bad) {
      stores.forEach((s) => s.resetAll());
      expect(answer(await link(jwt, over)), JSON.stringify(over)).toEqual([400, 'VALIDATION_ERROR']);
    }
    expect((await link(jwt, { firmName: 'x'.repeat(200) })).status).toBe(200);
  });

  it('only the main Admin, only with a session', async () => {
    const companyOwner = await addUser('company-owner', 'owner', false);
    const bookkeeper = await addUser('bookkeeper', 'bookkeeper', false);
    const { accessToken: ownerJwt } = await e.login('host', companyOwner);
    const { accessToken: bkJwt } = await e.login('host', bookkeeper);
    const jwt = await session();
    const key = 'sk_test_portal_reset_key_0001'; // gitleaks:allow (made up here)
    await e.query(
      `INSERT INTO api_keys (tenant_id, user_id, name, key_prefix, key_hash, role) VALUES ($1, $2, 'k', 'sk_test_', $3, 'owner')`,
      [e.company, ownerId, crypto.createHash('sha256').update(key).digest('hex')]);
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const body = method === 'PUT' ? { firmId: FIRM, firmName: 'F', password: companyOwner.password } : undefined;
      expect(answer(await e.call('host', LINK, { method, body, jwt: bkJwt })), method).toEqual([403, 'OWNER_REQUIRED']);
      expect(answer(await e.call('host', LINK, { method, body, jwt: ownerJwt })), method).toEqual([403, 'MAIN_ADMIN_REQUIRED']);
      expect((await e.call('host', LINK, { method, body })).status, method).toBe(401);
      expect(answer(await e.call('host', LINK, { method, body, headers: { 'x-api-key': key } })), method).toEqual([403, 'SESSION_AUTH_REQUIRED']);
    }
    // A token from before the demotion still says super admin; the database decides.
    await e.query('UPDATE users SET is_super_admin = false WHERE id = $1', [ownerId]);
    expect(answer(await link(jwt))).toEqual([403, 'MAIN_ADMIN_REQUIRED']);
    expect(await row()).toBeUndefined();
  });
});

describe('the request', () => {
  it('is refused while nothing is linked', async () => {
    expect(answer(await request())).toEqual([409, 'PORTAL_RESET_OFF']);
  });

  it('gives a code for an hour; the database keeps only its hash, and the body must be empty', async () => {
    const code = await linkedWithRequest();
    expect(code).toMatch(/^RQ(-[A-HJ-NP-Z2-9]{5}){5}$/);
    const saved = await row();
    expect(saved!['request_hash']).toBe(crypto.createHash('sha256').update(code).digest('hex'));
    expect(JSON.stringify(saved)).not.toContain(code);
    const [left] = await e.query<{ s: number }>('SELECT extract(epoch FROM request_expires_at - now())::int AS s FROM desktop_portal_reset');
    expect(left!.s).toBeGreaterThan(3500);
    expect(left!.s).toBeLessThanOrEqual(3600);
    const again = await request();
    expect(again.json).toEqual({ requestCode: expect.any(String), expiresInMinutes: 60, firmName: 'Example CPA' });
    expect(answer(await request({ email: OWNER.email }))).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('is limited to ten in 15 minutes', async () => {
    await linkedWithRequest();
    for (let i = 0; i < 9; i++) expect((await request()).status).toBe(200);
    expect(answer(await request())).toEqual([429, 'RATE_LIMIT']);
  });

  it('is off when the linked user is no longer the main Admin', async () => {
    await linkedWithRequest();
    await e.query('UPDATE users SET is_super_admin = false WHERE id = $1', [ownerId]);
    expect(answer(await request())).toEqual([409, 'PORTAL_RESET_OFF']);
  });
});

describe('the completion', () => {
  it('does what the recovery key does, once', async () => {
    const recovery = await import('../services/desktop-recovery-key.service.js');
    const oldKey = await recovery.issueRecoveryKey(ownerId);
    const requestCode = await linkedWithRequest();
    await e.query('UPDATE users SET login_failed_attempts = 5, login_locked_until = now() + interval \'1 hour\', password_change_required = true WHERE id = $1', [ownerId]);
    await e.query(`INSERT INTO api_keys (tenant_id, user_id, name, key_prefix, key_hash) VALUES ($1, $2, 'k2', 'kb_two', $3)`,
      [e.company, ownerId, crypto.randomBytes(32).toString('hex')]);
    await e.query(`INSERT INTO passkeys (user_id, credential_id, public_key) VALUES ($1, 'portal-reset-cred', 'x')`, [ownerId]);

    const code = sign(requestCode);
    const ok = await complete(` ${code}\r\n`);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toEqual({ recovered: true, email: OWNER.email, recoveryKey: expect.stringMatching(KEY) });

    const u = await owner();
    expect(u).toMatchObject({
      login_failed_attempts: 0, login_locked_until: null, password_change_required: false,
      recovery_key_hash: recovery.hashRecoveryKey(ok.json.recoveryKey),
    });
    expect(await passwordIs(NEW_PASSWORD)).toBe(true);
    expect(await e.query('SELECT 1 FROM sessions WHERE user_id = $1', [ownerId])).toEqual([]);
    expect(await e.query('SELECT 1 FROM api_keys WHERE user_id = $1 AND is_active', [ownerId])).toEqual([]);
    expect(await e.query('SELECT 1 FROM passkeys WHERE user_id = $1', [ownerId])).toEqual([]);
    expect(JSON.parse((await audits('user_password_recovery'))[0]!.after_data)).toMatchObject({ method: 'portal_reset', passkeysRemoved: 1 });
    expect(await row()).toMatchObject({ firm_id: FIRM, request_hash: null, request_expires_at: null });

    // Used up, for a good code and a bad one alike.
    expect(answer(await complete(code, 'another-password-22'))).toEqual(ENDED);
    expect(answer(await complete('nonsense', 'another-password-22'))).toEqual(ENDED);
    expect(await passwordIs(NEW_PASSWORD)).toBe(true);

    // The old recovery key is gone, the new one works.
    const recover = (recoveryKey: string) =>
      e.call('host', '/api/v1/desktop/recover-password', { method: 'POST', body: { email: OWNER.email, recoveryKey, newPassword: 'third-password-333' } });
    expect(answer(await recover(oldKey))).toEqual([401, 'INVALID_CREDENTIALS']);
    expect((await recover(ok.json.recoveryKey)).status).toBe(200);
  });

  it('a code that is not right is 401, changes nothing, and leaves the request open', async () => {
    const requestCode = await linkedWithRequest();
    const before = await owner();
    const wrong = [
      sign(requestCode, OTHER_FIRM), sign('RQ-K7MD9-XHTP4-QW8NC-3VRA6-GLCFU'), sign(requestCode, FIRM, stranger),
      sign(requestCode, FIRM, signer, 'r2026b'),
    ];
    for (const code of wrong) expect(answer(await complete(code))).toEqual(WRONG);
    expect(await owner()).toEqual(before);
    const reasons = (await audits('user_password_recovery_failed')).map((r) => JSON.parse(r.after_data));
    expect(reasons).toEqual(['bad_signature', 'bad_signature', 'bad_signature', 'unknown_kid']
      .map((reason) => ({ method: 'portal_reset', reason })));
    expect((await complete(sign(requestCode))).status).toBe(200);
  });

  it('has the recovery key\'s limit: five tries in 15 minutes, a good code included', async () => {
    const requestCode = await linkedWithRequest();
    for (let i = 0; i < 5; i++) expect(answer(await complete('VMFC1.x.y'))).toEqual(WRONG);
    expect(answer(await complete(sign(requestCode)))).toEqual([429, 'RATE_LIMIT']);
  });

  it('has the recovery key\'s password rules and a strict body; the request stays open', async () => {
    const requestCode = await linkedWithRequest();
    const code = sign(requestCode);
    expect(answer(await complete(code, 'short'))).toEqual([400, 'VALIDATION_ERROR']);
    expect(answer(await complete(code, 'é'.repeat(40)))).toEqual([400, 'VALIDATION_ERROR']);
    const extra = await e.call('host', COMPLETE, { method: 'POST', body: { resetCode: code, newPassword: NEW_PASSWORD, email: OWNER.email } });
    expect(answer(extra)).toEqual([400, 'VALIDATION_ERROR']);
    expect(JSON.stringify(extra.json)).not.toContain(code);
    expect((await complete(code)).status).toBe(200);
  });

  it('nothing linked, and an expired request (database clock), give the answer of a used one', async () => {
    expect(answer(await complete('VMFC1.x.y'))).toEqual(ENDED);
    const requestCode = await linkedWithRequest();
    await e.query("UPDATE desktop_portal_reset SET request_expires_at = now() - interval '1 second'");
    expect(answer(await complete(sign(requestCode)))).toEqual(ENDED);
    expect(answer(await complete('VMFC1.x.y'))).toEqual(ENDED);
    expect(await passwordIs(OWNER.password)).toBe(true);
  });
});

describe('what cancels an open request', () => {
  const admin = () => import('../services/admin.service.js');
  const CANCELS: Array<[string, () => Promise<unknown>]> = [
    ['unlinking and linking again', async () => {
      const jwt = await session();
      await e.call('host', LINK, { method: 'DELETE', jwt });
      return link(jwt);
    }],
    ['linking again to the same firm', async () => link(await session())],
    ['deactivating the user, even when switched on again', async () => {
      // Refused for the first main Admin.
      await e.query('UPDATE users SET is_super_admin = false WHERE id = $1', [ownerId]);
      await (await admin()).toggleUserActive(ownerId);
      await (await admin()).toggleUserActive(ownerId);
      return e.query('UPDATE users SET is_super_admin = true WHERE id = $1', [ownerId]);
    }],
    ['taking away main Admin, even when given back', async () => {
      await (await admin()).toggleSuperAdmin(ownerId);
      return (await admin()).toggleSuperAdmin(ownerId);
    }],
    ['changing the password', async () => (await import('../services/auth.service.js'))
      .changePassword(ownerId, { currentPassword: OWNER.password, newPassword: 'changed-password-77' })],
    ['an administrator setting the password', async () => {
      // Refused for a main Admin, as the temporary password below.
      await e.query('UPDATE users SET is_super_admin = false WHERE id = $1', [ownerId]);
      const { accessToken } = await e.login('host', second);
      const jwt = (await e.call('host', '/api/v1/auth/switch-tenant', { method: 'POST', jwt: accessToken, body: { tenantId: e.company } })).json.tokens.accessToken;
      const r = await e.call('host', `/api/v1/admin/users/${ownerId}/reset-password`, { method: 'POST', jwt, body: { password: 'set-by-an-admin-123' } });
      await e.query('UPDATE users SET is_super_admin = true WHERE id = $1', [ownerId]);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
    }],
    ['a temporary password', async () => {
      // Refused for a main Admin, so the linked user is one no longer when it is set, and is one again after.
      await e.query('UPDATE users SET is_super_admin = false WHERE id = $1', [ownerId]);
      await (await import('../services/auth.service.js')).setTemporaryPassword(e.company, ownerId, second.id);
      await e.query('UPDATE users SET is_super_admin = true WHERE id = $1', [ownerId]);
    }],
    ['an engine restart (the code is in memory only)', async () =>
      (await import('../desktop/portal-reset-request.js')).forgetRequestCodes()],
  ];

  let second: Awaited<ReturnType<typeof addUser>>;
  beforeAll(async () => { second = await addUser('second-admin', 'owner', true); });

  it.each(CANCELS)('%s', async (_what, cancel) => {
    const code = sign(await linkedWithRequest());
    await cancel();
    const before = (await owner())['password_hash'];
    expect(answer(await complete(code))).toEqual(ENDED);
    expect((await owner())['password_hash']).toBe(before);
    // The way in itself still works: a new request can be made and used.
    const next = await request();
    expect(next.status, JSON.stringify(next.json)).toBe(200);
    expect((await complete(sign(next.json.requestCode))).status).toBe(200);
  });

  it('a newer request replaces it: only the newer code works', async () => {
    const code = sign(await linkedWithRequest());
    const newer = sign((await request()).json.requestCode);
    expect(answer(await complete(code))).toEqual(WRONG);
    expect((await complete(newer)).status).toBe(200);
  });

  it('another user\'s changes do not', async () => {
    const other = await addUser('third-owner', 'owner', false);
    const code = sign(await linkedWithRequest());
    await (await import('../services/auth.service.js')).changePassword(other.id, { currentPassword: other.password, newPassword: 'changed-password-78' });
    await (await admin()).toggleUserActive(other.id);
    await (await admin()).resetUserPassword(other.id, 'set-by-an-admin-124', ownerId);
    expect((await complete(code)).status).toBe(200);
  });
});

describe('the recovery key', () => {
  const byKey = async (cred: { id: string; email: string }, newPassword: string) => {
    const recovery = await import('../services/desktop-recovery-key.service.js');
    return e.call('host', '/api/v1/desktop/recover-password',
      { method: 'POST', body: { email: cred.email, recoveryKey: await recovery.issueRecoveryKey(cred.id), newPassword } });
  };

  it('removes the link of the user it recovers, with the open request, and says so in the audit log', async () => {
    const code = sign(await linkedWithRequest());
    expect((await byKey({ id: ownerId, email: OWNER.email }, 'by-recovery-key-222')).status).toBe(200);
    expect(await row()).toBeUndefined();
    expect(answer(await complete(code))).toEqual(ENDED);
    expect(answer(await request())).toEqual([409, 'PORTAL_RESET_OFF']);
    const jwt = await session('by-recovery-key-222');
    expect((await e.call('host', LINK, { jwt })).json.linked).toBe(false);
    expect(JSON.parse((await audits('user_portal_reset_link')).at(-1)!.after_data))
      .toEqual({ linked: false, firmId: FIRM, firmName: 'Example CPA', reason: 'recovery_key' });
    // It can be turned on again, and with nothing linked there is no such audit row.
    expect((await link(jwt, { password: 'by-recovery-key-222' })).status).toBe(200);
    await e.call('host', LINK, { method: 'DELETE', jwt });
    const before = (await audits('user_portal_reset_link')).length;
    expect((await byKey({ id: ownerId, email: OWNER.email }, OWNER.password)).status).toBe(200);
    expect(await audits('user_portal_reset_link')).toHaveLength(before);
  });

  it('making a new one leaves the link and the open request alone', async () => {
    const code = sign(await linkedWithRequest());
    const r = await e.call('host', '/api/v1/auth/recovery-key/rotate', { method: 'POST', jwt: await session(), body: { password: OWNER.password } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await complete(code)).status).toBe(200);
  });

  it('leaves another user\'s link and request alone', async () => {
    const other = await addUser('fourth-admin', 'owner', true);
    const code = sign(await linkedWithRequest());
    expect((await byKey(other, 'by-recovery-key-333')).status).toBe(200);
    expect((await complete(code)).status).toBe(200);
    expect(await row()).toMatchObject({ user_id: ownerId, firm_id: FIRM });
  });
});

describe('an administrator setting a password', () => {
  const inCompany = async (cred: { email: string; password: string }) => {
    const { accessToken } = await e.login('host', cred);
    return (await e.call('host', '/api/v1/auth/switch-tenant', { method: 'POST', jwt: accessToken, body: { tenantId: e.company } })).json.tokens.accessToken as string;
  };
  const set = (jwt: string, id: string) =>
    e.call('host', `/api/v1/admin/users/${id}/reset-password`, { method: 'POST', jwt, body: { password: 'set-by-an-admin-125' } });

  it('is refused for their own account and for a main Admin, not for another person', async () => {
    const jwt = await inCompany(OWNER);
    expect(answer(await set(jwt, ownerId))).toEqual([403, 'CANNOT_TARGET_SELF']);
    expect(await passwordIs(OWNER.password)).toBe(true);
    expect(answer(await set(jwt, (await addUser('fifth-admin', 'owner', true)).id))).toEqual([403, 'SUPER_ADMIN_TARGET']);
    expect((await set(jwt, (await addUser('sixth-owner', 'owner', false)).id)).status).toBe(200);
  });
});

describe('no change without its audit row', () => {
  /** Runs `fn` while the audit log refuses rows of this type. */
  async function whileAuditFails(type: string, fn: () => Promise<{ status: number }>): Promise<void> {
    await e.query(`CREATE FUNCTION refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit refused'; END $$`);
    await e.query(`CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_log FOR EACH ROW WHEN (NEW.entity_type = '${type}') EXECUTE FUNCTION refuse_audit()`);
    try {
      expect((await fn()).status).toBe(500);
    } finally {
      await e.query('DROP TRIGGER refuse_audit ON audit_log');
      await e.query('DROP FUNCTION refuse_audit()');
    }
  }

  it('a completed reset: nothing changes and the same code still works after', async () => {
    const code = sign(await linkedWithRequest());
    const before = await owner();
    await whileAuditFails('user_password_recovery', () => complete(code));
    expect(await owner()).toEqual(before);
    expect((await complete(code)).status).toBe(200);
  });

  it('the recovery key: nothing changes and the same key still works after', async () => {
    const recovery = await import('../services/desktop-recovery-key.service.js');
    await linkedWithRequest();
    const recoveryKey = await recovery.issueRecoveryKey(ownerId);
    const use = () => e.call('host', '/api/v1/desktop/recover-password',
      { method: 'POST', body: { email: OWNER.email, recoveryKey, newPassword: 'by-recovery-key-222' } });
    const before = await owner();
    for (const type of ['user_password_recovery', 'user_portal_reset_link']) {
      await whileAuditFails(type, use);
      expect(await owner()).toEqual(before);
      expect(await row()).toMatchObject({ firm_id: FIRM });
    }
    expect((await use()).status).toBe(200);
  });

  it('linking and unlinking', async () => {
    const jwt = await session();
    await whileAuditFails('user_portal_reset_link', () => link(jwt));
    expect(await row()).toBeUndefined();
    expect((await link(jwt)).status).toBe(200);
    await whileAuditFails('user_portal_reset_link', () => e.call('host', LINK, { method: 'DELETE', jwt }));
    expect(await row()).toMatchObject({ firm_id: FIRM });
  });
});

describe('a restored database', () => {
  const putBack = async (saved: Record<string, unknown>) => {
    await e.query('DELETE FROM desktop_portal_reset');
    await e.query(
      `INSERT INTO desktop_portal_reset (id, user_id, firm_id, firm_name, linked_at, request_hash, request_expires_at)
       VALUES (1, $1, $2, $3, $4, $5, now() + interval '30 minutes')`,
      [saved['user_id'], saved['firm_id'], saved['firm_name'], saved['linked_at'], saved['request_hash']]);
  };

  it('does not reopen a request that was used after the backup', async () => {
    const code = sign(await linkedWithRequest());
    const saved = (await row())!;
    expect((await complete(code)).status).toBe(200);
    await putBack(saved);
    expect(answer(await complete(code, 'replayed-password-9'))).toEqual(ENDED);
    expect(await passwordIs('replayed-password-9')).toBe(false);
  });

  it('does not reopen a request that was cancelled after the backup', async () => {
    const code = sign(await linkedWithRequest());
    const saved = (await row())!;
    await e.call('host', LINK, { method: 'DELETE', jwt: await session() });
    await putBack(saved);
    expect(answer(await complete(code))).toEqual(ENDED);
  });
});

describe('races', () => {
  const waiters = (n: number) => expect.poll(async () => (await e.query(
    "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length, { timeout: 10_000 }).toBe(n);

  /** Holds the owner's row, so completions pass every check and then wait at their transaction. */
  async function whileOwnerLocked(start: () => Array<Promise<unknown>>, waiting: number, during?: () => Promise<unknown>): Promise<void> {
    const c = new pg.Client({ connectionString: e.dbUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [ownerId]);
      const running = start();
      await waiters(waiting);
      await during?.();
      await c.query('COMMIT');
      await Promise.all(running);
    } finally {
      await c.end();
    }
  }

  it('two completions at once: one wins, one recovery key is given', async () => {
    const code = sign(await linkedWithRequest());
    const results: Array<Awaited<ReturnType<typeof complete>>> = [];
    await whileOwnerLocked(() => ['race-password-one-1', 'race-password-two-2'].map(async (p, i) => { results[i] = await complete(code, p); }), 2);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results[0]!.status === 200 ? 0 : 1;
    expect(answer(results[1 - winner]!)).toEqual(ENDED);
    expect(await passwordIs(['race-password-one-1', 'race-password-two-2'][winner]!)).toBe(true);
    expect(await audits('user_password_recovery')).toHaveLength(1);
  });

  it('an unlink that lands before a checked completion commits wins', async () => {
    const jwt = await session();
    const code = sign(await linkedWithRequest());
    let done: Awaited<ReturnType<typeof complete>> | undefined;
    await whileOwnerLocked(() => [complete(code).then((r) => { done = r; })], 1, async () => {
      expect((await e.call('host', LINK, { method: 'DELETE', jwt })).status).toBe(200);
    });
    expect(answer(done!)).toEqual(ENDED);
    expect(await passwordIs(OWNER.password)).toBe(true);
  });

  it('a completion and a password change at once: the first one stands', async () => {
    const { changePassword } = await import('../services/auth.service.js');
    for (const resetFirst of [true, false]) {
      await e.query('UPDATE users SET password_hash = $2 WHERE id = $1', [ownerId, await bcrypt.hash(OWNER.password, 4)]);
      const code = sign(await linkedWithRequest());
      const results: Record<string, unknown> = {};
      const viaCode = async () => { results['code'] = answer(await complete(code)); };
      const viaChange = () => changePassword(ownerId, { currentPassword: OWNER.password, newPassword: 'changed-password-79' })
        .then(() => { results['change'] = 'changed'; }, (err: { code?: string }) => { results['change'] = err.code; });
      const [first, second] = resetFirst ? [viaCode, viaChange] : [viaChange, viaCode];
      let after: Promise<unknown> | undefined;
      await whileOwnerLocked(() => [first()], 1, async () => { after = second(); await waiters(2); });
      await after;
      expect(results).toEqual(resetFirst
        ? { code: [200, undefined], change: 'INVALID_CURRENT_PASSWORD' } : { code: ENDED, change: 'changed' });
      expect(await passwordIs(resetFirst ? NEW_PASSWORD : 'changed-password-79')).toBe(true);
    }
  });

  it('a completion and the recovery key at once: no deadlock, one wins', async () => {
    const recovery = await import('../services/desktop-recovery-key.service.js');
    for (const resetFirst of [true, false, true, false]) {
      stores.forEach((s) => s.resetAll());
      await e.query('UPDATE users SET password_hash = $2 WHERE id = $1', [ownerId, await bcrypt.hash(OWNER.password, 4)]);
      const recoveryKey = await recovery.issueRecoveryKey(ownerId);
      const code = sign(await linkedWithRequest());
      let byCode: number | undefined;
      let byKey: number | undefined;
      const viaCode = async () => { byCode = (await complete(code, 'by-reset-code-111')).status; };
      const viaKey = async () => {
        byKey = (await e.call('host', '/api/v1/desktop/recover-password',
          { method: 'POST', body: { email: OWNER.email, recoveryKey, newPassword: 'by-recovery-key-222' } })).status;
      };
      await whileOwnerLocked(() => (resetFirst ? [viaCode(), viaKey()] : [viaKey(), viaCode()]), 2);
      expect([[200, 401], [409, 200]]).toContainEqual([byCode, byKey]);
      expect(await passwordIs(byCode === 200 ? 'by-reset-code-111' : 'by-recovery-key-222')).toBe(true);
    }
  });
});

describe('nothing leaves the process', () => {
  it('no code, password or key in the logs or the audit log', async () => {
    const lines: string[] = [];
    const spies = [
      ...(['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => { lines.push(a.map(String).join(' ')); })),
      ...[process.stdout, process.stderr].map((s) => vi.spyOn(s, 'write').mockImplementation((c) => { lines.push(String(c)); return true; })),
    ];
    let secrets: string[] = [];
    try {
      const requestCode = await linkedWithRequest();
      const code = sign(requestCode);
      await complete(sign(requestCode, OTHER_FIRM));
      const ok = await complete(code);
      expect(ok.status).toBe(200);
      secrets = [requestCode, requestCode.slice(3), code, code.split('.')[2]!, ok.json.recoveryKey, NEW_PASSWORD, OWNER.password];
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const audit = JSON.stringify(await e.query('SELECT * FROM audit_log'));
    for (const s of secrets) {
      expect(lines.join('\n')).not.toContain(s);
      expect(audit).not.toContain(s);
    }
    expect((await audits('user_portal_reset_request')).map((r) => JSON.parse(r.after_data))).toEqual([{ expiresInMinutes: 60 }]);
    expect((await audits('user_password_recovery')).map((r) => JSON.parse(r.after_data))).toEqual([
      expect.objectContaining({ method: 'portal_reset', firmId: FIRM, sessionsRevoked: true, lockoutCleared: true }),
    ]);
  });

  it('the table is in no company archive and no system backup', async () => {
    const { buildPortabilityPlan } = await import('../services/tenant-portability/plan.js');
    expect((await buildPortabilityPlan()).bucketOf.get('desktop_portal_reset')).toBe('excluded');
    const { getSystemBackupTablePlan } = await import('../services/backup-table-plan.js');
    expect((await getSystemBackupTablePlan()).excluded).toContain('desktop_portal_reset');
  });
});
