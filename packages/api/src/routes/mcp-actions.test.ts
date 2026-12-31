// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// U-300 (mcp-store-v1, ClientLedger A11) over HTTP in desktop mode: the
// MCP switches, propose (class x switch x review -> status), own rows only,
// claim / accept / reject compare-and-set (races included), the accept
// checks (payload SHA-256, switches, target permissions, hidden accounts),
// apply / fail, after-restore with Confirm again, and revoke with a change
// still applying. Every transition writes an audit row.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { desktopToken } from '../desktop/session.test-support.js';

const TOKEN = 'mcpstore_' + 'a'.repeat(40);
let dataDir = '';
let app: Express;
let server: http.Server;
let port = 0;
let workspaceId = '';
let ownerId = '';
let tenantId = '';
let companyId = '';
let ownerJwt = '';
let readonlyId = '';
let readonlyJwt = '';
let secondId = '';
let secondJwt = '';
const agents: Array<{ id: string; key: string }> = [];
const stamp = crypto.randomUUID().slice(0, 8);

type Db = typeof import('../db/index.js');
let dbm: Db;
type Res = { status: number; json: Record<string, any> };

async function call(method: string, p: string, body?: unknown, auth: { jwt?: string; key?: string } = { jwt: ownerJwt }): Promise<Res> {
  const headers: Record<string, string> = { 'x-cl-token': TOKEN, 'x-company-id': companyId };
  if (auth.key) headers['x-api-key'] = auth.key;
  else if (auth.jwt) headers['authorization'] = `Bearer ${auth.jwt}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = r.headers.get('content-type') ?? '';
  return { status: r.status, json: ct.includes('application/json') ? (await r.json()) as Record<string, any> : {} };
}
const code = (r: Res): string | undefined => r.json['error']?.code ?? r.json['code'];
const details = (r: Res): Record<string, any> => r.json['error']?.details ?? {};
const as = (a: { key: string }) => ({ key: a.key });

async function q<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const { sql } = await import('drizzle-orm');
  const chunks = text.split(/\$(\d+)/);
  let query = sql.raw(chunks[0]!);
  for (let i = 1; i < chunks.length; i += 2) query = sql`${query}${params[Number(chunks[i]) - 1]}${sql.raw(chunks[i + 1]!)}`;
  return (await dbm.db.execute(query)).rows as T[];
}

async function setSettings(s: Record<string, unknown>): Promise<Res> {
  const r = await call('PUT', '/api/v1/mcp-settings', s);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r;
}
const ALL_ON = { enabled: true, read: true, create: true, edit: true, sendPrint: true, review: { create: true, edit: true, sendPrint: true } };

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const contactStep = (name = `Vendor ${crypto.randomUUID().slice(0, 6)}`) =>
  ({ method: 'POST', path: '/api/v1/contacts', body: JSON.stringify({ contactType: 'vendor', displayName: name }) });

async function propose(agent: { key: string }, steps: unknown[], summary = 'Add a vendor'): Promise<Res> {
  return call('POST', '/api/v1/mcp-actions', { summary, steps }, as(agent));
}

async function mintAgent(name: string): Promise<{ id: string; key: string }> {
  const m = await call('POST', '/api/v1/mcp-connections', { name, role: 'accountant' });
  expect(m.status, JSON.stringify(m.json)).toBe(201);
  const a = { id: m.json['connection'].id as string, key: m.json['apiKey'] as string };
  agents.push(a);
  return a;
}

async function humanUser(role: string): Promise<{ id: string; jwt: string }> {
  const { env } = await import('../config/env.js');
  const [u] = await q<{ id: string }>(`INSERT INTO users (tenant_id, email, password_hash, display_name, role, user_type)
    VALUES ($1, $2, 'x', $3, $4, 'staff') RETURNING id`, [workspaceId, `u300-${role}-${crypto.randomUUID().slice(0, 6)}@example.test`, role, role]);
  await q('INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, $3)', [u!.id, tenantId, role]);
  return { id: u!.id, jwt: await desktopToken({ userId: u!.id, tenantId, role, isSuperAdmin: false }) };
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-mcp-store-'));
  vi.resetModules();
  const profile = await import('../desktop/profile.js');
  profile.loadDesktopProfile({ CL_MODE: 'desktop', CL_TOKEN: TOKEN, CL_BIND: '127.0.0.1:0', CL_DATA_DIR: dataDir });
  ({ app } = await import('../app.js'));
  dbm = await import('../db/index.js');
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  const { setDesktopBoundAddress } = await import('../middleware/desktop-gate.js');
  setDesktopBoundAddress('127.0.0.1', port);
  const ws = await import('../desktop/workspace.js');
  ws._resetWorkspaceCacheForTests();
  const created = await ws.createWorkspaceWithOwner({ email: `u300-owner-${stamp}@example.test`, displayName: 'Owner', password: 'owner password 1234' });
  workspaceId = created.workspaceTenantId;
  ownerId = created.userId;
  const { env } = await import('../config/env.js');
  const wsJwt = await desktopToken({ userId: ownerId, tenantId: workspaceId, role: 'owner', isSuperAdmin: true });
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/tenants`, {
    method: 'POST', headers: { 'x-cl-token': TOKEN, authorization: `Bearer ${wsJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `U300 Co ${stamp}`, businessType: 'default' }),
  });
  expect(r.status).toBe(201);
  tenantId = ((await r.json()) as { id: string }).id;
  companyId = (await q<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1 LIMIT 1', [tenantId]))[0]!.id;
  ownerJwt = await desktopToken({ userId: ownerId, tenantId, role: 'owner', isSuperAdmin: true });
  ({ id: readonlyId, jwt: readonlyJwt } = await humanUser('readonly'));
  ({ id: secondId, jwt: secondJwt } = await humanUser('owner'));
}, 300_000);

afterAll(async () => {
  server?.closeAllConnections();
  if (!dbm) return;
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  const { sql } = await import('drizzle-orm');
  const { buildPortabilityPlan, scopeSql } = await import('../services/tenant-portability/plan.js');
  const plan = await buildPortabilityPlan(dbm.db);
  if (tenantId) {
    await dbm.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      for (const t of [...plan.scoped].reverse()) {
        const where = scopeSql(plan, t, 'a').replace('$1', `'${tenantId}'::uuid`);
        await tx.execute(sql.raw(`DELETE FROM "${t}" a WHERE ${where}`));
      }
      await tx.execute(sql`DELETE FROM api_keys WHERE tenant_id = ${tenantId}`);
      await tx.execute(sql`DELETE FROM user_tenant_access WHERE tenant_id = ${tenantId}`);
      await tx.execute(sql`DELETE FROM tenants WHERE id = ${tenantId}`);
    }).catch(() => undefined);
  }
  for (const u of [...agents.map((a) => a.id), ownerId, readonlyId, secondId].filter(Boolean)) {
    await dbm.db.execute(sql`DELETE FROM api_keys WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM user_permissions WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM user_tenant_access WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE id = ${u})`);
    await dbm.db.execute(sql`DELETE FROM users WHERE id = ${u}`);
  }
  await dbm.db.execute(sql`DELETE FROM audit_log WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${workspaceId})`);
  await dbm.db.execute(sql`DELETE FROM users WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM tenants WHERE id = ${workspaceId}`);
  (await import('../desktop/workspace.js'))._resetWorkspaceCacheForTests();
  (await import('../desktop/profile.js'))._resetDesktopProfileForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('settings and the switches gate', () => {
  it('starts off with the Q-328 values; only a person changes it; generation rises', async () => {
    const info = await call('GET', '/api/v1/desktop/info');
    expect(info.json['capabilities']).toEqual(expect.arrayContaining(['mcp-store-v1']));
    const a = await mintAgent('Claude');
    const s0 = await call('GET', '/api/v1/mcp-settings');
    expect(s0.json['settings']).toMatchObject({ enabled: false, read: true, create: false, edit: false, deleteVoid: false, sendPrint: false,
      review: { create: true, edit: true, deleteVoid: true, sendPrint: true }, deleteVoidAvailable: true });
    const off = await call('GET', '/api/v1/accounts', undefined, as(a));
    expect([off.status, code(off), details(off)['reason']]).toEqual([403, 'MCP_OFF', 'switched_off']);
    expect(code(await call('GET', '/api/v1/mcp-settings', undefined, as(a)))).toBe('MCP_OFF_LIMITS');
    const on = await setSettings({ enabled: true });
    expect(BigInt(on.json['settings'].generation)).toBeGreaterThan(BigInt(s0.json['settings'].generation));
    expect(on.json['settings']).toMatchObject({ enabled: true, read: true, create: false });
    expect((await call('GET', '/api/v1/accounts', undefined, as(a))).status).toBe(200);
    // A write class switched off: 403 with the class.
    const w = await call('POST', '/api/v1/contacts', { contactType: 'vendor', displayName: 'x' }, as(a));
    expect([w.status, code(w), details(w)['reason'], details(w)['class']]).toEqual([403, 'MCP_OFF', 'switched_off', 'create']);
    // Agents never reach settings; with txn-reinstate-v1 (U-301) Delete/Void can be turned on.
    expect(code(await call('PUT', '/api/v1/mcp-settings', { create: true }, as(a)))).toBe('MCP_OFF_LIMITS');
    const dv = await call('PUT', '/api/v1/mcp-settings', { deleteVoid: true });
    expect([dv.status, dv.json['settings']?.deleteVoid]).toEqual([200, true]);
    await setSettings({ deleteVoid: false });
    expect((await call('PUT', '/api/v1/mcp-settings', { create: true }, { jwt: readonlyJwt })).status).toBe(403);
  });
});

describe('propose: class x switch x review -> status', () => {
  const cases: Array<{ cls: string; step: () => unknown; switchKey: string }> = [
    { cls: 'create', switchKey: 'create', step: () => contactStep() },
    { cls: 'edit', switchKey: 'edit', step: () => ({ method: 'PUT', path: `/api/v1/contacts/${crypto.randomUUID()}`, body: '{"displayName":"New name","expectedUpdatedAt":"2026-01-01T00:00:00.000Z"}' }) },
    { cls: 'sendPrint', switchKey: 'sendPrint', step: () => ({ method: 'POST', path: `/api/v1/invoices/${crypto.randomUUID()}/email-later`, body: '{}' }) },
  ];
  it.each(cases.flatMap((c) => [
    [c.cls, false, false, 'refused'], [c.cls, false, true, 'refused'], [c.cls, true, true, 'waiting'], [c.cls, true, false, 'accepted'],
  ] as const))('%s: switch %s, review %s -> %s', async (cls, on, review, expected) => {
    const c = cases.find((x) => x.cls === cls)!;
    const a = agents[0]!;
    await setSettings({ ...ALL_ON, [c.switchKey]: on, review: { ...ALL_ON.review, [c.switchKey]: review } });
    const r = await propose(a, [c.step()]);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json['action']).toMatchObject({ status: expected, classes: [cls], refusedReason: expected === 'refused' ? 'switched_off' : null });
    expect(r.json['action'].payloadSha256).toBe(sha(r.json['action'].payload));
  });

  it('Delete/Void follows its switch once txn-reinstate-v1 is present (U-301)', async () => {
    await setSettings({ ...ALL_ON, deleteVoid: false });
    const step = { method: 'POST', path: `/api/v1/bills/${crypto.randomUUID()}/void`, body: '{}' };
    expect((await propose(agents[0]!, [step])).json['action']).toMatchObject({ status: 'refused', refusedReason: 'switched_off', classes: ['deleteVoid'] });
    await setSettings({ ...ALL_ON, deleteVoid: true, review: { ...ALL_ON.review, deleteVoid: true } });
    expect((await propose(agents[0]!, [step])).json['action']).toMatchObject({ status: 'waiting', classes: ['deleteVoid'] });
    await setSettings({ deleteVoid: false });
  });

  it('mixed classes need every switch; any review on means waiting', async () => {
    await setSettings({ ...ALL_ON, review: { create: false, edit: true, sendPrint: false } });
    const steps = [contactStep(), { method: 'PUT', path: `/api/v1/contacts/{step:0}`, body: '{"displayName":"B","expectedUpdatedAt":null}' }];
    expect((await propose(agents[0]!, steps)).json['action'].status).toBe('waiting');
    await setSettings({ edit: false });
    expect((await propose(agents[0]!, steps)).json['action']).toMatchObject({ status: 'refused', refusedReason: 'switched_off' });
  });

  it('refuses bad steps: reads, unlisted routes, forward step references, non-JSON bodies, and people', async () => {
    await setSettings(ALL_ON);
    for (const [step, reason] of [
      [{ method: 'POST', path: '/api/v1/invoices/preview', body: '{}' }, 'read'],
      [{ method: 'POST', path: '/api/v1/batch/save', body: '{}' }, 'route'],
      [{ method: 'PUT', path: '/api/v1/contacts/{step:0}', body: '{}' }, 'step_ref'],
      [{ method: 'POST', path: '/api/v1/contacts', body: 'not json' }, 'body_not_json'],
      [{ method: 'POST', path: '/api/v1/mcp-actions/' + crypto.randomUUID() + '/apply' }, 'read'],
    ] as const) {
      const r = await propose(agents[0]!, [step]);
      expect([r.status, code(r), details(r)['reason']], JSON.stringify(step)).toEqual([400, 'MCP_BAD_STEP', reason]);
    }
    const human = await call('POST', '/api/v1/mcp-actions', { summary: 'x', steps: [contactStep()] });
    expect(code(human)).toBe('MCP_AGENT_ONLY');
    const big = await propose(agents[0]!, [{ method: 'POST', path: '/api/v1/contacts', body: JSON.stringify({ contactType: 'vendor', displayName: 'x', notes: 'n'.repeat(300_000) }) }]);
    expect([big.status, code(big)]).toEqual([413, 'MCP_PAYLOAD_TOO_LARGE']);
  });

  it('refuses a body that repeats a key at any level or is not an object (security review 2 SF2)', async () => {
    await setSettings(ALL_ON);
    const je = (lines: string) => `{"txnType":"journal_entry","txnDate":"2026-01-02","memo":"m","lines":[${lines}]}`;
    for (const [body, reason] of [
      ['{"contactType":"vendor","displayName":"A","displayName":"B"}', 'body_dup_key'],
      [je('{"accountId":"x","debit":"1.00","debit":"100.00"},{"accountId":"y","credit":"1.00"}'), 'body_dup_key'],
      ['{"contactType":"vendor","display\\"Name":"A","display\\u0022Name":"B"}', 'body_dup_key'],
      ['{"contactType":"vendor","displayName":"A","display\\u004eame":"B"}', 'body_dup_key'],
      ['["contactType"]', 'body_not_object'],
      ['"vendor"', 'body_not_object'],
      ['{"a":1}x', 'body_not_json'],
    ] as const) {
      const r = await propose(agents[0]!, [{ method: 'POST', path: '/api/v1/contacts', body }]);
      expect([r.status, code(r), details(r)['reason']], body).toEqual([400, 'MCP_BAD_STEP', reason]);
    }
    // The same key in sibling objects (two lines) is fine.
    const ok = await propose(agents[0]!, [{ method: 'POST', path: '/api/v1/transactions',
      body: je('{"accountId":"x","debit":"1.00"},{"accountId":"y","credit":"1.00"}') }]);
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
  });

  it('an agent sees only its own rows; a person sees the company', async () => {
    await setSettings(ALL_ON);
    const other = await mintAgent('Other');
    const mine = (await propose(agents[0]!, [contactStep()])).json['action'].id as string;
    const theirs = (await propose(other, [contactStep()])).json['action'].id as string;
    expect((await call('GET', `/api/v1/mcp-actions/${theirs}`, undefined, as(agents[0]!))).status).toBe(404);
    expect((await call('GET', `/api/v1/mcp-actions/${mine}`, undefined, as(agents[0]!))).json['action'].payload).toBeTypeOf('string');
    const list = await call('GET', '/api/v1/mcp-actions?tab=waiting', undefined, as(agents[0]!));
    expect(list.json['actions'].every((x: { connectionId: string }) => x.connectionId === agents[0]!.id)).toBe(true);
    const all = await call('GET', '/api/v1/mcp-actions?tab=waiting');
    expect(all.json['actions'].map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([mine, theirs]));
    expect(all.json['actions'][0].payload).toBeUndefined();
    // Agents can't claim, accept, reject or restore.
    for (const p of [`/${mine}/claim`, `/${mine}/accept`, `/${mine}/reject`, '/after-restore']) {
      expect(code(await call('POST', `/api/v1/mcp-actions${p}`, {}, as(agents[0]!))), p).toBe('MCP_OFF_LIMITS');
    }
  });
});

describe('claim, accept and reject (compare-and-set)', () => {
  async function waiting(): Promise<{ id: string; sha: string }> {
    await setSettings(ALL_ON);
    const a = (await propose(agents[0]!, [contactStep()])).json['action'];
    expect(a.status).toBe('waiting');
    return { id: a.id, sha: a.payloadSha256 };
  }

  it('a claim blocks the others; release and 30 minutes idle free it', async () => {
    const w = await waiting();
    expect((await call('POST', `/api/v1/mcp-actions/${w.id}/claim`)).json['action'].status).toBe('claimed');
    expect((await call('POST', `/api/v1/mcp-actions/${w.id}/claim`)).status).toBe(200);
    const other = await call('POST', `/api/v1/mcp-actions/${w.id}/claim`, undefined, { jwt: secondJwt });
    expect([other.status, code(other), details(other)['claimedBy']]).toEqual([409, 'MCP_CLAIMED', ownerId]);
    expect(code(await call('POST', `/api/v1/mcp-actions/${w.id}/accept`, { payloadSha256: w.sha }, { jwt: secondJwt }))).toBe('MCP_CLAIMED');
    expect(code(await call('POST', `/api/v1/mcp-actions/${w.id}/reject`, {}))).toBe('MCP_CLAIMED');
    expect(code(await call('POST', `/api/v1/mcp-actions/${w.id}/release`, undefined, { jwt: secondJwt }))).toBe('MCP_CLAIMED');
    expect((await call('POST', `/api/v1/mcp-actions/${w.id}/release`)).json['action'].status).toBe('waiting');
    await call('POST', `/api/v1/mcp-actions/${w.id}/claim`);
    await q(`UPDATE mcp_actions SET claim_touched_at = now() - interval '31 minutes' WHERE id = $1`, [w.id]);
    const acc = await call('POST', `/api/v1/mcp-actions/${w.id}/accept`, { payloadSha256: w.sha }, { jwt: secondJwt });
    expect(acc.json['action']).toMatchObject({ status: 'accepted', acceptedBy: secondId });
    const trail = await q<{ after_data: string }>(`SELECT after_data FROM audit_log WHERE entity_type = 'mcp_action' AND entity_id = $1 ORDER BY created_at, id`, [w.id]);
    expect(trail.map((t) => JSON.parse(t.after_data).status)).toEqual(['waiting', 'claimed', 'waiting', 'claimed', 'waiting', 'accepted']);
  });

  it('races: of two claims one wins; of two accepts one wins; accept against reject one wins', async () => {
    for (let i = 0; i < 5; i++) {
      const w = await waiting();
      const claims = await Promise.all([
        call('POST', `/api/v1/mcp-actions/${w.id}/claim`), call('POST', `/api/v1/mcp-actions/${w.id}/claim`, undefined, { jwt: secondJwt }),
      ]);
      expect(claims.map((c) => c.status).sort()).toEqual([200, 409]);
      const winner = claims[0]!.status === 200 ? ownerJwt : secondJwt;
      await call('POST', `/api/v1/mcp-actions/${w.id}/release`, undefined, { jwt: winner });
      const accepts = await Promise.all([
        call('POST', `/api/v1/mcp-actions/${w.id}/accept`, { payloadSha256: w.sha }),
        call('POST', `/api/v1/mcp-actions/${w.id}/accept`, { payloadSha256: w.sha }, { jwt: secondJwt }),
      ]);
      expect(accepts.map((c) => c.status).sort()).toEqual([200, 409]);
      expect(accepts.map(code).filter(Boolean)).toEqual(['MCP_ACTION_STATE']);
      const w2 = await waiting();
      const mixed = await Promise.all([
        call('POST', `/api/v1/mcp-actions/${w2.id}/accept`, { payloadSha256: w2.sha }),
        call('POST', `/api/v1/mcp-actions/${w2.id}/reject`, { reason: 'No' }, { jwt: secondJwt }),
      ]);
      // Reject may also take an accepted row: accept-then-reject both succeed, reject-then-accept is one 409.
      expect(mixed.filter((c) => c.status === 200).length).toBeGreaterThanOrEqual(1);
      expect(mixed.every((c) => c.status === 200 || code(c) === 'MCP_ACTION_STATE')).toBe(true);
      const [row] = await q<{ status: string }>('SELECT status FROM mcp_actions WHERE id = $1', [w2.id]);
      expect(['accepted', 'rejected']).toContain(row!.status);
    }
  });

  it('accept needs the shown payload, live switches, the target permissions and every account visible', async () => {
    const w = await waiting();
    const wrong = await call('POST', `/api/v1/mcp-actions/${w.id}/accept`, { payloadSha256: sha('something else') });
    expect([wrong.status, code(wrong)]).toEqual([409, 'MCP_PAYLOAD_CHANGED']);
    await setSettings({ create: false });
    const sw = await call('POST', `/api/v1/mcp-actions/${w.id}/accept`, { payloadSha256: w.sha });
    expect([sw.status, code(sw), details(sw)['class']]).toEqual([409, 'MCP_SETTINGS_CHANGED', 'create']);
    await setSettings({ create: true });
    const ro = await call('POST', `/api/v1/mcp-actions/${w.id}/accept`, { payloadSha256: w.sha }, { jwt: readonlyJwt });
    expect([ro.status, code(ro)]).toEqual([403, 'MCP_ACCEPT_PERMISSION']);
    expect((await q<{ status: string }>('SELECT status FROM mcp_actions WHERE id = $1', [w.id]))[0]!.status).toBe('waiting');

    // A step naming a sensitive account: hidden from the readonly person (no sensitive_accounts right).
    const [acct] = await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = 'expense' LIMIT 1`, [tenantId]);
    await q('UPDATE accounts SET is_sensitive = true WHERE id = $1', [acct!.id]);
    try {
      const h = (await propose(agents[0]!, [{ method: 'POST', path: '/api/v1/items',
        body: JSON.stringify({ name: `Item ${stamp}`, expenseAccountId: acct!.id }) }])).json['action'];
      const hidden = await call('POST', `/api/v1/mcp-actions/${h.id}/accept`, { payloadSha256: h.payloadSha256 }, { jwt: readonlyJwt });
      expect([hidden.status, code(hidden)]).toEqual([403, 'SENSITIVE_ACCOUNT']);
      const list = await call('GET', '/api/v1/mcp-actions?tab=waiting', undefined, { jwt: readonlyJwt });
      const row = list.json['actions'].find((x: { id: string }) => x.id === h.id);
      expect(row).toMatchObject({ hidden: true, summary: null, steps: null });
      expect((await call('GET', `/api/v1/mcp-actions/${h.id}`, undefined, { jwt: readonlyJwt })).json['action'].payload).toBeNull();
      expect((await call('GET', `/api/v1/mcp-actions/${h.id}`)).json['action'].hidden).toBe(false);
    } finally {
      await q('UPDATE accounts SET is_sensitive = false WHERE id = $1', [acct!.id]);
    }
  });
});

describe('apply, fail, restore, revoke', () => {
  it('apply re-checks the switches; a failure with nothing done goes back to Waiting', async () => {
    await setSettings({ ...ALL_ON, review: { create: false, edit: false, sendPrint: false } });
    const a = (await propose(agents[0]!, [contactStep()])).json['action'];
    expect(a.status).toBe('accepted');
    await setSettings({ create: false });
    expect(code(await call('POST', `/api/v1/mcp-actions/${a.id}/apply`, undefined, as(agents[0]!)))).toBe('MCP_SETTINGS_CHANGED');
    await setSettings({ create: true });
    expect((await call('POST', `/api/v1/mcp-actions/${a.id}/apply`, undefined, as(agents[0]!))).json['action'].status).toBe('applying');
    expect(code(await call('POST', `/api/v1/mcp-actions/${a.id}/apply`, undefined, as(agents[0]!)))).toBe('MCP_ACTION_STATE');
    expect(code(await call('POST', `/api/v1/mcp-actions/${a.id}/apply`))).toBe('MCP_AGENT_ONLY');
    const f = await call('POST', `/api/v1/mcp-actions/${a.id}/fail`, { reason: 'The engine said no' }, as(agents[0]!));
    expect(f.json['action']).toMatchObject({ status: 'waiting', reason: 'The engine said no', acceptedBy: null });
  });

  it('PR-A3 (S2): an auto-accepted row goes back to Waiting when review was turned on since; a person\'s accept still applies', async () => {
    await setSettings({ ...ALL_ON, review: { create: false, edit: false, sendPrint: false } });
    const ag = agents[0]!;
    const auto = (await propose(ag, [contactStep()])).json['action'];
    const other = (await propose(ag, [{ method: 'PUT', path: `/api/v1/contacts/${crypto.randomUUID()}`, body: '{"displayName":"N","expectedUpdatedAt":null}' }])).json['action'];
    expect([auto.status, auto.acceptedBy, other.status]).toEqual(['accepted', null, 'accepted']);
    await setSettings({ review: { create: true } });
    const r = await call('POST', `/api/v1/mcp-actions/${auto.id}/apply`, undefined, as(ag));
    expect([r.status, code(r), details(r)['status']]).toEqual([409, 'MCP_ACTION_STATE', 'waiting']);
    const row = (await call('GET', `/api/v1/mcp-actions/${auto.id}`)).json['action'];
    expect(row).toMatchObject({ status: 'waiting', acceptedBy: null, acceptedAt: null });
    expect(row.reason).toMatch(/Require review/);
    const trail = await q<{ after_data: string }>(`SELECT after_data FROM audit_log WHERE entity_type = 'mcp_action' AND entity_id = $1 ORDER BY created_at, id`, [auto.id]);
    expect(trail.map((t) => JSON.parse(t.after_data)).at(-1)).toMatchObject({ status: 'waiting', reason: 'review_on' });
    // An edit row: Edit review is still off, so it applies.
    expect((await call('POST', `/api/v1/mcp-actions/${other.id}/apply`, undefined, as(ag))).json['action'].status).toBe('applying');
    await call('POST', `/api/v1/mcp-actions/${other.id}/fail`, { reason: 'test' }, as(ag));
    // A person accepts it now: apply goes ahead though review is on.
    const acc = await call('POST', `/api/v1/mcp-actions/${auto.id}/accept`, { payloadSha256: auto.payloadSha256 });
    expect(acc.json['action']).toMatchObject({ status: 'accepted', acceptedBy: ownerId });
    expect((await call('POST', `/api/v1/mcp-actions/${auto.id}/apply`, undefined, as(ag))).json['action'].status).toBe('applying');
    await call('POST', `/api/v1/mcp-actions/${auto.id}/fail`, { reason: 'test' }, as(ag));
  });

  it('PR-A3 (mcp-pra3-v1): GET /mcp-actions?status= lists exact statuses with their total (the rows a transfer export leaves)', async () => {
    expect((await call('GET', '/api/v1/desktop/info')).json['capabilities']).toEqual(expect.arrayContaining(['mcp-pra3-v1']));
    const want = ['failed', 'interrupted', 'undo_partial', 'undoing', 'applying', 'accepted'];
    const expected = (await q<{ n: number }>(`SELECT count(*)::int AS n FROM mcp_actions WHERE tenant_id = $1 AND company_id = $2 AND status = ANY($3::text[])`,
      [tenantId, companyId, `{${want.join(',')}}`]))[0]!.n;
    const r = await call('GET', `/api/v1/mcp-actions?status=${want.join(',')}`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['total']).toBe(expected);
    expect(r.json['actions'].every((x: { status: string }) => want.includes(x.status))).toBe(true);
    const one = await call('GET', '/api/v1/mcp-actions?status=waiting');
    expect(one.json['actions'].every((x: { status: string }) => x.status === 'waiting')).toBe(true);
    expect((await call('GET', '/api/v1/mcp-actions?status=bogus')).status).toBe(400);
    expect((await call('GET', '/api/v1/mcp-actions?status=failed&tab=done')).status).toBe(400);
  });

  it('after a restore: in-flight rows are interrupted, connections confirm again with a new key', async () => {
    await setSettings({ ...ALL_ON, review: { create: false, edit: false, sendPrint: false } });
    const ag = agents[0]!;
    const accepted = (await propose(ag, [contactStep()])).json['action'];
    const applying = (await propose(ag, [contactStep()])).json['action'];
    await call('POST', `/api/v1/mcp-actions/${applying.id}/apply`, undefined, as(ag));
    const g0 = (await call('GET', '/api/v1/mcp-settings')).json['settings'].generation;
    const r = await call('POST', '/api/v1/mcp-actions/after-restore');
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['interrupted']).toBeGreaterThanOrEqual(2);
    expect(BigInt(r.json['generation'])).toBeGreaterThan(BigInt(g0));
    for (const id of [accepted.id, applying.id]) {
      expect((await call('GET', `/api/v1/mcp-actions/${id}`)).json['action'].status).toBe('interrupted');
    }
    const blocked = await call('GET', '/api/v1/accounts', undefined, as(ag));
    expect([code(blocked), details(blocked)['reason']]).toEqual(['MCP_OFF', 'unconfirmed']);
    expect((await call('GET', '/api/v1/mcp-connections')).json['connections'].find((c: { id: string }) => c.id === ag.id).needsConfirm).toBe(true);
    const conf = await call('POST', `/api/v1/mcp-connections/${ag.id}/confirm`);
    expect(conf.status, JSON.stringify(conf.json)).toBe(200);
    expect(conf.json['connection'].needsConfirm).toBe(false);
    const old = await call('GET', '/api/v1/accounts', undefined, as(ag));
    expect([code(old), details(old)['reason']]).toEqual(['MCP_OFF', 'revoked']);
    ag.key = conf.json['apiKey'];
    expect((await call('GET', '/api/v1/accounts', undefined, as(ag))).status).toBe(200);
    // A person re-accepts an interrupted row; never automatic.
    const re = await call('POST', `/api/v1/mcp-actions/${accepted.id}/accept`, { payloadSha256: accepted.payloadSha256 });
    expect(re.json['action'].status).toBe('accepted');
  });

  it('revoke: waiting rows are rejected; an applying row keeps the key until it ends', async () => {
    await setSettings({ ...ALL_ON, review: { create: true, edit: false, sendPrint: false } });
    const ag = await mintAgent('Revoked');
    const w = (await propose(ag, [contactStep()])).json['action'];
    await setSettings({ review: { create: false } });
    const ap = (await propose(ag, [contactStep()])).json['action'];
    await call('POST', `/api/v1/mcp-actions/${ap.id}/apply`, undefined, as(ag));
    const rv = await call('DELETE', `/api/v1/mcp-connections/${ag.id}`);
    expect(rv.json).toEqual({ revoked: true, pendingApplying: 1 });
    expect((await call('GET', `/api/v1/mcp-actions/${w.id}`)).json['action'].status).toBe('rejected');
    expect(code(await propose(ag, [contactStep()]))).toBe('MCP_OFF');
    expect((await call('GET', `/api/v1/mcp-actions/${ap.id}`, undefined, as(ag))).status).toBe(200);
    expect((await call('POST', `/api/v1/mcp-actions/${ap.id}/fail`, { reason: 'stopped' }, as(ag))).json['action'].status).toBe('rejected');
    const after = await call('GET', '/api/v1/mcp-actions', undefined, as(ag));
    expect([code(after), details(after)['reason']]).toEqual(['MCP_OFF', 'revoked']);
  });
});

describe('A11 last gaps: a contact email change always waits for a person', () => {
  it('with Create and Edit review off: an email on create or a changed email on edit waits; other changes are accepted', async () => {
    const a = await mintAgent('Email agent');
    await setSettings({ ...ALL_ON, review: { create: false, edit: false, sendPrint: false } });
    const made = await call('POST', '/api/v1/contacts', { contactType: 'customer', displayName: `Cust ${crypto.randomUUID().slice(0, 6)}`, email: 'ap@cust.example' });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const cid = String(made.json['contact']?.id ?? made.json['id']);
    const status = async (steps: unknown[]) => {
      const r = await propose(a, steps, 'Contact change');
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return r.json['action'].status as string;
    };
    const put = (body: Record<string, unknown>) => ({ method: 'PUT', path: `/api/v1/contacts/${cid}`, body: JSON.stringify(body) });
    expect(await status([contactStep()])).toBe('accepted');
    expect(await status([{ method: 'POST', path: '/api/v1/contacts', body: JSON.stringify({ contactType: 'customer', displayName: 'With mail', email: 'x@evil.example' }) }])).toBe('waiting');
    expect(await status([{ method: 'POST', path: '/api/v1/contacts', body: JSON.stringify({ contactType: 'customer', displayName: 'Blank mail', email: '' }) }])).toBe('accepted');
    expect(await status([put({ phone: '555-0100' })])).toBe('accepted');
    expect(await status([put({ email: 'AP@cust.example ' })])).toBe('accepted');
    expect(await status([put({ email: 'x@evil.example' })])).toBe('waiting');
    expect(await status([put({ email: null })])).toBe('waiting');
    // PR-A3: the rule names itself.
    expect((await propose(a, [put({ email: 'z@evil.example' })], 'Contact change')).json['action'].reviewForced).toBe('contact_email');
    expect((await propose(a, [put({ phone: '555-0101' })], 'Contact change')).json['action'].reviewForced).toBeNull();
    // an edit of a contact made earlier in the same change
    expect(await status([contactStep(), { method: 'PUT', path: '/api/v1/contacts/{step:0}', body: JSON.stringify({ email: 'y@evil.example' }) }])).toBe('waiting');
    // reject what waits so later tests start clean
    await q(`UPDATE mcp_actions SET status = 'rejected' WHERE connection_id = $1 AND status = 'waiting'`, [a.id]);
  });
});

describe('A11 last gaps: document reads an agent may make carry no OCR text, tax ID or bank number', () => {
  it('every document read route in MCP_AGENT_RULES, with an agent key', async () => {
    const a = await mintAgent('Doc reader');
    await setSettings({ ...ALL_ON });
    const { MCP_AGENT_RULES } = await import('../desktop/route-classes.js');
    const DOC_READS = ['GET /api/v1/document-drafts', 'GET /api/v1/document-drafts/{id}', 'GET /api/v1/document-drafts/{id}/duplicates',
      'GET /api/v1/bill-captures', 'GET /api/v1/bill-captures/{id}', 'GET /api/v1/attachments', 'GET /api/v1/attachments/{id}',
      'GET /api/v1/attachments/library', 'GET /api/v1/attachments/unlinked'];
    const listed = MCP_AGENT_RULES.map((r) => r[0]).filter((p) => /^GET \/api\/v1\/(document-drafts|bill-captures|attachments)/.test(p));
    expect([...listed].sort()).toEqual([...DOC_READS].sort());

    await q(`INSERT INTO tenant_feature_flags (tenant_id, flag_key, enabled) VALUES ($1, 'AP_BILL_CAPTURE_V1', TRUE)
      ON CONFLICT (tenant_id, flag_key) DO UPDATE SET enabled = TRUE`, [tenantId]);
    const SECRET = 'SECRETOCR page text';
    const TAX = '98-7654321';
    const BANK = '000123456789';
    const sha64 = () => crypto.randomBytes(32).toString('hex');
    const [att] = await q<{ id: string }>(`INSERT INTO attachments (tenant_id, company_id, file_name, file_path, attachable_type, attachable_id)
      VALUES ($1, $2, 'bill.pdf', '/x/bill.pdf', 'draft', $3) RETURNING id`, [tenantId, companyId, crypto.randomUUID()]);
    const fields = { vendor: { value: 'Canary Plumbing' }, total: { value: '1480.00' }, date: { value: '2026-11-03' },
      rawText: SECRET, fullText: SECRET, pageText: [SECRET], taxId: TAX, vendorBank: { iban: BANK, routingNumber: '021000021' },
      iban: { value: BANK, confidence: 90 }, bankAccount: { value: BANK }, ein: { value: TAX } };
    const lines = [{ description: 'Pipe fitting', amount: '1480.00', ocrText: SECRET }];
    const [draft] = await q<{ id: string }>(`INSERT INTO document_drafts (tenant_id, company_id, attachment_id, content_sha256, kind, status, fields, lines, doc_total, doc_date)
      VALUES ($1, $2, $3, $4, 'bill', 'ready', $5::jsonb, $6::jsonb, '1480.0000', '2026-11-03') RETURNING id`,
      [tenantId, companyId, att!.id, sha64(), JSON.stringify(fields), JSON.stringify(lines)]);
    const [cap] = await q<{ id: string }>(`INSERT INTO bill_captures (tenant_id, company_id, attachment_id, source, uploaded_by_user_id, status, content_sha256, file_name, extraction)
      VALUES ($1, $2, $3, 'staff', $6, 'ready', $4, 'bill.pdf', $5::jsonb) RETURNING id`,
      [tenantId, companyId, att!.id, sha64(), JSON.stringify({ vendorName: 'Canary Plumbing', total: '1480.00', rawText: SECRET, taxId: TAX, bankAccountNumber: BANK }), ownerId]);

    const ids: Record<string, string> = { 'document-drafts': draft!.id, 'bill-captures': cap!.id, attachments: att!.id };
    for (const route of DOC_READS) {
      const p = route.slice(4).replace('{id}', ids[route.split('/')[3]!]!);
      const r = await call('GET', p, undefined, as(a));
      const text = JSON.stringify(r.json);
      expect(r.status, `${route}: ${text.slice(0, 300)}`).toBe(200);
      expect(text, route).not.toContain('SECRETOCR');
      expect(text, route).not.toContain('7654321');
      expect(text, route).not.toContain('123456789');
      expect(text, route).not.toContain('021000021');
    }
    // The structured reading the assistant needs stays.
    const one = await call('GET', `/api/v1/document-drafts/${draft!.id}`, undefined, as(a));
    expect(one.json['draft'].fields).toMatchObject({ vendor: { value: 'Canary Plumbing' }, total: { value: '1480.00' }, date: { value: '2026-11-03' },
      rawText: null, fullText: null, pageText: null, taxIdLast4: '4321', vendorBank: { ibanLast4: '6789', routingNumberLast4: '0021' },
      ibanLast4: { value: '6789', confidence: 90 }, bankAccountLast4: { value: '6789' }, einLast4: { value: '4321' } });
    expect(one.json['draft'].lines).toEqual([{ description: 'Pipe fitting', amount: '1480.00', ocrText: null }]);
    const capView = await call('GET', `/api/v1/bill-captures/${cap!.id}`, undefined, as(a));
    expect(JSON.stringify(capView.json)).toContain('Canary Plumbing');
    // A person still sees the reading as stored.
    const human = await call('GET', `/api/v1/document-drafts/${draft!.id}`);
    expect(human.json['draft'].fields.fullText).toBe(SECRET);
  });
});

describe('the accept check finds a permission guard on every route an agent may call (security scope 2)', () => {
  it('walks MCP_AGENT_RULES: every route a proposal step can name has a permission guard routeGuards can see', async () => {
    const { MCP_AGENT_RULES } = await import('../desktop/route-classes.js');
    const { routeGuards } = await import('../services/mcp-store.service.js');
    // Steps are never read-class (propose refuses them: MCP_BAD_STEP read), so only the other rules are checked.
    // Since mcp-accept-guard-v2 the routes whose rule reads the body (bank rules, document drafts) carry it as an
    // accept check, so none is left that no person can accept, reject, claim or stop.
    const missing: string[] = [];
    for (const [pattern, cls] of MCP_AGENT_RULES) {
      if (cls === 'read') continue;
      const [method, template] = pattern.split(' ') as [string, string];
      const p = template.replace(/\{[^}]+\}/g, '00000000-0000-4000-8000-000000000000');
      const guards = await routeGuards(method, p);
      if (guards === null || guards.length === 0) missing.push(pattern);
    }
    // A wrapper that hid requireResource's tag (banking.routes.ts before security scope 2) made every /banking step
    // un-acceptable, un-rejectable and un-stoppable by any person.
    expect(missing).toEqual([]);
  });

  it('a person accepts and rejects a waiting reconciliation start; one without the banking right is refused', async () => {
    await setSettings(ALL_ON);
    const [bank] = await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND detail_type = 'bank' AND is_active LIMIT 1`, [tenantId]);
    expect(bank).toBeTruthy();
    const startStep = () => ({ method: 'POST', path: '/api/v1/banking/reconciliations',
      body: JSON.stringify({ accountId: bank!.id, statementDate: '2026-10-31', statementEndingBalance: '0.00' }) });
    const w1 = (await propose(agents[0]!, [startStep()], 'Reconcile')).json['action'];
    expect(w1.status).toBe('waiting');
    const rej = await call('POST', `/api/v1/mcp-actions/${w1.id}/reject`, { reason: 'Not now' });
    expect([rej.status, rej.json['action']?.status], JSON.stringify(rej.json)).toEqual([200, 'rejected']);

    const w2 = (await propose(agents[0]!, [startStep()], 'Reconcile')).json['action'];
    const ro = await call('POST', `/api/v1/mcp-actions/${w2.id}/accept`, { payloadSha256: w2.payloadSha256 }, { jwt: readonlyJwt });
    expect([ro.status, code(ro)]).toEqual([403, 'MCP_ACCEPT_PERMISSION']);
    const roReject = await call('POST', `/api/v1/mcp-actions/${w2.id}/reject`, {}, { jwt: readonlyJwt });
    expect([roReject.status, code(roReject)]).toEqual([403, 'MCP_ACCEPT_PERMISSION']);
    expect((await q<{ status: string }>('SELECT status FROM mcp_actions WHERE id = $1', [w2.id]))[0]!.status).toBe('waiting');
    const acc = await call('POST', `/api/v1/mcp-actions/${w2.id}/accept`, { payloadSha256: w2.payloadSha256 });
    expect([acc.status, acc.json['action']?.status], JSON.stringify(acc.json)).toEqual([200, 'accepted']);
    await q(`UPDATE mcp_actions SET status = 'rejected' WHERE id = $1`, [w2.id]);
  });

  // mcp-accept-guard-v2: the bank-rule and document-draft routes decide who may act from the body or the stored row.
  async function acceptAndReject(steps: unknown[], summary: string) {
    const w1 = (await propose(agents[0]!, steps, summary)).json['action'];
    expect(w1.status, JSON.stringify(w1)).toBe('waiting');
    const rej = await call('POST', `/api/v1/mcp-actions/${w1.id}/reject`, { reason: 'Not now' });
    expect([rej.status, rej.json['action']?.status], `${summary} ${JSON.stringify(rej.json)}`).toEqual([200, 'rejected']);
    const w2 = (await propose(agents[0]!, steps, summary)).json['action'];
    const acc = await call('POST', `/api/v1/mcp-actions/${w2.id}/accept`, { payloadSha256: w2.payloadSha256 });
    expect([acc.status, acc.json['action']?.status], `${summary} ${JSON.stringify(acc.json)}`).toEqual([200, 'accepted']);
    await q(`UPDATE mcp_actions SET status = 'rejected' WHERE id = $1`, [w2.id]);
  }
  async function refusedFor(jwtOf: string, steps: unknown[], summary: string) {
    const w = (await propose(agents[0]!, steps, summary)).json['action'];
    for (const op of ['accept', 'reject', 'claim']) {
      const r = await call('POST', `/api/v1/mcp-actions/${w.id}/${op}`, op === 'accept' ? { payloadSha256: w.payloadSha256 } : {}, { jwt: jwtOf });
      expect([r.status, code(r)], `${op} ${summary}`).toEqual([403, 'MCP_ACCEPT_PERMISSION']);
    }
    expect((await q<{ status: string }>('SELECT status FROM mcp_actions WHERE id = $1', [w.id]))[0]!.status).toBe('waiting');
    await q(`UPDATE mcp_actions SET status = 'rejected' WHERE id = $1`, [w.id]);
  }

  it('a person accepts and rejects a proposed bank rule (create and edit); a read-only person is refused', async () => {
    await setSettings(ALL_ON);
    const [fee] = await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = 'expense' LIMIT 1`, [tenantId]);
    const body = (name: string) => ({ name, conditions: { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'acme' },
      actions: [{ type: 'set_account', accountId: fee!.id }] });
    const create = { method: 'POST', path: '/api/v1/practice/conditional-rules', body: JSON.stringify(body(`Rule ${stamp}`)) };
    const made = await call('POST', '/api/v1/practice/conditional-rules', body(`Existing rule ${stamp}`));
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const edit = { method: 'PUT', path: `/api/v1/practice/conditional-rules/${made.json['id']}`,
      body: JSON.stringify({ name: `Edited ${stamp}`, expectedUpdatedAt: made.json['updatedAt'] ?? null }) };
    await acceptAndReject([create], 'Add a bank rule');
    await acceptAndReject([edit], 'Edit a bank rule');
    await acceptAndReject([create, { method: 'PUT', path: '/api/v1/practice/conditional-rules/{step:0}',
      body: JSON.stringify({ name: 'Then renamed', expectedUpdatedAt: null }) }], 'Add then edit');
    await refusedFor(readonlyJwt, [create], 'read-only, create');
    await refusedFor(readonlyJwt, [edit], 'read-only, edit');
  });

  it('a person accepts and rejects a proposed document draft by the right of its kind; without that right they are refused', async () => {
    await setSettings(ALL_ON);
    const [att] = await q<{ id: string }>(`INSERT INTO attachments (tenant_id, company_id, file_name, file_path, attachable_type, attachable_id)
      VALUES ($1, $2, 'doc.pdf', '/x/doc.pdf', 'draft', $3) RETURNING id`, [tenantId, companyId, crypto.randomUUID()]);
    const create = (kindHint: string) => ({ method: 'POST', path: '/api/v1/document-drafts', body: JSON.stringify({ attachmentId: att!.id, kindHint }) });
    const thenEdit = { method: 'PUT', path: '/api/v1/document-drafts/{step:0}', body: JSON.stringify({ status: 'ready', expectedUpdatedAt: null }) };
    const convert = (kind: string) => ({ method: 'POST', path: `/api/v1/document-drafts/${crypto.randomUUID()}/convert`, body: JSON.stringify({ kind }) });
    await acceptAndReject([create('check')], 'Read a check');
    await acceptAndReject([create('bill'), thenEdit], 'Read a bill');
    await acceptAndReject([convert('check')], 'Convert to a check');
    // A bookkeeper whose checks right is view only: bills pass, checks are refused (create, an edit of a check draft
    // made in the same change, a convert to a check); a read-only person is refused all of them.
    const limited = await humanUser('bookkeeper');
    await q(`INSERT INTO user_permissions (tenant_id, user_id, overrides)
      VALUES ($1, $2, '{"bills": "full", "checks": "view", "transactions": "full", "banking": "full"}'::jsonb)
      ON CONFLICT (tenant_id, user_id) DO UPDATE SET overrides = EXCLUDED.overrides`, [tenantId, limited.id]);
    const ok = (await propose(agents[0]!, [create('bill')], 'Read a bill')).json['action'];
    const accBill = await call('POST', `/api/v1/mcp-actions/${ok.id}/accept`, { payloadSha256: ok.payloadSha256 }, { jwt: limited.jwt });
    expect([accBill.status, accBill.json['action']?.status], JSON.stringify(accBill.json)).toEqual([200, 'accepted']);
    await q(`UPDATE mcp_actions SET status = 'rejected' WHERE id = $1`, [ok.id]);
    await refusedFor(limited.jwt, [create('check')], 'checks view, create a check');
    await refusedFor(limited.jwt, [create('check'), thenEdit], 'checks view, edit a check draft of the change');
    await refusedFor(limited.jwt, [convert('check')], 'checks view, convert to a check');
    await refusedFor(readonlyJwt, [create('bill')], 'read-only, create a bill');
    // A body the route would refuse decides nothing: a convert to an unknown kind is never accepted.
    await refusedFor(ownerJwt, [convert('no_such_kind')], 'unknown convert kind');

    // Bank-feed accept filing a check draft: the route also needs the draft kind's right (requireFeedAcceptDraftPermission).
    const [draft] = await q<{ id: string }>(`INSERT INTO document_drafts (tenant_id, company_id, attachment_id, content_sha256, kind, status)
      VALUES ($1, $2, $3, $4, 'check', 'ready') RETURNING id`, [tenantId, companyId, att!.id, crypto.randomBytes(32).toString('hex')]);
    const feedAccept = { method: 'POST', path: '/api/v1/banking/feed/accept',
      body: JSON.stringify({ items: [{ feedItemId: crypto.randomUUID(), documentDraft: { id: draft!.id } }] }) };
    await refusedFor(limited.jwt, [feedAccept], 'checks view, feed accept with a check draft');
    await acceptAndReject([feedAccept], 'Accept a bank line with its check');
  });
});

describe('A11 last gaps: the engine-built before of a bill or invoice edit holds the document lines only', () => {
  it('bill line amount edit and invoice quantity edit: before lines match the edit body, no A/P, A/R or tax lines', async () => {
    const a = await mintAgent('Doc editor');
    await setSettings({ ...ALL_ON });
    const acct = async (type: string) => (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = $2 AND is_active
      ORDER BY account_number NULLS LAST LIMIT 1`, [tenantId, type]))[0]!.id;
    const expense = await acct('expense');
    const income = await acct('revenue').catch(async () => acct('income'));
    const mk = async (contactType: string) => {
      const r = await call('POST', '/api/v1/contacts', { contactType, displayName: `${contactType} ${crypto.randomUUID().slice(0, 6)}` });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return String(r.json['contact']?.id ?? r.json['id']);
    };
    const vendor = await mk('vendor');
    const customer = await mk('customer');
    const bill = await call('POST', '/api/v1/bills', { contactId: vendor, txnDate: '2026-11-02', dueDate: '2026-12-02',
      lines: [{ accountId: expense, amount: '100.00', description: 'Parts' }, { accountId: expense, amount: '25.50', description: 'Freight' }] });
    expect(bill.status, JSON.stringify(bill.json)).toBe(201);
    const billId = String((bill.json['bill'] ?? bill.json['transaction'] ?? bill.json)['id']);
    const inv = await call('POST', '/api/v1/invoices', { contactId: customer, txnDate: '2026-11-02', dueDate: '2026-12-02',
      lines: [{ accountId: income, description: 'Consulting', quantity: '2', unitPrice: '50.00' }, { accountId: income, description: 'Setup', quantity: '1', unitPrice: '10.00' }] });
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const invId = String((inv.json['invoice'] ?? inv.json['transaction'] ?? inv.json)['id']);

    const beforeOf = async (steps: unknown[]) => {
      const r = await propose(a, steps, 'Edit a document');
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      const row = (await q<{ before_text: string | null }>('SELECT before_text FROM mcp_actions WHERE id = $1', [r.json['action'].id]))[0]!;
      await q(`UPDATE mcp_actions SET status = 'rejected' WHERE id = $1`, [r.json['action'].id]);
      return JSON.parse(row.before_text ?? 'null') as Record<string, any>;
    };
    const billBody = { contactId: vendor, txnDate: '2026-11-02', dueDate: '2026-12-02',
      lines: [{ accountId: expense, amount: '120.00', description: 'Parts' }, { accountId: expense, amount: '25.50', description: 'Freight' }] };
    const b = await beforeOf([{ method: 'PUT', path: `/api/v1/bills/${billId}`, body: JSON.stringify(billBody) }]);
    expect(b['lines']).toEqual([{ accountId: expense, amount: '100.00', description: 'Parts' }, { accountId: expense, amount: '25.50', description: 'Freight' }]);
    expect(b['contactId']).toBe(vendor);

    const invBody = { contactId: customer, txnDate: '2026-11-02', dueDate: '2026-12-02',
      lines: [{ accountId: income, description: 'Consulting', quantity: '3', unitPrice: '50.00' }, { accountId: income, description: 'Setup', quantity: '1', unitPrice: '10.00' }] };
    const i = await beforeOf([{ method: 'PUT', path: `/api/v1/invoices/${invId}`, body: JSON.stringify(invBody) }]);
    expect(i['lines']).toEqual([{ accountId: income, description: 'Consulting', quantity: '2', unitPrice: '50.00' }, { accountId: income, description: 'Setup', quantity: '1', unitPrice: '10.00' }]);
  });
});
