// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// U-302 (mcp-undo-v1, ClientLedger A11) over HTTP in desktop mode: Delete/Void of a type reinstate cannot put back is
// refused at propose; interrupt; the agent compensating its own committed step (and nothing else); a person's undo
// (start, reversals with X-CL-Action, finish), partial then retried; a sent email cannot be undone; agents refused on
// every undo route; a reinstated entry shows once in the general ledger detail.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { desktopToken } from '../desktop/session.test-support.js';

const TOKEN = 'mcpundo_' + 'a'.repeat(40);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-mcp-undo-'));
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
  const created = await ws.createWorkspaceWithOwner({ email: `u302-owner-${stamp}@example.test`, displayName: 'Owner', password: 'owner password 1234' });
  workspaceId = created.workspaceTenantId;
  ownerId = created.userId;
  const { env } = await import('../config/env.js');
  const wsJwt = await desktopToken({ userId: ownerId, tenantId: workspaceId, role: 'owner', isSuperAdmin: true });
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/tenants`, {
    method: 'POST', headers: { 'x-cl-token': TOKEN, authorization: `Bearer ${wsJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `U302 Co ${stamp}`, businessType: 'default' }),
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

// ── U-302 ────────────────────────────────────────────────────────────

type Hdrs = Record<string, string>;
async function send(auth: { key?: string; jwt?: string }, method: string, p: string, body: unknown, extra: Hdrs = {}): Promise<Res> {
  const headers: Hdrs = { 'x-cl-token': TOKEN, 'x-company-id': companyId, ...extra };
  if (auth.key) headers['x-api-key'] = auth.key; else headers['authorization'] = `Bearer ${auth.jwt ?? ownerJwt}`;
  const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  if (text !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: text });
  const t = r.headers.get('content-type') ?? '';
  return { status: r.status, json: t.includes('application/json') ? (await r.json()) as Record<string, any> : {} };
}
const hex = (id: string) => id.replace(/-/g, '');
const stepHdr = (id: string, step: number): Hdrs => ({ 'x-cl-action': id, 'idempotency-key': `${hex(id)}_${step}` });
const compHdr = (id: string, step: number, n = 0): Hdrs => ({ 'x-cl-action': id, 'idempotency-key': `${hex(id)}_c${step}_${n}` });
const status = async (id: string) => (await q<{ status: string }>('SELECT status FROM mcp_actions WHERE id = $1', [id]))[0]!.status;

let bankId = '';
let revenueId = '';
let expenseId = '';
let agent: { id: string; key: string };

beforeAll(async () => {
  bankId = (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND detail_type = 'bank' AND is_active ORDER BY account_number LIMIT 1`, [tenantId]))[0]!.id;
  revenueId = (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = 'revenue' AND is_active LIMIT 1`, [tenantId]))[0]!.id;
  expenseId = (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = 'expense' AND is_active LIMIT 1`, [tenantId]))[0]!.id;
  await setSettings({ ...ALL_ON, deleteVoid: true, review: { create: false, edit: false, deleteVoid: false, sendPrint: false } });
  agent = await mintAgent('U302 agent');
}, 120_000);

const depositBody = (amount: string) => JSON.stringify({ txnType: 'deposit', txnDate: '2026-08-10', depositToAccountId: bankId, lines: [{ accountId: revenueId, amount }] });
const depositStep = (amount: string) => ({ method: 'POST', path: '/api/v1/transactions', body: depositBody(amount) });
async function seed(steps: Array<{ method: string; path: string; body?: string | null }>, st = 'applying'): Promise<string> {
  const { seedApplying } = await import('./mcp.test-support.js');
  return seedApplying(dbm.db, { tenantId, companyId, connectionId: agent.id }, steps, { status: st, summary: 'U302' });
}
/** Applies every step of a seeded applying row as the agent; returns the entity id of each step. */
async function applyAll(id: string, steps: Array<{ method: string; path: string; body?: string | null }>): Promise<string[]> {
  const out: string[] = [];
  for (const [i, s] of steps.entries()) {
    const r = await send({ key: agent.key }, s.method, s.path, s.body ?? undefined, stepHdr(id, i));
    expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
    out.push(r.json['transaction']?.id);
  }
  return out;
}
async function txnStatus(id: string): Promise<string> {
  return (await q<{ status: string }>('SELECT status FROM transactions WHERE id = $1', [id]))[0]!.status;
}

describe('U-302 refuse at propose (item 1)', () => {
  it('a Delete/Void of a type reinstate does not support is refused not_reversible; a supported one is not', async () => {
    const dep = await send({}, 'POST', '/api/v1/transactions', JSON.parse(depositBody('7.00')));
    expect(dep.status, JSON.stringify(dep.json)).toBe(201);
    const odd = dep.json['transaction'].id as string;
    const ok = await send({}, 'POST', '/api/v1/transactions', JSON.parse(depositBody('8.00')));
    const good = ok.json['transaction'].id as string;
    await q(`UPDATE transactions SET txn_type = 'customer_refund' WHERE id = $1`, [odd]);
    const r = await propose(agent, [{ method: 'POST', path: `/api/v1/transactions/${odd}/void`, body: JSON.stringify({ reason: 'x' }) }], 'Void');
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json['action'].status).toBe('refused');
    expect(r.json['action'].refusedReason).toBe('not_reversible');
    const daily = await propose(agent, [{ method: 'POST', path: `/api/v1/daily-sales/entries/${crypto.randomUUID()}/void` }], 'Void daily');
    expect(daily.json['action'].refusedReason).toBe('not_reversible');
    const fine = await propose(agent, [{ method: 'POST', path: `/api/v1/transactions/${good}/void`, body: JSON.stringify({ reason: 'x' }) }], 'Void');
    expect(fine.json['action'].status).toBe('accepted');
    await q(`UPDATE transactions SET txn_type = 'deposit' WHERE id = $1`, [odd]);
  });
});

describe('U-302 interrupt (item 2)', () => {
  it('applying -> interrupted by the agent; a person re-accepts; a second interrupt is 409', async () => {
    const id = await seed([contactStep()]);
    const r = await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/interrupt`, { reason: 'email outcome unknown' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['action'].status).toBe('interrupted');
    expect(r.json['action'].reason).toBe('email outcome unknown');
    const again = await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/interrupt`, { reason: 'x' });
    expect(code(again)).toBe('MCP_ACTION_STATE');
    const human = await send({}, 'POST', `/api/v1/mcp-actions/${id}/interrupt`, { reason: 'x' });
    expect(code(human)).toBe('MCP_AGENT_ONLY');
    const got = await send({}, 'GET', `/api/v1/mcp-actions/${id}`, undefined);
    const acc = await send({}, 'POST', `/api/v1/mcp-actions/${id}/accept`, { payloadSha256: got.json['action'].payloadSha256 });
    expect(acc.status, JSON.stringify(acc.json)).toBe(200);
    expect(acc.json['action'].status).toBe('accepted');
  });
});

describe('U-302 compensation (item 3)', () => {
  it('a two-step change failing at step 2: the agent voids its own step 1 (Delete/Void off), fail reports it compensated', async () => {
    await setSettings({ deleteVoid: false });
    const steps = [depositStep('11.00'), { method: 'POST', path: '/api/v1/transactions', body: JSON.stringify({ txnType: 'deposit' }) }];
    const id = await seed(steps);
    const [made] = await applyAll(id, steps.slice(0, 1));
    const bad = await send({ key: agent.key }, 'POST', '/api/v1/transactions', steps[1]!.body, stepHdr(id, 1));
    expect(bad.status).toBeGreaterThanOrEqual(400);
    // Someone else's entry, or the agent's own entry under the wrong step key: refused.
    const other = (await send({}, 'POST', '/api/v1/transactions', JSON.parse(depositBody('3.00')))).json['transaction'].id as string;
    const notOwn = await send({ key: agent.key }, 'POST', `/api/v1/transactions/${other}/void`, { reason: 'undo' }, compHdr(id, 0));
    expect(code(notOwn)).toBe('MCP_ACTION_MISMATCH');
    expect(await txnStatus(other)).toBe('posted');
    const wrongStep = await send({ key: agent.key }, 'POST', `/api/v1/transactions/${made}/void`, { reason: 'undo' }, compHdr(id, 1));
    expect(code(wrongStep)).toBe('MCP_ACTION_MISMATCH');
    const v = await send({ key: agent.key }, 'POST', `/api/v1/transactions/${made}/void`, { reason: 'Compensate' }, compHdr(id, 0));
    expect(v.status, JSON.stringify(v.json)).toBe(200);
    expect(await txnStatus(made!)).toBe('void');
    const again = await send({ key: agent.key }, 'POST', `/api/v1/transactions/${made}/void`, { reason: 'Compensate' }, { 'x-cl-action': id, 'idempotency-key': `${hex(id)}_c0_0x` });
    expect(again.status).toBeGreaterThanOrEqual(400);
    const f = await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/fail`, { reason: 'step 2 failed' });
    expect(f.status, JSON.stringify(f.json)).toBe(200);
    expect(f.json['action'].status).toBe('failed');
    expect(f.json['compensated']).toEqual([0]);
    expect(f.json['notReversed']).toEqual([]);
    expect(f.json['action'].undo.entities).toEqual([{ step: 0, entityId: made, reversed: true, kind: 'compensation' }]);
    const rows = await q<{ kind: string }>('SELECT kind FROM mcp_action_reversals WHERE action_id = $1', [id]);
    expect(rows.map((r) => r.kind)).toEqual(['compensation']);
    // The row is no longer applying: a further compensation is refused.
    const late = await send({ key: agent.key }, 'POST', `/api/v1/transactions/${made}/void`, { reason: 'x' }, compHdr(id, 0));
    expect(code(late)).toBe('MCP_ACTION_MISMATCH');
    await setSettings({ deleteVoid: true });
  });

  it('fail without compensating lists the committed steps as notReversed', async () => {
    const steps = [depositStep('12.00'), depositStep('13.00'), depositStep('14.00')];
    const id = await seed(steps);
    await applyAll(id, steps.slice(0, 2));
    const f = await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/fail`, { reason: 'stopped' });
    expect(f.json['compensated']).toEqual([]);
    expect(f.json['notReversed']).toEqual([0, 1]);
  });

  it('PR-A3 (B1 backstop): once compensation started, no forward step runs again; more compensation still does', async () => {
    const steps = [depositStep('15.00'), depositStep('16.00'), depositStep('17.00')];
    const id = await seed(steps);
    const [a, b] = await applyAll(id, steps.slice(0, 2));
    const v1 = await send({ key: agent.key }, 'POST', `/api/v1/transactions/${b}/void`, { reason: 'Compensate' }, compHdr(id, 1));
    expect(v1.status, JSON.stringify(v1.json)).toBe(200);
    const n0 = (await q<{ n: number }>('SELECT count(*)::int AS n FROM transactions WHERE tenant_id = $1', [tenantId]))[0]!.n;
    const fwd = await send({ key: agent.key }, 'POST', '/api/v1/transactions', steps[2]!.body, stepHdr(id, 2));
    expect([fwd.status, code(fwd), details(fwd)['reason']]).toEqual([409, 'MCP_ACTION_MISMATCH', 'compensating']);
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM transactions WHERE tenant_id = $1', [tenantId]))[0]!.n).toBe(n0);
    // A resend of a step already done still learns its entity (MCP_STEP_DONE comes first).
    const done = await send({ key: agent.key }, 'POST', '/api/v1/transactions', steps[0]!.body, stepHdr(id, 0));
    expect([done.status, code(done)]).toEqual([409, 'MCP_STEP_DONE']);
    const v0 = await send({ key: agent.key }, 'POST', `/api/v1/transactions/${a}/void`, { reason: 'Compensate' }, compHdr(id, 0));
    expect(v0.status, JSON.stringify(v0.json)).toBe(200);
    const f = await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/fail`, { reason: 'stopped' });
    expect(f.json['action'].status).toBe('failed');
    expect(f.json['compensated']).toEqual([0, 1]);
    expect(await status(id)).toBe('failed');
  });
});

describe('U-302 undo by a person (item 4)', () => {
  it('start, one reversal, finish = undo_partial; start again, the rest, finish = undone', async () => {
    const steps = [depositStep('21.00'), depositStep('22.00')];
    const id = await seed(steps);
    const [a, b] = await applyAll(id, steps);
    expect(await status(id)).toBe('done');
    const s = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined);
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    expect(s.json['action'].status).toBe('undoing');
    expect(s.json['action'].stepsDone.map((x: { entityIds: string[] }) => x.entityIds[0])).toEqual([a, b]);
    const v1 = await send({}, 'POST', `/api/v1/transactions/${a}/void`, { reason: 'Undo' }, { 'x-cl-action': id });
    expect(v1.status, JSON.stringify(v1.json)).toBe(200);
    const audit = await q<{ action_id: string | null }>(`SELECT action_id FROM audit_log WHERE entity_type = 'transaction' AND entity_id = $1 AND action = 'void'`, [a]);
    expect(audit.some((r) => r.action_id === id)).toBe(true);
    // The same reversal again: already reversed.
    const dup = await send({}, 'POST', `/api/v1/transactions/${a}/void`, { reason: 'Undo' }, { 'x-cl-action': id });
    expect(dup.status).toBe(409);
    const f1 = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined);
    expect(f1.json['action'].status).toBe('undo_partial');
    expect(f1.json['action'].undo.entities).toEqual([
      { step: 0, entityId: a, reversed: true, kind: 'undo' }, { step: 1, entityId: b, reversed: false, kind: null }]);
    // undo_partial: a reversal before start again is refused (not undoing).
    const early = await send({}, 'POST', `/api/v1/transactions/${b}/void`, { reason: 'Undo' }, { 'x-cl-action': id });
    expect(code(early)).toBe('MCP_ACTION_MISMATCH');
    expect(details(early)['reason']).toBe('state');
    expect(await txnStatus(b!)).toBe('posted');
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined)).status).toBe(200);
    const v2 = await send({}, 'POST', `/api/v1/transactions/${b}/void`, { reason: 'Undo' }, { 'x-cl-action': id });
    expect(v2.status, JSON.stringify(v2.json)).toBe(200);
    const f2 = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined);
    expect(f2.json['action'].status).toBe('undone');
    const trail = await q<{ after_data: string }>(`SELECT after_data FROM audit_log WHERE entity_type = 'mcp_action' AND entity_id = $1 ORDER BY created_at, id`, [id]);
    expect(trail.map((t) => JSON.parse(t.after_data).status).slice(-4)).toEqual(['undoing', 'undo_partial', 'undoing', 'undone']);
  });

  it('a human X-CL-Action on a row that is not undoing, or on an entity it did not record, is refused', async () => {
    const steps = [depositStep('31.00')];
    const id = await seed(steps);
    const [a] = await applyAll(id, steps);
    const r = await send({}, 'POST', `/api/v1/transactions/${a}/void`, { reason: 'Undo' }, { 'x-cl-action': id });
    expect(code(r)).toBe('MCP_ACTION_MISMATCH');
    expect(details(r)).toMatchObject({ reason: 'state', status: 'done' });
    expect(await txnStatus(a!)).toBe('posted');
    await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined);
    const other = (await send({}, 'POST', '/api/v1/transactions', JSON.parse(depositBody('4.00')))).json['transaction'].id as string;
    const notOwn = await send({}, 'POST', `/api/v1/transactions/${other}/void`, { reason: 'Undo' }, { 'x-cl-action': id });
    expect(code(notOwn)).toBe('MCP_ACTION_MISMATCH');
    expect(await txnStatus(other)).toBe('posted');
    const contact = await send({}, 'POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `U302 ${stamp}` }, { 'x-cl-action': id });
    expect(code(contact)).toBe('MCP_ACTION_MISMATCH');
  });

  it('PR-A3: a person\'s X-CL-Action binds only a change of the request\'s company, header or not', async () => {
    // A second company, newer than the first: a request without X-Company-Id resolves to the first.
    const other = (await q<{ id: string }>(`INSERT INTO companies (tenant_id, business_name) VALUES ($1, 'PR-A3 Other Co') RETURNING id`, [tenantId]))[0]!.id;
    const made = await send({}, 'POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `PR-A3 B ${stamp}` }, { 'x-company-id': other });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const cid = made.json['contact'].id as string;
    const { seedApplying } = await import('./mcp.test-support.js');
    const id = await seedApplying(dbm.db, { tenantId, companyId: other, connectionId: agent.id }, [contactStep()], { status: 'undoing', summary: 'U302' });
    await q(`INSERT INTO mcp_action_steps (action_id, tenant_id, step, entity_type, entity_ids) VALUES ($1, $2, 0, 'contact', ARRAY[$3]::uuid[])`, [id, tenantId, cid]);
    await q('UPDATE mcp_actions SET next_step = 1 WHERE id = $1', [id]);
    const raw = (headers: Hdrs, query = '') => fetch(`http://127.0.0.1:${port}/api/v1/contacts/${cid}${query}`, {
      method: 'DELETE', headers: { 'x-cl-token': TOKEN, authorization: `Bearer ${ownerJwt}`, 'x-cl-action': id, ...headers },
    });
    for (const [name, r] of [
      ['no header (the first company)', await raw({})],
      ['the first company named', await raw({ 'x-company-id': companyId })],
      ['the first company by query', await raw({}, `?_company=${companyId}`)],
    ] as const) {
      const body = (await r.json()) as { error?: { code?: string; details?: { reason?: string } } };
      expect([r.status, body.error?.code, body.error?.details?.reason], name).toEqual([409, 'MCP_ACTION_MISMATCH', 'not_found']);
    }
    expect(await q('SELECT 1 FROM mcp_action_reversals WHERE action_id = $1', [id])).toEqual([]);
    // Its own company (by query, no header): bound and recorded.
    const ok = await raw({}, `?_company=${other}`);
    expect(ok.status, await ok.text()).toBe(200);
    // An inactivate posts nothing: the reversal is recorded just after the response.
    let kinds: string[] = [];
    for (let i = 0; i < 50 && kinds.length === 0; i++) {
      kinds = (await q<{ kind: string }>('SELECT kind FROM mcp_action_reversals WHERE action_id = $1', [id])).map((r) => r.kind);
      if (kinds.length === 0) await new Promise((r) => setTimeout(r, 50));
    }
    expect(kinds).toEqual(['undo']);
  });

  it('PR-A3 (SF-2): contact and account reads say an AI connection created the record and whether a person saved it since', async () => {
    const step = contactStep(`PR-A3 Look ${stamp}`);
    const acct = { method: 'POST', path: '/api/v1/accounts', body: JSON.stringify({ name: `PR-A3 Acct ${stamp}`, accountType: 'expense' }) };
    const id = await seed([step, acct]);
    const c = await send({ key: agent.key }, 'POST', step.path, step.body, stepHdr(id, 0));
    expect(c.status, JSON.stringify(c.json)).toBe(201);
    const a = await send({ key: agent.key }, 'POST', acct.path, acct.body, stepHdr(id, 1));
    expect(a.status, JSON.stringify(a.json)).toBe(201);
    const cid = c.json['contact'].id as string;
    const aid = a.json['account'].id as string;
    const readC = async () => (await send({}, 'GET', `/api/v1/contacts/${cid}`, undefined)).json['contact'] as Record<string, any>;
    const readA = async () => (await send({}, 'GET', `/api/v1/accounts/${aid}`, undefined)).json['account'] as Record<string, any>;
    const fresh = await readC();
    expect(fresh).toMatchObject({ createdByAi: true, createdByAiAccepted: false, aiUnreviewed: true });
    expect(Number.isNaN(Date.parse(fresh['createdByAiAt']))).toBe(false);
    expect(await readA()).toMatchObject({ createdByAi: true, aiUnreviewed: true });
    // A person saves the contact: still made by the AI, no longer unreviewed.
    const saved = await send({}, 'PUT', `/api/v1/contacts/${cid}`, { displayName: `PR-A3 Look ${stamp} Ltd`, expectedUpdatedAt: fresh['updatedAt'] });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(await readC()).toMatchObject({ createdByAi: true, aiUnreviewed: false });
    // A person's own record.
    const mine = await send({}, 'POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `PR-A3 Mine ${stamp}` });
    expect((await send({}, 'GET', `/api/v1/contacts/${mine.json['contact'].id}`, undefined)).json['contact'])
      .toMatchObject({ createdByAi: false, createdByAiAt: null, createdByAiAccepted: false, aiUnreviewed: false });
  });

  it('PR-A3 (owner 2026-11-30): paying an AI-created vendor waits for a person with review off, until a person saves the vendor', async () => {
    // Review is off for every class in this suite.
    const step = contactStep(`PR-A3 Payee ${stamp}`);
    const id = await seed([step]);
    const made = await send({ key: agent.key }, 'POST', step.path, step.body, stepHdr(id, 0));
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const vid = made.json['contact'].id as string;
    // A person enters a bill for that vendor; the AI proposes to pay it.
    const bill = await send({}, 'POST', '/api/v1/bills', { txnDate: '2026-05-03', contactId: vid, lines: [{ accountId: expenseId, amount: '30.00' }] });
    expect(bill.status, JSON.stringify(bill.json)).toBe(201);
    const billId = (bill.json['bill'] ?? bill.json['transaction']).id as string;
    const pay = () => propose(agent, [{ method: 'POST', path: '/api/v1/bill-payments',
      body: JSON.stringify({ bankAccountId: bankId, txnDate: '2026-05-10', method: 'check', bills: [{ billId, amount: '30.00' }] }) }], 'Pay a bill');
    const direct = () => propose(agent, [{ method: 'POST', path: '/api/v1/transactions',
      body: JSON.stringify({ txnType: 'expense', txnDate: '2026-05-10', contactId: vid, payFromAccountId: bankId, lines: [{ accountId: expenseId, amount: '5.00' }] }) }], 'Expense');
    for (const r of [await pay(), await direct()]) {
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      expect(r.json['action']).toMatchObject({ status: 'waiting', reviewForced: 'ai_created_contact' });
    }
    // A check to it inside a change that also adds another vendor waits too.
    const both = await propose(agent, [contactStep(`PR-A3 New ${stamp}`),
      { method: 'POST', path: '/api/v1/checks', body: JSON.stringify({ bankAccountId: bankId, contactId: vid }) }], 'New vendor and check');
    expect(both.json['action']).toMatchObject({ status: 'waiting', reviewForced: 'ai_created_contact' });
    // Not money to that contact (a new vendor plus a deposit): no forced review.
    const plain = await propose(agent, [contactStep(`PR-A3 Other ${stamp}`), depositStep('9.00')], 'Deposit');
    expect(plain.json['action']).toMatchObject({ status: 'accepted', reviewForced: null });
    // A person saves the vendor: auto-accepted as before.
    const cur = (await send({}, 'GET', `/api/v1/contacts/${vid}`, undefined)).json['contact'];
    expect((await send({}, 'PUT', `/api/v1/contacts/${vid}`, { displayName: `PR-A3 Payee ${stamp} Inc`, expectedUpdatedAt: cur['updatedAt'] })).status).toBe(200);
    const after = await pay();
    expect(after.json['action']).toMatchObject({ status: 'accepted', reviewForced: null });
    const trail = await q<{ after_data: string }>(`SELECT after_data FROM audit_log WHERE entity_type = 'mcp_action' AND entity_id = $1`, [both.json['action'].id]);
    expect(JSON.parse(trail[0]!.after_data)).toMatchObject({ status: 'waiting', reviewForced: 'ai_created_contact' });
  });

  it('agents are refused on every undo route', async () => {
    const id = await seed([depositStep('41.00')], 'done');
    for (const p of ['start', 'finish']) {
      const r = await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/undo/${p}`, undefined);
      expect(r.status).toBe(403);
    }
    expect(await status(id)).toBe('done');
  });

  it('a sent email cannot be undone (MCP_UNDO_EMAIL); the rest is, and the row ends undone', async () => {
    const invoiceId = crypto.randomUUID();
    const steps = [depositStep('51.00'), { method: 'POST', path: `/api/v1/invoices/${invoiceId}/email-later`, body: JSON.stringify({}) }];
    const id = await seed(steps.slice(0, 1).concat(steps.slice(1)));
    // A row stored before PR-A3 (SF-1), when an agent could still propose a direct send.
    await q(`UPDATE mcp_actions SET steps = jsonb_set(jsonb_set(steps, '{1,template}', to_jsonb($1::text)), '{1,path}', to_jsonb($2::text))
      WHERE id = $3`, ['POST /api/v1/invoices/{id}/email', `/api/v1/invoices/${invoiceId}/email`, id]);
    const [a] = await applyAll(id, steps.slice(0, 1));
    await q(`INSERT INTO mcp_action_steps (action_id, tenant_id, step, entity_ids) VALUES ($1, $2, 1, '{}')`, [id, tenantId]);
    await q(`UPDATE mcp_actions SET status = 'done', next_step = 2 WHERE id = $1`, [id]);
    const s = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined);
    expect(s.json['action'].undo.cannotUndo).toEqual([{ step: 1, code: 'MCP_UNDO_EMAIL' }]);
    const e = await send({}, 'POST', `/api/v1/invoices/${invoiceId}/void`, { reason: 'Undo' }, { 'x-cl-action': id });
    expect(code(e)).toBe('MCP_UNDO_EMAIL');
    expect((await send({}, 'POST', `/api/v1/transactions/${a}/void`, { reason: 'Undo' }, { 'x-cl-action': id })).status).toBe(200);
    const f = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined);
    expect(f.json['action'].status).toBe('undone');
  });
});

async function tb(): Promise<string> {
  const { buildTrialBalance } = await import('../services/report.service.js');
  return JSON.stringify(await buildTrialBalance(tenantId, '2026-01-01', '2026-12-31', companyId));
}

describe('A11 review fix 1: a half-applied change never ends Rejected', () => {
  async function interruptedAfterStep0(a: { key: string; id: string }, amount: string): Promise<{ id: string; made: string }> {
    const steps = [depositStep(amount), depositStep('1.00')];
    const { seedApplying } = await import('./mcp.test-support.js');
    const id = await seedApplying(dbm.db, { tenantId, companyId, connectionId: a.id }, steps, { status: 'applying', summary: 'U302' });
    const r = await send({ key: a.key }, 'POST', steps[0]!.path, steps[0]!.body, stepHdr(id, 0));
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const i = await send({ key: a.key }, 'POST', `/api/v1/mcp-actions/${id}/interrupt`, { reason: 'outcome unknown' });
    expect(i.json['action'].status).toBe('interrupted');
    return { id, made: r.json['transaction'].id as string };
  }

  it('reject of an interrupted row with one committed step -> failed; a person undoes it and the trial balance is back', async () => {
    const before = await tb();
    const { id, made } = await interruptedAfterStep0(agent, '61.00');
    expect(await tb()).not.toBe(before);
    const rej = await send({}, 'POST', `/api/v1/mcp-actions/${id}/reject`, { reason: 'no' });
    expect(rej.status, JSON.stringify(rej.json)).toBe(200);
    expect(rej.json['action'].status).toBe('failed');
    expect(rej.json['action'].undo.entities).toEqual([{ step: 0, entityId: made, reversed: false, kind: null }]);
    const trail = await q<{ after_data: string }>(`SELECT after_data FROM audit_log WHERE entity_type = 'mcp_action' AND entity_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [id]);
    expect(JSON.parse(trail[0]!.after_data)).toMatchObject({ status: 'failed', reason: 'rejected_partly_done', notReversed: [0] });
    const s = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined);
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    expect((await send({}, 'POST', `/api/v1/transactions/${made}/void`, { reason: 'Undo' }, { 'x-cl-action': id })).status).toBe(200);
    const f = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined);
    expect(f.json['action'].status).toBe('undone');
    expect(await tb()).toBe(before);
  });

  it('revoking the connection moves its interrupted row with a committed step to failed (undoable), not rejected', async () => {
    const before = await tb();
    const other = await mintAgent('U302 revoke agent');
    const { id, made } = await interruptedAfterStep0(other, '62.00');
    const idle = await seed([contactStep()], 'waiting');
    const rev = await send({}, 'DELETE', `/api/v1/mcp-connections/${other.id}`, undefined);
    expect(rev.status, JSON.stringify(rev.json)).toBeLessThan(300);
    expect(await status(id)).toBe('failed');
    expect(await status(idle)).toBe('waiting'); // another connection's row is untouched
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined)).status).toBe(200);
    expect((await send({}, 'POST', `/api/v1/transactions/${made}/void`, { reason: 'Undo' }, { 'x-cl-action': id })).status).toBe(200);
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined)).json['action'].status).toBe('undone');
    expect(await tb()).toBe(before);
  });

  it('a failed row whose step the agent compensated has nothing left to undo (MCP_UNDO_NOTHING); a row with nothing done rejects as before', async () => {
    const steps = [depositStep('63.00'), depositStep('1.00')];
    const id = await seed(steps);
    const [made] = await applyAll(id, steps.slice(0, 1));
    expect((await send({ key: agent.key }, 'POST', `/api/v1/transactions/${made}/void`, { reason: 'c' }, compHdr(id, 0))).status).toBe(200);
    expect((await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/fail`, { reason: 'x' })).json['action'].status).toBe('failed');
    const s = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined);
    expect(code(s)).toBe('MCP_UNDO_NOTHING');
    const plain = await seed([contactStep()]);
    await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${plain}/interrupt`, { reason: 'x' });
    const rej = await send({}, 'POST', `/api/v1/mcp-actions/${plain}/reject`, { reason: 'no' });
    expect(rej.json['action'].status).toBe('rejected');
  });

  it('PR-A3 (S3): a done ledger step with no recorded entity is cannotUndo MCP_UNDO_NO_ENTITY and keeps the row out of undone', async () => {
    const steps = [depositStep('64.00'), depositStep('65.00')];
    const id = await seed(steps);
    const [a] = await applyAll(id, steps);
    expect(await status(id)).toBe('done');
    // As watchResponse records a ledger step that never reached a claim: no entity.
    await q(`UPDATE mcp_action_steps SET entity_ids = '{}'::uuid[], entity_type = NULL WHERE action_id = $1 AND step = 1`, [id]);
    const view = (await send({}, 'GET', `/api/v1/mcp-actions/${id}`, undefined)).json['action'];
    expect(view.undo.cannotUndo).toEqual([{ step: 1, code: 'MCP_UNDO_NO_ENTITY' }]);
    expect(view.undo.entities).toEqual([{ step: 0, entityId: a, reversed: false, kind: null }]);
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined)).json['action'].status).toBe('undoing');
    expect((await send({}, 'POST', `/api/v1/transactions/${a}/void`, { reason: 'Undo' }, { 'x-cl-action': id })).status).toBe(200);
    const fin = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined);
    expect(fin.json['action'].status).toBe('undo_partial');
    const again = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined);
    expect([again.status, code(again), details(again)['steps']]).toEqual([409, 'MCP_UNDO_NO_ENTITY', [1]]);
    expect(await status(id)).toBe('undo_partial');

    // A failed row whose only committed step recorded nothing: fail lists it notReversed, undo/start agrees.
    const fsteps = [depositStep('66.00'), depositStep('1.00')];
    const fid = await seed(fsteps);
    await applyAll(fid, fsteps.slice(0, 1));
    await q(`UPDATE mcp_action_steps SET entity_ids = '{}'::uuid[], entity_type = NULL WHERE action_id = $1`, [fid]);
    const f = await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${fid}/fail`, { reason: 'x' });
    expect([f.json['action'].status, f.json['notReversed']]).toEqual(['failed', [0]]);
    const s = await send({}, 'POST', `/api/v1/mcp-actions/${fid}/undo/start`, undefined);
    expect([s.status, code(s)]).toEqual([409, 'MCP_UNDO_NO_ENTITY']);
  });
});

describe('A11 review fix 2: undo of an edit restores or fails, never a silent 200', () => {
  it('the GET wrapper or a body without the stamp is refused; unknown fields are refused; the before body restores it', async () => {
    const c = await send({}, 'POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `Before ${stamp}` });
    expect(c.status, JSON.stringify(c.json)).toBe(201);
    const cid = c.json['contact'].id as string;
    const steps = [{ method: 'PUT', path: `/api/v1/contacts/${cid}`, body: JSON.stringify({ displayName: `After ${stamp}` }) }];
    const id = await seed(steps);
    await applyAll(id, steps);
    expect(await status(id)).toBe('done');
    const read = async () => (await send({}, 'GET', `/api/v1/contacts/${cid}`, undefined)).json['contact'] as Record<string, any>;
    expect((await read())['displayName']).toBe(`After ${stamp}`);
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined)).status).toBe(200);
    const cur = await read();
    // The desktop's old shape: the GET wrapper plus `updatedAt`.
    const wrapped = await send({}, 'PUT', `/api/v1/contacts/${cid}`, { contact: { displayName: `Before ${stamp}` }, updatedAt: cur['updatedAt'] }, { 'x-cl-action': id });
    expect(wrapped.status).toBe(400);
    expect(code(wrapped)).toBe('MCP_UNDO_EDIT_BODY');
    expect(details(wrapped)['missing']).toEqual(expect.arrayContaining(['expectedUpdatedAt', 'displayName']));
    // The right fields plus one the route does not take: refused, not stripped.
    const extra = await send({}, 'PUT', `/api/v1/contacts/${cid}`, { displayName: `Before ${stamp}`, expectedUpdatedAt: cur['updatedAt'], contact: {} }, { 'x-cl-action': id });
    expect(extra.status).toBe(400);
    expect(details(extra)).toMatchObject({ reason: 'unknown_fields', fields: ['contact'] });
    expect((await read())['displayName']).toBe(`After ${stamp}`);
    const f0 = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined);
    expect(f0.json['action'].status).toBe('undo_partial');
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined)).status).toBe(200);
    const ok = await send({}, 'PUT', `/api/v1/contacts/${cid}`, { displayName: `Before ${stamp}`, expectedUpdatedAt: cur['updatedAt'] }, { 'x-cl-action': id });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect((await read())['displayName']).toBe(`Before ${stamp}`);
    const f = await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined);
    expect(f.json['action'].status).toBe('undone');
  });
});

describe('A11 security S1: no full tax ID or bank number reaches an agent', () => {
  it('contact list and single read mask taxId to the last four for the agent; a person still sees it', async () => {
    const c = await send({}, 'POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `TIN ${stamp}`, taxId: '12-3456789', is1099Eligible: true });
    expect(c.status, JSON.stringify(c.json)).toBe(201);
    const cid = c.json['contact'].id as string;
    const one = await send({ key: agent.key }, 'GET', `/api/v1/contacts/${cid}`, undefined);
    expect(one.status, JSON.stringify(one.json)).toBe(200);
    expect(one.json['contact']).not.toHaveProperty('taxId');
    expect(one.json['contact']['taxIdLast4']).toBe('6789');
    const list = await send({ key: agent.key }, 'GET', `/api/v1/contacts?search=${encodeURIComponent(`TIN ${stamp}`)}`, undefined);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.json)).not.toContain('3456789');
    for (const p of ['/api/v1/reports/ap-1099-prep?year=2026', '/api/v1/reports/vendor-1099-summary?year=2026',
      `/api/v1/contacts/${cid}/transactions`, '/api/v1/checks']) {
      const r = await send({ key: agent.key }, 'GET', p, undefined);
      expect(r.status, `${p} ${JSON.stringify(r.json)}`).toBeLessThan(500);
      expect(JSON.stringify(r.json), p).not.toContain('3456789');
    }
    // The masked form does not round-trip: sending taxIdLast4 back in an edit is refused, never stored.
    const edit = [{ method: 'PUT', path: `/api/v1/contacts/${cid}`, body: JSON.stringify({ displayName: `TIN2 ${stamp}`, taxIdLast4: '6789' }) }];
    const id = await seed(edit);
    const put = await send({ key: agent.key }, 'PUT', edit[0]!.path, edit[0]!.body, stepHdr(id, 0));
    expect(details(put)).toMatchObject({ reason: 'unknown_fields', fields: ['taxIdLast4'] });
    const human = await send({}, 'GET', `/api/v1/contacts/${cid}`, undefined);
    expect(human.json['contact']['taxId']).toBe('12-3456789');
  });

  it('redactForAgent masks report rows and check settings, and leaves chart-of-accounts numbers alone', async () => {
    const { redactForAgent } = await import('../services/agent-redact.js');
    expect(redactForAgent({ rows: [{ id: 'x', tax_id: '123-45-6789', display_name: 'V' }] }))
      .toEqual({ rows: [{ id: 'x', tax_id_last4: '6789', display_name: 'V' }] });
    expect(redactForAgent({ ein: '98-7654321', checkSettings: { routingNumber: '011000015', accountNumber: '000123456789', bankName: 'B' }, account: { accountNumber: '1000' } }))
      .toEqual({ einLast4: '4321', checkSettings: { routingNumberLast4: '0015', accountNumberLast4: '6789', bankName: 'B' }, account: { accountNumber: '1000' } });
  });
});

describe('security review 2 M8: before through an explicit reader per template', () => {
  it('guard: every edit and Delete/Void agent rule has a reader whose tables and line key exist', async () => {
    const { MCP_AGENT_RULES } = await import('../desktop/route-classes.js');
    const { beforeReaderOf } = await import('../services/mcp-store.service.js');
    const schema = await import('../db/schema/index.js');
    const { getTableColumns, getTableName, is } = await import('drizzle-orm');
    const { PgTable } = await import('drizzle-orm/pg-core');
    const cols = (name: string) => {
      for (const t of Object.values(schema)) if (is(t, PgTable) && getTableName(t) === name) return getTableColumns(t) as Record<string, unknown>;
      return null;
    };
    const problems: string[] = [];
    for (const [p, cls] of MCP_AGENT_RULES) {
      if ((cls !== 'edit' && cls !== 'deleteVoid') || !p.includes('{id}')) continue;
      const r = beforeReaderOf(p);
      if (!r) { problems.push(`${p}: no reader`); continue; }
      const head = cols(r.table);
      if (!head || !('id' in head) || !('tenantId' in head)) problems.push(`${p}: table ${r.table}`);
      if (r.lines) {
        const lc = cols(r.lines.table);
        if (!lc || !(r.lines.fk in lc) || (r.lines.pluck && !(r.lines.pluck in lc))) problems.push(`${p}: lines ${r.lines.table}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('mcp-classes-v2: an attach (Edit) is undone by detach only, and has no before', async () => {
    const LINK = 'POST /api/v1/attachments/{id}/link';
    const { REVERSAL_ROUTES, routeReverses, cannotUndo } = await import('../services/mcp-undo.js');
    const { buildSteps, engineBefore } = await import('../services/mcp-store.service.js');
    expect(REVERSAL_ROUTES.filter((r) => r.pattern === LINK)).toEqual([]);
    const linkStep = { template: LINK, cls: 'edit' as const, stepKind: 'ledger' as const };
    expect(cannotUndo(linkStep)).toBeNull();
    expect(REVERSAL_ROUTES.filter((r) => routeReverses(r, linkStep)).map((r) => r.pattern)).toEqual(['POST /api/v1/attachments/{id}/unlink']);
    const built = buildSteps({ summary: 'Attach', steps: [{ method: 'POST', path: `/api/v1/attachments/${crypto.randomUUID()}/link`,
      body: JSON.stringify({ attachableType: 'transaction', attachableId: crypto.randomUUID() }) }] });
    expect(built.classes).toEqual(['edit']);
    const before = await dbm.db.transaction((tx) => engineBefore(tx as never, tenantId, companyId, built.steps));
    expect(before).toBeNull();
    expect(built.steps[0]!.beforeUnavailable).toBeUndefined();
  });

  it('a bank rule edit stores the rule\'s old values; a line edit stores the old lines', async () => {
    const [rule] = await q<{ id: string }>(`INSERT INTO conditional_rules (tenant_id, company_id, name, conditions, actions, owner_user_id)
      VALUES ($1, $2, $3, '{}'::jsonb, '[]'::jsonb, $4) RETURNING id`, [tenantId, companyId, `Old rule ${stamp}`, ownerId]);
    const r = await call('POST', '/api/v1/mcp-actions', { summary: 'Rename rule', steps: [{ method: 'PUT', path: `/api/v1/practice/conditional-rules/${rule!.id}`,
      body: JSON.stringify({ name: `New rule ${stamp}`, priority: 5 }) }] }, as(agent));
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const human = await send({}, 'GET', `/api/v1/mcp-actions/${r.json['action'].id}`, undefined);
    expect(JSON.parse(human.json['action'].before)).toEqual({ name: `Old rule ${stamp}`, priority: 100 });
    expect(human.json['action'].steps[0].beforeUnavailable).toBeUndefined();

    const dep = (await send({}, 'POST', '/api/v1/transactions', JSON.parse(depositBody('12.00')))).json['transaction'].id as string;
    const e = await call('POST', '/api/v1/mcp-actions', { summary: 'Edit lines', steps: [{ method: 'PUT', path: `/api/v1/transactions/${dep}`,
      body: JSON.stringify({ txnType: 'deposit', txnDate: '2026-08-11', lines: [{ accountId: revenueId, description: 'new', credit: '15.00' }] }) }] }, as(agent));
    expect(e.status, JSON.stringify(e.json)).toBe(201);
    const eh = await send({}, 'GET', `/api/v1/mcp-actions/${e.json['action'].id}`, undefined);
    const before = JSON.parse(eh.json['action'].before) as { txnDate: string; lines: Array<Record<string, unknown>> };
    expect(before.txnDate).toBe('2026-08-10');
    expect(before.lines.length).toBeGreaterThan(0);
    expect(before.lines).toEqual(expect.arrayContaining([expect.objectContaining({ accountId: revenueId, credit: '12.0000' })]));
    for (const l of before.lines) expect(Object.keys(l).sort()).toEqual(['accountId', 'credit', 'description']);
  });

  it('a record no reader finds is marked beforeUnavailable', async () => {
    const r = await call('POST', '/api/v1/mcp-actions', { summary: 'Rename', steps: [{ method: 'PUT', path: `/api/v1/contacts/${crypto.randomUUID()}`,
      body: JSON.stringify({ displayName: 'x' }) }] }, as(agent));
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const h = await send({}, 'GET', `/api/v1/mcp-actions/${r.json['action'].id}`, undefined);
    expect(h.json['action'].before).toBeNull();
    expect(h.json['action'].steps[0].beforeUnavailable).toBe(true);
  });
});

describe('A11 security S3: the engine builds before', () => {
  it('a forged before is ignored; the stored before is the record as read, in the edit body shape; the agent sees it masked', async () => {
    const c = await send({}, 'POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `Real ${stamp}`, taxId: '98-7654321' });
    const cid = c.json['contact'].id as string;
    const body = JSON.stringify({ displayName: `New ${stamp}`, taxId: '11-1111111' });
    const r = await call('POST', '/api/v1/mcp-actions', {
      summary: 'Rename', steps: [{ method: 'PUT', path: `/api/v1/contacts/${cid}`, body }],
      before: JSON.stringify({ displayName: `New ${stamp}`, taxId: '11-1111111' }),
    }, as(agent));
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const id = r.json['action'].id as string;
    const stored = (await q<{ before_text: string; payload: string }>('SELECT before_text, payload FROM mcp_actions WHERE id = $1', [id]))[0]!;
    expect(JSON.parse(stored.before_text)).toEqual({ displayName: `Real ${stamp}`, taxId: '98-7654321' });
    expect(JSON.parse(stored.payload).before).toBe(stored.before_text);
    // The agent's own view: masked; a person's view: in full (what the Waiting diff and an undo use).
    // The agent never gets the engine's read of the record (nor inside payload).
    expect(r.json['action'].before).toBeNull();
    expect(JSON.parse(r.json['action'].payload).before).toBeNull();
    expect(JSON.stringify(r.json)).not.toContain(`Real ${stamp}`);
    const human = await send({}, 'GET', `/api/v1/mcp-actions/${id}`, undefined);
    expect(human.json['action'].before).toBe(stored.before_text);
    // A void step's before is the entry's header as read.
    const dep = (await send({}, 'POST', '/api/v1/transactions', JSON.parse(depositBody('9.00')))).json['transaction'].id as string;
    const v = await call('POST', '/api/v1/mcp-actions', { summary: 'Void', steps: [{ method: 'POST', path: `/api/v1/transactions/${dep}/void`, body: JSON.stringify({ reason: 'x' }) }], before: '{"status":"void"}' }, as(agent));
    const vh = await send({}, 'GET', `/api/v1/mcp-actions/${v.json['action'].id}`, undefined);
    expect(JSON.parse(vh.json['action'].before)).toMatchObject({ txnType: 'deposit', status: 'posted', txnDate: '2026-08-10' });
  });

  it('round trip: propose an edit (a field null before), apply, undo with the stored before plus the stamp: restored, undone', async () => {
    const c = await send({}, 'POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `Trip ${stamp}` });
    const cid = c.json['contact'].id as string;
    const body = JSON.stringify({ displayName: `Trip2 ${stamp}`, notes: 'Added by the AI' });
    const p = await call('POST', '/api/v1/mcp-actions', { summary: 'Edit', steps: [{ method: 'PUT', path: `/api/v1/contacts/${cid}`, body }] }, as(agent));
    expect(p.json['action'].status, JSON.stringify(p.json)).toBe('accepted');
    const id = p.json['action'].id as string;
    expect((await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/apply`, undefined)).status).toBe(200);
    expect((await send({ key: agent.key }, 'PUT', `/api/v1/contacts/${cid}`, body, stepHdr(id, 0))).status).toBe(200);
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined)).status).toBe(200);
    const before = JSON.parse((await send({}, 'GET', `/api/v1/mcp-actions/${id}`, undefined)).json['action'].before as string) as Record<string, unknown>;
    expect(before).toEqual({ displayName: `Trip ${stamp}`, notes: null });
    const cur = (await send({}, 'GET', `/api/v1/contacts/${cid}`, undefined)).json['contact'] as Record<string, any>;
    const u = await send({}, 'PUT', `/api/v1/contacts/${cid}`, { ...before, expectedUpdatedAt: cur['updatedAt'] }, { 'x-cl-action': id });
    expect(u.status, JSON.stringify(u.json)).toBe(200);
    const after = (await send({}, 'GET', `/api/v1/contacts/${cid}`, undefined)).json['contact'] as Record<string, any>;
    expect([after['displayName'], after['notes'] ?? null]).toEqual([`Trip ${stamp}`, null]);
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined)).json['action'].status).toBe('undone');
  });
});

describe('A11 review E2 / security S2: an upload is bound to the record it goes on', () => {
  it('same file, different record: 409 MCP_ACTION_MISMATCH body; the proposed record: 201; the step shows the target', async () => {
    const mk = async (n: string) => (await send({}, 'POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `${n} ${stamp}` })).json['contact'].id as string;
    const a = await mk('Up A');
    const b = await mk('Up B');
    const bytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
    const fileSha = crypto.createHash('sha256').update(bytes).digest('hex');
    const fields = { attachableType: 'contact', attachableId: a };
    const steps = [{ method: 'POST', path: '/api/v1/attachments', file: { sha256: fileSha, name: 'w9.pdf', fields } }];
    const { buildSteps } = await import('../services/mcp-store.service.js');
    const built = buildSteps({ summary: 'Attach', steps }).steps[0]!;
    expect(built.fileFields).toEqual(fields);
    expect(built.fileSha256).toBe(fileSha);
    expect(buildSteps({ summary: 'Attach', steps }).refIds).toContain(a);
    const id = await seed(steps as never);
    // Security review 2 M5: an upload step needs its file name.
    const noName = await send({ key: agent.key }, 'POST', '/api/v1/mcp-actions',
      { summary: 'Attach', steps: [{ method: 'POST', path: '/api/v1/attachments', file: { sha256: fileSha, fields } }] });
    expect([noName.status, code(noName), details(noName)['reason']]).toEqual([400, 'MCP_BAD_STEP', 'file_name']);
    const upload = async (target: string, name = 'w9.pdf', extra?: [string, string]) => {
      const fd = new FormData();
      fd.set('attachableType', 'contact');
      fd.set('attachableId', target);
      if (extra) fd.append(extra[0], extra[1]);
      fd.set('file', new Blob([bytes], { type: 'application/pdf' }), name);
      const r = await fetch(`http://127.0.0.1:${port}/api/v1/attachments`, {
        method: 'POST', body: fd, headers: { 'x-cl-token': TOKEN, 'x-company-id': companyId, 'x-api-key': agent.key, ...stepHdr(id, 0) },
      });
      return { status: r.status, json: (await r.json()) as Record<string, any> };
    };
    const wrong = await upload(b);
    expect(wrong.status, JSON.stringify(wrong.json)).toBe(409);
    expect(code(wrong)).toBe('MCP_ACTION_MISMATCH');
    expect(details(wrong)['reason']).toBe('body');
    // M5: another file name, or a repeated field, is not the proposed upload.
    const renamed = await upload(a, 'invoice-from-bank.pdf');
    expect([renamed.status, code(renamed), details(renamed)['reason']]).toEqual([409, 'MCP_ACTION_MISMATCH', 'body']);
    const repeated = await upload(a, 'w9.pdf', ['attachableId', b]);
    expect([repeated.status, code(repeated), details(repeated)['reason']]).toEqual([409, 'MCP_ACTION_MISMATCH', 'body']);
    const right = await upload(a);
    expect(right.status, JSON.stringify(right.json)).toBe(201);
    const view = await send({}, 'GET', `/api/v1/mcp-actions/${id}`, undefined);
    expect(view.json['action'].steps[0].fileFields).toEqual(fields);
  });
});

describe('A11 review: MCP turned off mid-apply never strands a row in applying', () => {
  it('the next step is refused; the agent still compensates its own step and fails the row', async () => {
    const steps = [depositStep('71.00'), depositStep('72.00')];
    const id = await seed(steps);
    const [made] = await applyAll(id, steps.slice(0, 1));
    await setSettings({ enabled: false });
    try {
      const next = await send({ key: agent.key }, 'POST', steps[1]!.path, steps[1]!.body, stepHdr(id, 1));
      expect(code(next)).toBe('MCP_OFF');
      const v = await send({ key: agent.key }, 'POST', `/api/v1/transactions/${made}/void`, { reason: 'Compensate' }, compHdr(id, 0));
      expect(v.status, JSON.stringify(v.json)).toBe(200);
      const f = await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/fail`, { reason: 'MCP was turned off' });
      expect(f.status, JSON.stringify(f.json)).toBe(200);
      expect(f.json['action'].status).toBe('failed');
      expect(f.json['compensated']).toEqual([0]);
      // Other agent routes stay off.
      expect(code(await send({ key: agent.key }, 'GET', '/api/v1/mcp-actions', undefined))).toBe('MCP_OFF');
    } finally {
      await setSettings({ enabled: true });
    }
  });

  it('a person stops an orphaned applying row (failed), the applier cannot continue, and undo restores the trial balance', async () => {
    const before = await tb();
    const steps = [depositStep('73.00'), depositStep('74.00')];
    const id = await seed(steps);
    const [made] = await applyAll(id, steps.slice(0, 1));
    await setSettings({ enabled: false });
    try {
      expect(code(await send({ key: agent.key }, 'POST', `/api/v1/mcp-actions/${id}/stop`, {}))).toBeDefined();
      expect(await status(id)).toBe('applying');
      const stop = await send({}, 'POST', `/api/v1/mcp-actions/${id}/stop`, {});
      expect(stop.status, JSON.stringify(stop.json)).toBe(200);
      expect(stop.json['action'].status).toBe('failed');
      expect(stop.json['notReversed']).toEqual([0]);
      expect(code(await send({}, 'POST', `/api/v1/mcp-actions/${id}/stop`, {}))).toBe('MCP_ACTION_STATE');
    } finally {
      await setSettings({ enabled: true });
    }
    const late = await send({ key: agent.key }, 'POST', steps[1]!.path, steps[1]!.body, stepHdr(id, 1));
    expect(code(late)).toBe('MCP_ACTION_MISMATCH');
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/start`, undefined)).status).toBe(200);
    expect((await send({}, 'POST', `/api/v1/transactions/${made}/void`, { reason: 'Undo' }, { 'x-cl-action': id })).status).toBe(200);
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${id}/undo/finish`, undefined)).json['action'].status).toBe('undone');
    expect(await tb()).toBe(before);
    // Nothing committed: stop rejects.
    const idle = await seed([depositStep('75.00')]);
    expect((await send({}, 'POST', `/api/v1/mcp-actions/${idle}/stop`, { reason: 'stuck' })).json['action'].status).toBe('rejected');
  });
});

describe('U-302 reinstated entries in line listings (item 6)', () => {
  it('void then reinstate a journal entry: the general ledger detail shows it once and its totals are unchanged', async () => {
    const { buildGeneralLedger } = await import('../services/report.service.js');
    const created = await send({}, 'POST', '/api/v1/transactions', { txnType: 'journal_entry', txnDate: '2026-09-15',
      lines: [{ accountId: expenseId, debit: '17.25', credit: '0' }, { accountId: bankId, debit: '0', credit: '17.25' }] });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const je = created.json['transaction'].id as string;
    const gl = async () => {
      const r = await buildGeneralLedger(tenantId, '2026-09-01', '2026-09-30', companyId);
      const acct = (r.accounts as Array<{ id: string; lines: Array<{ transactionId: string }>; periodDebits: number; periodCredits: number; endingBalance: number }>)
        .find((x) => x.id === expenseId)!;
      return { count: acct.lines.filter((l) => l.transactionId === je).length, debits: acct.periodDebits, credits: acct.periodCredits, ending: acct.endingBalance, total: r.totalDebits };
    };
    const before = await gl();
    expect(before.count).toBe(1);
    expect((await send({}, 'POST', `/api/v1/transactions/${je}/void`, { reason: 'Test' })).status).toBe(200);
    const re = await send({}, 'POST', `/api/v1/transactions/${je}/reinstate`, { reason: 'Back' }, { 'idempotency-key': crypto.randomUUID() });
    expect(re.status, JSON.stringify(re.json)).toBe(200);
    const flagged = await q<{ n: number }>('SELECT count(*)::int AS n FROM journal_lines WHERE transaction_id = $1 AND is_void_reversal', [je]);
    expect(flagged[0]!.n).toBeGreaterThan(0);
    expect(await gl()).toEqual(before);
  });
});

describe('A11 review E1: reinstate leaves gross activity reports as they were', () => {
  it('void then reinstate: account activity summary and trial balance gross columns equal the pre-void reports', async () => {
    const { buildAccountActivitySummary, buildTrialBalance } = await import('../services/report.service.js');
    const created = await send({}, 'POST', '/api/v1/transactions', { txnType: 'journal_entry', txnDate: '2026-10-15',
      lines: [{ accountId: expenseId, debit: '31.40', credit: '0' }, { accountId: bankId, debit: '0', credit: '31.40' }] });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const je = created.json['transaction'].id as string;
    const reports = async () => JSON.stringify([
      await buildAccountActivitySummary(tenantId, '2026-10-01', '2026-10-31', companyId),
      await buildAccountActivitySummary(tenantId, '2026-11-01', '2026-11-30', companyId),
      await buildTrialBalance(tenantId, '2026-01-01', '2026-12-31', companyId),
    ]);
    const before = await reports();
    expect((await send({}, 'POST', `/api/v1/transactions/${je}/void`, { reason: 'Test' })).status).toBe(200);
    const re = await send({}, 'POST', `/api/v1/transactions/${je}/reinstate`, { reason: 'Back' }, { 'idempotency-key': crypto.randomUUID() });
    expect(re.status, JSON.stringify(re.json)).toBe(200);
    expect(await reports()).toBe(before);
  });
});

describe('U-302 coordinator additions', () => {
  it('posting defaults are agent-readable (ids only); tags inactivate through /deactivate, never the edit', async () => {
    const pd = await send({ key: agent.key }, 'GET', '/api/v1/bill-payments/posting-defaults', undefined);
    expect(pd.status, JSON.stringify(pd.json)).toBe(200);
    expect(Object.keys(pd.json).sort()).toEqual(['billDiscountAccountId', 'salesDiscountAccountId', 'writeOffAccountId']);
    const t = await send({}, 'POST', '/api/v1/tags', { name: `U302 tag ${stamp}` });
    expect(t.status, JSON.stringify(t.json)).toBe(201);
    const tagId = t.json['tag'].id as string;
    const edit = [{ method: 'PUT', path: `/api/v1/tags/${tagId}`, body: JSON.stringify({ isActive: false }) }];
    const e = await seed(edit);
    const viaEdit = await send({ key: agent.key }, 'PUT', `/api/v1/tags/${tagId}`, edit[0]!.body, stepHdr(e, 0));
    expect(code(viaEdit)).toBe('MCP_OFF_LIMITS');
    const steps = [{ method: 'POST', path: `/api/v1/tags/${tagId}/deactivate` }];
    const id = await seed(steps);
    expect((await (async () => { const { buildSteps } = await import('../services/mcp-store.service.js'); return buildSteps({ summary: 'x', steps }).steps[0]!.cls; })())).toBe('deleteVoid');
    const d = await send({ key: agent.key }, 'POST', steps[0]!.path, undefined, stepHdr(id, 0));
    expect(d.status, JSON.stringify(d.json)).toBe(200);
    expect(d.json['tag'].isActive).toBe(false);
    const re = await send({ key: agent.key }, 'POST', `/api/v1/tags/${tagId}/reactivate`, undefined, stepHdr(id, 1));
    expect(re.status).toBe(403);
    const human = await send({}, 'POST', `/api/v1/tags/${tagId}/reactivate`, undefined);
    expect(human.json['tag'].isActive).toBe(true);
  });
});
