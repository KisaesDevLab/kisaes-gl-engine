// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The main Admins of a desktop install (main-admin-list-v1), through the REAL
// app.ts on its own database: every main Admin sees the list, the first one
// takes the right from another with their password, and the person is then an
// ordinary user with the companies they belong to. The first one stays first.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import pg from 'pg';
import { MemoryStore } from 'express-rate-limit';
import { startLanEngine, DEVICE_A, OWNER, type LanEngine } from '../desktop/lan.test-support.js';

const stores: MemoryStore[] = [];
vi.doMock('../utils/rate-limit-store.js', () => ({
  getRateLimitStore: () => { const s = new MemoryStore(); stores.push(s); return s; },
}));

type Reply = { status: number; json: any; cookies: string[] };
type Request = () => Promise<Reply>;
interface Person { id: string; email: string; password: string }

const LIST = '/api/v1/auth/main-admins';
const SWITCH = '/api/v1/auth/switch-tenant';
const FIRM = { firmId: 'firm_01JABCDEFGHJKMNPQRSTVWXYZ0', firmName: 'Example CPA' };
const answer = (r: Reply) => [r.status, r.json?.error?.code];
const ENDED = [401, 'SESSION_REVOKED'];

let e: LanEngine;
let owner: Person;
let homeId = '';
/** Everybody's company, and one that only its books are in. */
let companyId = '';
let otherId = '';
let books: Record<string, string> = {};

const get = (p: string, jwt?: string): Promise<Reply> => e.call('host', p, { jwt });
const post = (p: string, body?: unknown, jwt?: string): Promise<Reply> => e.call('host', p, { method: 'POST', body, jwt });
const remove = (id: string, jwt: string, password = OWNER.password) => post(`${LIST}/${id}/remove`, { password }, jwt);
const signIn = (p: Person): Promise<Reply> => post('/api/v1/auth/login', { email: p.email, password: p.password });
const tokenOf = async (p: Person): Promise<string> => {
  const r = await signIn(p);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.tokens.accessToken as string;
};
const open = (tenantId: string, jwt: string) => post(SWITCH, { tenantId }, jwt);
const inCompany = async (p: Person, tenantId = companyId): Promise<string> => {
  const r = await open(tenantId, await tokenOf(p));
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.tokens.accessToken as string;
};
/** An AI connection made in a session of the company. */
const connect = (jwt: string, tenantId = companyId, name = 'Assistant'): Promise<Reply> =>
  e.call('host', '/api/v1/mcp-connections', { method: 'POST', jwt, company: books[tenantId], body: { name, role: 'readonly' } });
const connectionOn = async (id: string) =>
  (await e.query('SELECT 1 FROM users u JOIN api_keys k ON k.user_id = u.id WHERE u.id = $1 AND u.is_active AND k.is_active', [id])).length === 1;
const me = (jwt: string) => get('/api/v1/auth/me', jwt);
const user = async (id: string) => (await e.query<Record<string, any>>('SELECT * FROM users WHERE id = $1', [id]))[0]!;
const isMainAdmin = async (p: Person) => (await user(p.id))['is_super_admin'] as boolean;
const workspaceRole = async (id: string) =>
  (await e.query<{ role: string }>('SELECT role FROM user_tenant_access WHERE user_id = $1 AND tenant_id = $2', [id, homeId]))[0]?.role;
const sessionCount = async (id: string) => (await e.query('SELECT 1 FROM sessions WHERE user_id = $1', [id])).length;
const audits = (type: string) => e.query<Record<string, any>>(
  `SELECT tenant_id, entity_id, user_id, before_data, after_data FROM audit_log WHERE entity_type = $1 ORDER BY id`, [type]);
const data = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) as unknown : v);

/** A person with a row for the workspace and for `company`; `createdAt` is SQL. */
async function addPerson(name: string, mainAdmin: boolean, opts: { createdAt?: string; role?: string } = {}): Promise<Person> {
  const p = { email: `${name.toLowerCase()}@example.test`, password: `${name}-password-123` };
  const [u] = await e.query<{ id: string }>(
    `INSERT INTO users (tenant_id, email, password_hash, display_name, role, is_super_admin, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, ${opts.createdAt ?? 'clock_timestamp()'}) RETURNING id`,
    [homeId, p.email, await bcrypt.hash(p.password, 4), name, opts.role ?? 'bookkeeper', mainAdmin]);
  await e.query(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'readonly'), ($1, $3, $4)`,
    [u!.id, homeId, companyId, opts.role ?? 'bookkeeper']);
  return { id: u!.id, ...p };
}

/** Holds `lock`, starts each request once the ones before it wait, lets go, and resolves to the answers. */
async function inOrder(requests: Request[], rowOf: string): Promise<Reply[]> {
  const c = new pg.Client({ connectionString: e.dbUrl });
  await c.connect();
  const started: Array<Promise<Reply>> = [];
  try {
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [rowOf]);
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

async function start(mode: 'desktop' | 'lan'): Promise<void> {
  stores.length = 0;
  e = await startLanEngine({ mode, env: { MAX_SESSIONS_PER_USER: '10' } });
  companyId = e.company;
  const [u] = await e.query<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM users WHERE email = $1', [OWNER.email]);
  owner = { id: u!.id, email: OWNER.email, password: OWNER.password };
  homeId = u!.tenant_id;
  [{ id: otherId }] = await e.query<{ id: string }>(`INSERT INTO tenants (name, slug) VALUES ('Other Books', 'other-books') RETURNING id`) as [{ id: string }];
  await e.query(`INSERT INTO companies (tenant_id, business_name) VALUES ($1, 'Other Books')`, [otherId]);
  books = Object.fromEntries((await e.query<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM companies')).map((c) => [c.tenant_id, c.id]));
}
async function clean(): Promise<void> {
  for (const s of stores) s.resetAll();
  for (const t of ['sessions', 'api_keys', 'desktop_portal_reset', 'audit_log', 'mcp_actions', 'mcp_connections', 'tfa_codes', 'tfa_config']) await e.query(`DELETE FROM ${t}`);
  await e.query('DELETE FROM user_tenant_access WHERE user_id <> $1', [owner.id]);
  await e.query('DELETE FROM users WHERE id <> $1', [owner.id]);
  await e.query('UPDATE users SET password_hash = $2, is_active = true, is_super_admin = true WHERE id = $1', [owner.id, await bcrypt.hash(OWNER.password, 4)]);
}

describe('in the desktop app', () => {
  beforeAll(() => start('desktop'), 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);

  describe('the list', () => {
    it('is advertised', async () => {
      expect((await get('/api/v1/desktop/info')).json.capabilities).toContain('main-admin-list-v1');
    });

    it('names every main Admin, inactive ones too, the first one first, to each of them', async () => {
      const second = await addPerson('Second', true);
      const third = await addPerson('Third', true);
      await addPerson('Ordinary', false, { role: 'owner' });
      await e.query('UPDATE users SET is_active = false WHERE id = $1', [second.id]);

      const r = await get(LIST, await tokenOf(owner));
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json).toEqual({
        mainAdmins: [
          { id: owner.id, email: OWNER.email, displayName: OWNER.displayName, isActive: true, createdAt: expect.stringMatching(/^\d{4}-.*Z$/), isFirst: true,
            companies: [{ id: companyId, name: 'Lan Test Co', role: 'owner' }] },
          { id: second.id, email: second.email, displayName: 'Second', isActive: false, createdAt: expect.any(String), isFirst: false,
            companies: [{ id: companyId, name: 'Lan Test Co', role: 'bookkeeper' }] },
          { id: third.id, email: third.email, displayName: 'Third', isActive: true, createdAt: expect.any(String), isFirst: false,
            companies: [{ id: companyId, name: 'Lan Test Co', role: 'bookkeeper' }] },
        ],
        canRemove: true,
      });
      const theirs = await get(LIST, await tokenOf(third));
      expect(theirs.json).toEqual({ ...r.json, canRemove: false });
    });

    it('says which companies each belongs to, by name, and removing leaves those', async () => {
      const second = await addPerson('Second', true, { role: 'accountant' });
      const [early, off] = await e.query<{ id: string }>(`INSERT INTO tenants (name, slug) VALUES ('an early one', 'early'), ('Switched off', 'off') RETURNING id`);
      await e.query(`INSERT INTO user_tenant_access (user_id, tenant_id, role, is_active) VALUES ($1, $2, 'readonly', true), ($1, $3, 'owner', false)`,
        [second.id, early!.id, off!.id]);
      const jwt = await tokenOf(owner);
      const theirs = [{ id: early!.id, name: 'an early one', role: 'readonly' }, { id: companyId, name: 'Lan Test Co', role: 'accountant' }];
      expect((await get(LIST, jwt)).json.mainAdmins[1]).toMatchObject({ id: second.id, companies: theirs });
      const reply = await remove(second.id, jwt);
      expect(reply.json.mainAdmins).toMatchObject([{ id: owner.id, companies: [{ id: companyId }] }]);
      expect((await get('/api/v1/tenants', await tokenOf(second))).json.map((t: { id: string }) => t.id).sort()).toEqual(theirs.map((t) => t.id).sort());
    });

    it('is not kept by anything on the way', async () => {
      const r = await e.call('host', LIST, { jwt: await tokenOf(owner) });
      expect([r.status, r.headers.get('cache-control')]).toEqual([200, 'no-store']);
    });

    it('and removing are for a signed-in main Admin', async () => {
      const second = await addPerson('Second', true);
      const companyOwner = await addPerson('Ordinary', false, { role: 'owner' });
      const jwt = await inCompany(companyOwner);
      expect(answer(await get(LIST, jwt))).toEqual([403, 'MAIN_ADMIN_REQUIRED']);
      expect(answer(await remove(second.id, jwt, companyOwner.password))).toEqual([403, 'MAIN_ADMIN_REQUIRED']);
      expect((await get(LIST)).status).toBe(401);
      const key = await post('/api/v1/api-keys', { name: 'Key' }, await inCompany(owner));
      expect((await e.call('host', LIST, { headers: { 'x-api-key': key.json.apiKey } })).status).toBe(403);
      expect(await isMainAdmin(second)).toBe(true);
    });
  });

  describe('removing a main Admin', () => {
    it('makes them an ordinary user with their own companies', async () => {
      const second = await addPerson('Second', true);
      const before = await inCompany(second, otherId);
      const jwt = await tokenOf(owner);
      const r = await remove(second.id, jwt);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json).toEqual((await get(LIST, jwt)).json);
      expect(r.json.mainAdmins.map((a: Person) => a.id)).toEqual([owner.id]);

      expect(answer(await me(before))).toEqual(ENDED);
      const again = await signIn(second);
      expect([again.status, again.json.user.isSuperAdmin]).toEqual([200, false]);
      const now = again.json.tokens.accessToken as string;
      expect((await get('/api/v1/tenants', now)).json.map((t: { id: string }) => t.id)).toEqual([companyId]);
      expect((await open(otherId, now)).status).toBe(403);
      const books = await open(companyId, now);
      expect(books.status).toBe(200);
      const inBooks = books.json.tokens.accessToken as string;
      expect((await get('/api/v1/accounts', inBooks)).status).toBe(200);
      expect((await get('/api/v1/admin/stats', inBooks)).status).toBe(403);
      expect(answer(await get(LIST, inBooks))).toEqual([403, 'MAIN_ADMIN_REQUIRED']);
    });

    it('ends their sign-ins, API keys and link to a firm, and what they made with them', async () => {
      const second = await addPerson('Second', true);
      const member = await addPerson('Member', false);
      const jwt = await inCompany(second);
      const key = await post('/api/v1/api-keys', { name: 'Theirs' }, jwt);
      expect(key.status, JSON.stringify(key.json)).toBe(201);
      const acting = await post(`/api/v1/admin/impersonate/${member.id}`, {}, jwt);
      const actingIn = (await open(companyId, acting.json.accessToken)).json.tokens.accessToken as string;
      const dl = `/api/v1/accounts?_dl=${encodeURIComponent((await post('/api/v1/downloads/token', {}, jwt)).json.token as string)}`;
      await e.query(`INSERT INTO desktop_portal_reset (id, user_id, firm_id, firm_name, request_hash, request_expires_at) VALUES (1, $1, $2, $3, $4, now() + interval '1 hour')`,
        [second.id, FIRM.firmId, FIRM.firmName, 'a'.repeat(64)]);
      const withKey = () => e.call('host', '/api/v1/accounts', { headers: { 'x-api-key': key.json.apiKey } });
      for (const r of [await withKey(), await get('/api/v1/accounts', actingIn), await get(dl)]) expect(r.status, JSON.stringify(r.json)).toBe(200);
      const sessionsBefore = await sessionCount(second.id);

      const ownerJwt = await inCompany(owner);
      expect((await remove(second.id, ownerJwt)).status).toBe(200);
      expect((await withKey()).status).toBe(401);
      expect(answer(await get('/api/v1/accounts', actingIn))).toEqual(ENDED);
      expect(answer(await get(dl))).toEqual(ENDED);
      expect(await e.query('SELECT 1 FROM desktop_portal_reset')).toEqual([]);
      expect(await sessionCount(second.id)).toBe(0);

      const [row, ...more] = await audits('user_super_admin');
      expect(more).toEqual([]);
      expect(row).toMatchObject({ tenant_id: companyId, entity_id: second.id, user_id: owner.id });
      expect([data(row!['before_data']), data(row!['after_data'])])
        .toEqual([{ isSuperAdmin: true }, { isSuperAdmin: false, sessionsEnded: sessionsBefore, keysRevoked: 1, aiConnectionsEnded: 0 }]);
      const [link] = await audits('user_portal_reset_link');
      expect(link).toMatchObject({ entity_id: second.id, user_id: owner.id });
      expect(data(link!['after_data'])).toEqual({ linked: false, ...FIRM, reason: 'main_admin_removed' });
    });

    it('turns off the AI connections they made or hold the key of, in every company', async () => {
      const [second, third] = [await addPerson('Second', true), await addPerson('Third', true)];
      const [ownerJwt, theirs, thirds] = [await inCompany(owner), await inCompany(second), await inCompany(third)];
      const confirm = (id: string, jwt: string) => post(`/api/v1/mcp-connections/${id}/confirm`, {}, jwt);
      const made = async (r: Promise<Reply>) => {
        const { status, json } = await r;
        expect(status, JSON.stringify(json)).toBe(201);
        return { id: json.connection.id as string, key: json.apiKey as string };
      };
      const here = await made(connect(theirs));
      const there = await made(connect(await inCompany(second, otherId), otherId));
      const confirmedByOwner = await made(connect(theirs));
      const confirmedByThem = await made(connect(ownerJwt));
      const confirmedSince = await made(connect(ownerJwt));
      const thirdOnes = await made(connect(thirds));
      const noRecord = await made(connect(theirs));
      expect((await confirm(confirmedByOwner.id, ownerJwt)).status).toBe(200);
      const theirKey = await confirm(confirmedByThem.id, theirs);
      expect(theirKey.status, JSON.stringify(theirKey.json)).toBe(200);
      for (const jwt of [theirs, ownerJwt]) expect((await confirm(confirmedSince.id, jwt)).status).toBe(200);
      await e.query(`DELETE FROM audit_log WHERE entity_type = 'mcp_connection' AND entity_id = $1`, [noRecord.id]);
      const settings = await e.call('host', '/api/v1/mcp-settings', { method: 'PUT', jwt: ownerJwt, company: books[companyId], body: { enabled: true, read: true } });
      expect(settings.status, JSON.stringify(settings.json)).toBe(200);
      const use = async (key: string) => (await e.call('host', '/api/v1/accounts', { headers: { 'x-api-key': key }, company: books[companyId] })).status;
      expect(await use(theirKey.json.apiKey)).toBe(200);

      expect((await remove(second.id, ownerJwt)).status).toBe(200);
      expect(await use(theirKey.json.apiKey)).toBe(403);
      expect(await use(here.key)).toBe(403);
      for (const c of [here, there, confirmedByOwner, confirmedByThem]) expect(await connectionOn(c.id)).toBe(false);
      for (const c of [confirmedSince, thirdOnes, noRecord]) expect(await connectionOn(c.id)).toBe(true);
      const list = await get('/api/v1/mcp-connections', ownerJwt);
      expect(list.json.connections.filter((c: { isActive: boolean }) => c.isActive).map((c: { id: string }) => c.id).sort())
        .toEqual([confirmedSince.id, thirdOnes.id, noRecord.id].sort());
      expect(data((await audits('user_super_admin'))[0]!['after_data'])).toMatchObject({ aiConnectionsEnded: 4 });
      const off = (await audits('mcp_connection')).filter((r) => (data(r['after_data']) as { action?: string }).action === 'revoke');
      expect(off.map((r) => [r['tenant_id'], r['entity_id'], r['user_id']]).sort())
        .toEqual([here, there, confirmedByOwner, confirmedByThem].map((c) => (c === there ? [otherId, c.id, null] : [companyId, c.id, owner.id])).sort());
    });

    it('leaves the companies the first one does not belong to with backups that restore', async () => {
      const [second, third] = [await addPerson('Second', true), await addPerson('Third', true)];
      await e.query("UPDATE users SET display_name = 'First Admin' WHERE id = $1", [owner.id]);
      const made = await post('/api/v1/tenants', { name: 'Theirs' }, await tokenOf(second));
      expect(made.status, JSON.stringify(made.json)).toBe(201);
      const theirs = made.json.id as string;
      const [books] = await e.query<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1', [theirs]);
      const connection = async (name: string) => {
        const r = await e.call('host', '/api/v1/mcp-connections', { method: 'POST', jwt: await inCompany(second, theirs), company: books!.id, body: { name, role: 'readonly' } });
        expect(r.status, JSON.stringify(r.json)).toBe(201);
        return r.json.connection.id as string;
      };
      const [idle, applying] = [await connection('Idle'), await connection('Applying')];
      const change = (id: string, status: string, next: number) => e.query(
        `INSERT INTO mcp_actions (tenant_id, company_id, connection_id, status, classes, summary, steps, payload, payload_sha256, next_step)
         VALUES ($1, $2, $3, $4, '{create}', 'A change', '[]', '', repeat('a', 64), $5)`, [theirs, books!.id, id, status, next]);
      await change(idle, 'waiting', 0);
      await change(idle, 'interrupted', 1);
      await change(applying, 'applying', 0);
      await e.query('INSERT INTO desktop_portal_reset (id, user_id, firm_id, firm_name) VALUES (1, $1, $2, $3)', [second.id, FIRM.firmId, FIRM.firmName]);

      expect((await remove(second.id, await inCompany(owner))).status).toBe(200);
      const rows = (await e.query<Record<string, any>>('SELECT * FROM audit_log WHERE tenant_id = $1 ORDER BY id', [theirs]))
        .map((r): Record<string, any> => ({ ...r, after: data(r['after_data']) })).filter((r) => r['after']?.by !== undefined);
      expect(rows.map((r) => [r['entity_type'], r['after'].action ?? r['after'].status ?? null]).sort()).toEqual([
        ['mcp_action', 'failed'], ['mcp_action', 'rejected'], ['mcp_connection', 'revoke'], ['mcp_connection', 'revoke_pending'],
        ['user_portal_reset_link', null], ['user_super_admin', null]]);
      for (const r of rows) expect([r['user_id'], r['after'].by]).toEqual([null, 'First Admin']);
      const inBoth = (await audits('user_super_admin')).find((r) => r['tenant_id'] === companyId)!;
      expect(inBoth['user_id']).toBe(owner.id);
      expect(data(inBoth['after_data'])).not.toHaveProperty('by');

      // Another person's test restore of a backup made since.
      await e.query("UPDATE mcp_actions SET status = 'done' WHERE status = 'applying'");
      const jwt = await inCompany(third, theirs);
      const finished = async (r: Reply) => {
        expect(r.status, JSON.stringify(r.json)).toBe(202);
        for (;;) {
          const job = (await get(`/api/v1/tenant-archives/jobs/${r.json.jobId}`, jwt)).json;
          if (job.status === 'succeeded' || job.status === 'failed') { expect(job.error).toBeUndefined(); return job.result; }
          await new Promise((done) => setTimeout(done, 50));
        }
      };
      const passphrase = 'a passphrase for this test';
      const backup = await finished(await post(`/api/v1/tenants/${theirs}/archives`, { passphrase }, jwt));
      const { testRestore } = await finished(await post('/api/v1/tenant-archives/test-restore', { passphrase, path: backup.path }, jwt));
      expect([testRestore.passed, testRestore.failures]).toEqual([true, []]);
    });

    it('turns off a switched-off AI connection of theirs too: switched on again, its key does not work', async () => {
      const second = await addPerson('Second', true);
      const [ownerJwt, theirs] = [await inCompany(owner), await inCompany(second)];
      const [person, access] = [await connect(theirs), await connect(theirs)];
      const ids = [person, access].map((r) => r.json.connection.id as string);
      await e.query('UPDATE users SET is_active = false WHERE id = $1', [ids[0]]);
      await e.query('UPDATE user_tenant_access SET is_active = false WHERE user_id = $1', [ids[1]]);
      expect((await remove(second.id, ownerJwt)).status).toBe(200);
      expect(data((await audits('user_super_admin'))[0]!['after_data'])).toMatchObject({ aiConnectionsEnded: 2 });
      await e.query('UPDATE users SET is_active = true WHERE id = ANY($1)', [ids]);
      await e.query('UPDATE user_tenant_access SET is_active = true WHERE user_id = ANY($1)', [ids]);
      for (const id of ids) expect(await connectionOn(id)).toBe(false);
      const settings = await e.call('host', '/api/v1/mcp-settings', { method: 'PUT', jwt: ownerJwt, company: books[companyId], body: { enabled: true, read: true } });
      expect(settings.status, JSON.stringify(settings.json)).toBe(200);
      for (const r of [person, access]) {
        expect((await e.call('host', '/api/v1/accounts', { headers: { 'x-api-key': r.json.apiKey }, company: books[companyId] })).status).toBe(403);
      }
    });

    it('works whatever a restored company\'s audit trail and AI changes hold', async () => {
      const second = await addPerson('Second', true);
      const [ownerJwt, theirs] = [await inCompany(owner), await inCompany(second)];
      const id = (r: Reply) => { expect(r.status, JSON.stringify(r.json)).toBe(201); return r.json.connection.id as string; };
      const unrelated = id(await connect(await inCompany(owner, otherId), otherId));
      const [partlyDone, confirmed] = [id(await connect(theirs)), id(await connect(ownerJwt))];
      const audit = (tenantId: string, connection: string, by: string, after: string) => e.query(
        `INSERT INTO audit_log (tenant_id, action, entity_type, entity_id, user_id, after_data) VALUES ($1, 'update', 'mcp_connection', $2, $3, $4::jsonb)`,
        [tenantId, connection, by, after]);
      for (const after of ['"not JSON"', '"{"', '""', '[]', '7', 'null']) await audit(otherId, unrelated, second.id, after);
      await audit(companyId, confirmed, second.id, '{"action": "confirm"}');
      const changes = [];
      for (const steps of ['[null, {}, {"path": 5}]', '"[]"', '{}']) {
        const [row] = await e.query<{ id: string }>(
          `INSERT INTO mcp_actions (tenant_id, company_id, connection_id, status, classes, summary, steps, payload, payload_sha256, next_step)
           VALUES ($1, $2, $3, 'interrupted', '{create}', 'Restored', $4::jsonb, '', repeat('a', 64), 3) RETURNING id`,
          [companyId, books[companyId], partlyDone, steps]);
        changes.push(row!.id);
      }

      const r = await remove(second.id, ownerJwt);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect([await connectionOn(partlyDone), await connectionOn(confirmed), await connectionOn(unrelated)]).toEqual([false, false, true]);
      expect(await e.query('SELECT DISTINCT status FROM mcp_actions WHERE id = ANY($1)', [changes])).toEqual([{ status: 'failed' }]);
    });

    it('leaves them the workspace role of an invited person', async () => {
      const second = await addPerson('Second', true);
      const jwt = await inCompany(owner);
      const invited = await post('/api/v1/company/invite-user', { email: 'invited@example.test', displayName: 'Invited', role: 'bookkeeper' }, jwt);
      expect(invited.status, JSON.stringify(invited.json)).toBe(201);
      const [other] = await e.query<{ id: string }>(`SELECT id FROM users WHERE email = 'invited@example.test'`);
      expect((await post(`/api/v1/admin/users/${second.id}/set-role`, { role: 'owner' }, jwt)).status).toBe(200);
      expect(await workspaceRole(second.id)).toBe('owner');
      expect((await remove(second.id, jwt)).status).toBe(200);
      expect(await workspaceRole(second.id)).toBe('readonly');
      expect(await workspaceRole(other!.id)).toBe('readonly');
      // Nor does a new role change it for somebody who is no main Admin.
      for (const role of ['owner', 'accountant']) {
        expect((await post(`/api/v1/admin/users/${second.id}/set-role`, { role }, jwt)).status).toBe(200);
        expect([(await user(second.id))['role'], await workspaceRole(second.id)]).toEqual([role, 'readonly']);
      }
    });

    it('leaves the first one\'s own link to a firm, keys and sign-in', async () => {
      const second = await addPerson('Second', true);
      await e.query(`INSERT INTO desktop_portal_reset (id, user_id, firm_id, firm_name) VALUES (1, $1, $2, $3)`, [owner.id, FIRM.firmId, FIRM.firmName]);
      const jwt = await inCompany(owner);
      const key = await post('/api/v1/api-keys', { name: 'Own' }, jwt);
      expect((await remove(second.id, jwt)).status).toBe(200);
      expect((await e.query('SELECT 1 FROM desktop_portal_reset')).length).toBe(1);
      expect((await me(jwt)).status).toBe(200);
      expect((await e.call('host', '/api/v1/accounts', { headers: { 'x-api-key': key.json.apiKey } })).status).toBe(200);
    });

    it('works for one who is inactive; made active again, they are an ordinary user', async () => {
      const second = await addPerson('Second', true);
      await e.query('UPDATE users SET is_active = false WHERE id = $1', [second.id]);
      const jwt = await inCompany(owner);
      expect((await remove(second.id.toUpperCase(), jwt)).status).toBe(200);
      expect((await post(`/api/v1/admin/users/${second.id}/toggle-active`, {}, jwt)).json).toEqual({ isActive: true });
      expect((await signIn(second)).json.user.isSuperAdmin).toBe(false);
    });

    it('says why it is refused, and changes nothing', async () => {
      const second = await addPerson('Second', true);
      const third = await addPerson('Third', true);
      const ordinary = await addPerson('Ordinary', false);
      const jwt = await tokenOf(owner);
      const later = await tokenOf(second);
      const cases: Array<[string, Reply, unknown[]]> = [
        ['a later main Admin', await remove(third.id, later, second.password), [403, 'FIRST_MAIN_ADMIN_REQUIRED']],
        ['a later one, of the first', await remove(owner.id, later, second.password), [403, 'FIRST_MAIN_ADMIN_REQUIRED']],
        ['themselves', await remove(owner.id, jwt), [409, 'FIRST_MAIN_ADMIN']],
        ['no main Admin', await remove(ordinary.id, jwt), [409, 'NOT_MAIN_ADMIN']],
        ['nobody', await remove(crypto.randomUUID(), jwt), [404, 'NOT_FOUND']],
      ];
      for (const [what, r, expected] of cases) expect(answer(r), what).toEqual(expected);
      for (const s of stores) s.resetAll();
      expect(answer(await remove('somebody', jwt))).toEqual([404, 'NOT_FOUND']);
      for (const body of [undefined, {}, { password: '' }, { password: OWNER.password, extra: 1 }]) {
        expect(answer(await post(`${LIST}/${second.id}/remove`, body, jwt)), JSON.stringify(body)).toEqual([400, 'VALIDATION_ERROR']);
      }
      for (const p of [owner, second, third]) expect(await isMainAdmin(p)).toBe(true);
      expect((await me(later)).status).toBe(200);
      expect(await audits('user_super_admin')).toEqual([]);
    });

    it('takes the first one\'s current password, five tries in 15 minutes', async () => {
      const second = await addPerson('Second', true);
      const jwt = await inCompany(owner);
      for (let i = 0; i < 5; i++) expect(answer(await remove(second.id, jwt, 'not-my-password'))).toEqual([400, 'INVALID_CURRENT_PASSWORD']);
      expect(answer(await remove(second.id, jwt))).toEqual([429, 'RATE_LIMIT']);
      expect(await isMainAdmin(second)).toBe(true);
      const failed = await audits('user_main_admin_removal_failed');
      expect(failed.map((r) => [r['tenant_id'], r['user_id'], data(r['after_data'])])).toEqual(Array(5).fill([companyId, owner.id, { reason: 'wrong_password' }]));
      expect(await user(owner.id)).toMatchObject({ login_failed_attempts: 0, login_locked_until: null });
      for (const s of stores) s.resetAll();
      expect((await remove(second.id, jwt)).status).toBe(200);
    });

    it('changes nothing when its audit row cannot be written', async () => {
      const second = await addPerson('Second', true);
      const theirs = await tokenOf(second);
      const jwt = await tokenOf(owner);
      await e.query(`CREATE FUNCTION refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit refused'; END $$`);
      await e.query(`CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_log FOR EACH ROW WHEN (NEW.entity_type = 'user_super_admin') EXECUTE FUNCTION refuse_audit()`);
      try {
        expect((await remove(second.id, jwt)).status).toBe(500);
      } finally {
        await e.query('DROP TRIGGER refuse_audit ON audit_log');
        await e.query('DROP FUNCTION refuse_audit()');
      }
      expect(await isMainAdmin(second)).toBe(true);
      expect((await me(theirs)).status).toBe(200);
    });
  });

  describe('the first main Admin', () => {
    it('stays first whatever another main Admin does', async () => {
      const second = await addPerson('Second', true);
      const theirs = await inCompany(second);
      const act = (what: string, body: unknown = {}) => post(`/api/v1/admin/users/${owner.id}/${what}`, body, theirs);
      expect(answer(await act('toggle-active'))).toEqual([409, 'FIRST_MAIN_ADMIN']);
      expect((await act('toggle-super-admin')).status).toBe(404);
      const jwt = await tokenOf(owner);
      expect((await get(LIST, jwt)).json).toMatchObject({ mainAdmins: [{ id: owner.id, isActive: true, isFirst: true }, { id: second.id }], canRemove: true });
      expect((await remove(second.id, jwt)).status).toBe(200);
    });

    it('keeps their role and their companies, whoever asks', async () => {
      const second = await addPerson('Second', true);
      const companyOwner = await addPerson('Ordinary', false, { role: 'owner' });
      const rights = () => e.query(
        'SELECT u.role, a.tenant_id, a.role AS company_role, a.is_active FROM users u JOIN user_tenant_access a ON a.user_id = u.id WHERE u.id = $1 ORDER BY 2', [owner.id]);
      const before = await rights();
      const theirs = await inCompany(second);
      const admin = (what: string, body: unknown) => post(`/api/v1/admin/users/${owner.id}/${what}`, body, theirs);
      const tries: Record<string, Reply> = {
        role: await admin('set-role', { role: 'readonly' }),
        workspace: await admin('toggle-tenant-access', { tenantId: homeId }),
        company: await admin('toggle-tenant-access', { tenantId: companyId }),
        'other role': await admin('grant-tenant-access', { tenantId: companyId, role: 'readonly' }),
        'another company': await admin('grant-tenant-access', { tenantId: otherId, role: 'readonly' }),
      };
      for (const [who, jwt] of [['main Admin', theirs], ['company owner', await inCompany(companyOwner)]] as const) {
        tries[`team role, ${who}`] = await e.call('host', `/api/v1/company/users/${owner.id}`, { method: 'PATCH', jwt, body: { role: 'readonly' } });
        tries[`team, ${who}`] = await post(`/api/v1/company/users/${owner.id}/deactivate`, {}, jwt);
      }
      for (const [what, r] of Object.entries(tries)) expect(answer(r), what).toEqual([409, 'FIRST_MAIN_ADMIN']);
      expect(await rights()).toEqual(before);

      // Anybody else's can be changed, and the first one's own by themselves.
      const jwt = await inCompany(owner);
      expect((await post(`/api/v1/admin/users/${second.id}/set-role`, { role: 'readonly' }, jwt)).status).toBe(200);
      expect((await post(`/api/v1/admin/users/${owner.id}/toggle-tenant-access`, { tenantId: companyId }, jwt)).json).toEqual({ isActive: false });
      await e.query('UPDATE user_tenant_access SET is_active = true WHERE user_id = $1', [owner.id]);
      const own = await post(`/api/v1/admin/users/${owner.id}/grant-tenant-access`, { tenantId: otherId, role: 'owner' }, await inCompany(owner));
      expect(own.json).toMatchObject({ granted: true, role: 'owner' });
      await e.query('DELETE FROM user_tenant_access WHERE user_id = $1 AND tenant_id = $2', [owner.id, otherId]);
    });

    it('and everybody else are given access to companies, not to the workspace', async () => {
      const ordinary = await addPerson('Ordinary', false);
      const jwt = await inCompany(owner);
      const grant = (tenantId: string) => post(`/api/v1/admin/users/${ordinary.id}/grant-tenant-access`, { tenantId, role: 'owner' }, jwt);
      expect(answer(await grant(homeId))).toEqual([409, 'WORKSPACE_TENANT']);
      expect(await e.query('SELECT role FROM user_tenant_access WHERE user_id = $1 AND tenant_id = $2', [ordinary.id, homeId])).toEqual([{ role: 'readonly' }]);
      expect((await grant(otherId)).json).toMatchObject({ granted: true, role: 'owner' });
    });

    it('is the one of this install, not somebody whose account came with an older company', async () => {
      const older = await addPerson('Older', true, { createdAt: `timestamptz '2020-01-01'` });
      const later = await addPerson('Later', true);
      const { json } = await get(LIST, await tokenOf(owner));
      expect(json.mainAdmins.map((a: Person) => a.id)).toEqual([owner.id, later.id, older.id]);
      expect(json.canRemove).toBe(true);
      expect(answer(await remove(owner.id, await tokenOf(older), older.password))).toEqual([403, 'FIRST_MAIN_ADMIN_REQUIRED']);
    });

    it('can switch another one off and on', async () => {
      const second = await addPerson('Second', true);
      const jwt = await inCompany(owner);
      for (const isActive of [false, true]) {
        expect((await post(`/api/v1/admin/users/${second.id}/toggle-active`, {}, jwt)).json).toEqual({ isActive });
      }
    });

    it('switched off before, is still first and can be switched on', async () => {
      const second = await addPerson('Second', true);
      await e.query('UPDATE users SET is_active = false WHERE id = $1', [owner.id]);
      const jwt = await inCompany(second);
      expect((await get(LIST, jwt)).json).toMatchObject({ mainAdmins: [{ id: owner.id, isActive: false, isFirst: true }, { id: second.id }], canRemove: false });
      expect((await post(`/api/v1/admin/users/${owner.id}/toggle-active`, {}, jwt)).json).toEqual({ isActive: true });
    });
  });

  describe('at the same time as', () => {
    it('another removal of the same person: one is made', async () => {
      const second = await addPerson('Second', true);
      const jwt = await tokenOf(owner);
      const replies = await inOrder([() => remove(second.id, jwt), () => remove(second.id, jwt)], second.id);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(answer(replies.find((r) => r.status === 409)!)).toEqual([409, 'NOT_MAIN_ADMIN']);
      expect(await audits('user_super_admin')).toHaveLength(1);
    });

    it('removals of others: all are made', async () => {
      const people = [];
      for (const name of ['Second', 'Third', 'Fourth']) people.push(await addPerson(name, true));
      const jwt = await tokenOf(owner);
      const replies = await inOrder(people.map((p) => () => remove(p.id, jwt)), owner.id);
      expect(replies.map((r) => r.status)).toEqual([200, 200, 200]);
      expect((await get(LIST, jwt)).json.mainAdmins).toHaveLength(1);
    });

    it('a removal the other way round: the first one\'s is made', async () => {
      const second = await addPerson('Second', true);
      const [jwt, theirs] = [await tokenOf(owner), await tokenOf(second)];
      const replies = await Promise.all([remove(second.id, jwt), remove(owner.id, theirs, second.password)]);
      expect(replies[0]!.status, JSON.stringify(replies[0]!.json)).toBe(200);
      // Before it a later main Admin's; after it nobody's.
      expect([401, 403]).toContain(replies[1]!.status);
      expect([await isMainAdmin(owner), await isMainAdmin(second)]).toEqual([true, false]);
    });

    it('a new password of the first one: it takes that one', async () => {
      const second = await addPerson('Second', true);
      const jwt = await tokenOf(owner);
      const change = () => post('/api/v1/auth/change-password', { currentPassword: OWNER.password, newPassword: 'changed-password-77' }, jwt);
      const [changed, removed] = await inOrder([change, () => remove(second.id, jwt)], owner.id);
      expect(changed!.status, JSON.stringify(changed!.json)).toBe(200);
      expect(answer(removed!)).toEqual([400, 'INVALID_CURRENT_PASSWORD']);
      expect(await isMainAdmin(second)).toBe(true);
    });

    it('ending somebody\'s access to a company, a switch of theirs is wholly before it and ended, or refused', async () => {
      const jwt = await inCompany(owner);
      for (const first of ['switch', 'end'] as const) {
        const person = await addPerson(`Member-${first}`, false);
        const theirs = await tokenOf(person);
        const requests = [() => open(companyId, theirs), () => post(`/api/v1/company/users/${person.id}/deactivate`, {}, jwt)];
        const replies = await inOrder(first === 'switch' ? requests : requests.reverse(), person.id);
        const [switched, ended] = first === 'switch' ? replies : replies.reverse();
        expect(ended!.status, JSON.stringify(ended!.json)).toBe(200);
        expect(switched!.status).toBe(first === 'switch' ? 200 : 401);
        expect(await sessionCount(person.id)).toBe(0);
      }
    });

    // Whichever comes first, no sign-in from before the removal is left after it.
    const UNDER_WAY: Record<string, (p: Person, jwt: string) => Request | Promise<Request>> = {
      'a sign-in': (p) => () => signIn(p),
      'opening a company': (_p, jwt) => () => open(otherId, jwt),
      'a password change': (p, jwt) => () => post('/api/v1/auth/change-password', { currentPassword: p.password, newPassword: 'changed-password-77' }, jwt),
      'a new API key': (_p, jwt) => () => post('/api/v1/api-keys', { name: 'Key' }, jwt),
      'a refresh': async (p) => {
        const { refreshToken } = await e.login('host', p);
        return () => post('/api/v1/auth/refresh', { refreshToken });
      },
      'a new AI connection': (_p, jwt) => () => connect(jwt),
      'confirming an AI connection': async (_p, jwt) => {
        const { json } = await connect(await inCompany(owner));
        await e.query('UPDATE api_keys SET is_active = false');
        return () => post(`/api/v1/mcp-connections/${json.connection.id}/confirm`, {}, jwt);
      },
    };
    it.each(Object.keys(UNDER_WAY))('%s of theirs that comes after it: refused', async (what) => {
      const second = await addPerson('Second', true);
      const request = await UNDER_WAY[what]!(second, await inCompany(second));
      const jwt = await tokenOf(owner);
      const [removed, r] = await inOrder([() => remove(second.id, jwt), request], second.id);
      expect(removed!.status, JSON.stringify(removed!.json)).toBe(200);
      expect(r!.status, JSON.stringify(r!.json)).toBe(401);
      expect(await sessionCount(second.id)).toBe(0);
      expect(await e.query('SELECT 1 FROM api_keys WHERE is_active')).toEqual([]);
      expect((await signIn(second)).json.user.isSuperAdmin).toBe(false);
    });
    it.each(Object.keys(UNDER_WAY))('%s of theirs that comes before it: ended', async (what) => {
      const second = await addPerson('Second', true);
      const request = await UNDER_WAY[what]!(second, await inCompany(second));
      const jwt = await tokenOf(owner);
      const [r, removed] = await inOrder([request, () => remove(second.id, jwt)], second.id);
      expect(removed!.status, JSON.stringify(removed!.json)).toBe(200);
      expect([200, 201, 401]).toContain(r!.status);
      expect(await isMainAdmin(second)).toBe(false);
      expect(await sessionCount(second.id)).toBe(0);
      expect(await e.query('SELECT 1 FROM api_keys WHERE is_active')).toEqual([]);
    });

    it.each(['between its two steps', 'during the second'])('a two-step sign-in of theirs, %s: it signs in an ordinary user', async (when) => {
      const second = await addPerson('Second', true);
      await e.query(`INSERT INTO tfa_config (is_enabled) VALUES (true)`);
      await e.query(`UPDATE users SET tfa_enabled = true, tfa_methods = 'email' WHERE id = $1`, [second.id]);
      await e.query(`INSERT INTO tfa_codes (user_id, code_hash, method, expires_at) VALUES ($1, $2, 'email', now() + interval '10 minutes')`,
        [second.id, await bcrypt.hash('123456', 4)]);
      const first = await signIn(second);
      expect(first.json).toMatchObject({ tfa_required: true });
      const secondStep = () => post('/api/v1/auth/tfa/verify', { method: 'email', code: '123456' }, first.json.tfa_token);
      const jwt = await tokenOf(owner);
      const removal = () => remove(second.id, jwt);
      const [removed, r] = when === 'during the second' ? await inOrder([removal, secondStep], second.id) : [await removal(), await secondStep()];
      expect(removed!.status, JSON.stringify(removed!.json)).toBe(200);
      expect([r!.status, r!.json.user?.isSuperAdmin], JSON.stringify(r!.json)).toEqual([200, false]);
      expect((await open(otherId, r!.json.tokens.accessToken)).status).toBe(403);
      expect(answer(await get(LIST, r!.json.tokens.accessToken))).toEqual([403, 'MAIN_ADMIN_REQUIRED']);
    });
  });
});

describe('with LAN mode on', () => {
  beforeAll(() => start('lan'), 300_000);
  afterAll(async () => { await e?.close(); });
  beforeEach(clean);

  it('both are on the host computer only', async () => {
    const second = await addPerson('Second', true);
    const there = await e.login({ device: DEVICE_A }, second);
    for (const [method, p] of [['GET', LIST], ['POST', `${LIST}/${second.id}/remove`]] as const) {
      const r = await e.call({ device: DEVICE_A }, p, { method, jwt: there.accessToken, body: method === 'POST' ? { password: second.password } : undefined });
      expect(answer(r as Reply)).toEqual([403, 'HOST_ONLY']);
    }
    expect((await remove(second.id, await tokenOf(owner))).status).toBe(200);
    expect(answer(await e.call({ device: DEVICE_A }, '/api/v1/auth/me', { jwt: there.accessToken }) as Reply)).toEqual(ENDED);
  });
});

describe('in server mode', () => {
  beforeAll(async () => { stores.length = 0; e = await startLanEngine({ mode: 'server' }); }, 300_000);
  afterAll(async () => { await e?.close(); });

  it('neither is there', async () => {
    expect((await get(LIST)).status).toBe(404);
    expect((await post(`${LIST}/${crypto.randomUUID()}/remove`, { password: 'x' })).status).toBe(404);
  });
});
