// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// U-300 B (mcp-step-ledger-v1, ClientLedger A11) over HTTP in desktop mode: an
// agent write without an approved change is 403 (S13); one that is not the
// next step exactly is 409; steps and their entity ids are written in the
// posting transaction, once under a race, never for a refused posting; the
// reconciliation preview and a bound start -> ticks -> finish; a person's
// X-CL-Supersedes save; every ledger rule records its step.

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

const TOKEN = 'mcpsteps_' + 'a'.repeat(40);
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-mcp-steps-'));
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
  const created = await ws.createWorkspaceWithOwner({ email: `u300b-owner-${stamp}@example.test`, displayName: 'Owner', password: 'owner password 1234' });
  workspaceId = created.workspaceTenantId;
  ownerId = created.userId;
  const { env } = await import('../config/env.js');
  const wsJwt = await desktopToken({ userId: ownerId, tenantId: workspaceId, role: 'owner', isSuperAdmin: true });
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/tenants`, {
    method: 'POST', headers: { 'x-cl-token': TOKEN, authorization: `Bearer ${wsJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `U300B Co ${stamp}`, businessType: 'default' }),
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

// ── U-300 B: the write binding and the step ledger ──────────────────

type Hdrs = Record<string, string>;
/** An agent request with extra headers and an exact body text (or none). */
async function send(a: { key: string }, method: string, p: string, bodyText: string | undefined, extra: Hdrs, ct = 'application/json'): Promise<Res> {
  const headers: Hdrs = { 'x-cl-token': TOKEN, 'x-company-id': companyId, 'x-api-key': a.key, ...extra };
  if (bodyText !== undefined) headers['content-type'] = ct;
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: bodyText });
  const t = r.headers.get('content-type') ?? '';
  return { status: r.status, json: t.includes('application/json') ? (await r.json()) as Record<string, any> : {} };
}
const hdr = (id: string, step: number): Hdrs => ({ 'x-cl-action': id, 'idempotency-key': `${id.replace(/-/g, '')}_${step}` });
const stepRows = (id: string) => q<{ step: number; entity_ids: string[]; entity_type: string | null }>(
  'SELECT step, entity_ids::text[] AS entity_ids, entity_type FROM mcp_action_steps WHERE action_id = $1 ORDER BY step', [id]);
const actionRow = async (id: string) => (await q<{ status: string; next_step: number }>('SELECT status, next_step FROM mcp_actions WHERE id = $1', [id]))[0]!;

let bankId = '';
let revenueId = '';
let expenseId = '';
let vendorId = '';
let seedMod: typeof import('./mcp.test-support.js');
let ag: { id: string; key: string };
const seed = (steps: Parameters<typeof seedMod.seedApplying>[2], status?: string) =>
  seedMod.seedApplying(dbm.db, { tenantId, companyId, connectionId: ag.id }, steps, status ? { status } : {});

describe('mcp-step-ledger-v1', () => {
  beforeAll(async () => {
    seedMod = await import('./mcp.test-support.js');
    ag = await mintAgent('Ledger');
    await setSettings({ ...ALL_ON, review: { create: true, edit: true, sendPrint: true } });
    bankId = (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND detail_type = 'bank' AND is_active ORDER BY account_number LIMIT 1`, [tenantId]))[0]!.id;
    revenueId = (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = 'revenue' AND is_active LIMIT 1`, [tenantId]))[0]!.id;
    expenseId = (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = 'expense' AND is_active LIMIT 1`, [tenantId]))[0]!.id;
    const v = await call('POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `Ledger Vendor ${stamp}` });
    vendorId = v.json['contact'].id;
  });

  it('is advertised; an agent write without an approved change is 403 MCP_NO_ACTION (S13)', async () => {
    const info = await call('GET', '/api/v1/desktop/info');
    expect(info.json['capabilities']).toEqual(expect.arrayContaining(['mcp-step-ledger-v1']));
    const body = JSON.stringify({ contactType: 'vendor', displayName: 'Nope' });
    const r = await send(ag, 'POST', '/api/v1/contacts', body, {});
    expect([r.status, code(r)]).toEqual([403, 'MCP_NO_ACTION']);
    // Reads need no action.
    expect((await send(ag, 'GET', '/api/v1/contacts', undefined, {})).status).toBe(200);
  });

  it('refuses anything that is not the next step exactly', async () => {
    const body = JSON.stringify({ contactType: 'vendor', displayName: `Exact ${stamp}` });
    const id = await seed([{ method: 'POST', path: '/api/v1/contacts', body }]);
    const other = await mintAgent('Other ledger');
    const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1', [tenantId]))[0]!.n;
    const cases: Array<[string, () => Promise<Res>, number, string | undefined]> = [
      ['body', () => send(ag, 'POST', '/api/v1/contacts', body.replace('Exact', 'Other'), hdr(id, 0)), 409, 'body'],
      ['spacing', () => send(ag, 'POST', '/api/v1/contacts', body.replace(',', ', '), hdr(id, 0)), 409, 'body'],
      ['key', () => send(ag, 'POST', '/api/v1/contacts', body, { 'x-cl-action': id, 'idempotency-key': crypto.randomUUID() }), 409, 'key'],
      ['step', () => send(ag, 'POST', '/api/v1/contacts', body, hdr(id, 1)), 409, 'step'],
      ['path', () => send(ag, 'POST', '/api/v1/items', JSON.stringify({ name: 'x', incomeAccountId: revenueId }), hdr(id, 0)), 409, 'path'],
      ['unknown', () => send(ag, 'POST', '/api/v1/contacts', body, hdr(crypto.randomUUID(), 0)), 409, 'not_found'],
      ['other connection', () => send(other, 'POST', '/api/v1/contacts', body, hdr(id, 0)), 409, 'not_found'],
      ['text', () => send(ag, 'POST', '/api/v1/contacts', body, hdr(id, 0), 'text/plain'), 415, undefined],
      ['supersede', () => send(ag, 'POST', '/api/v1/contacts', body, { ...hdr(id, 0), 'x-cl-supersedes': id }), 403, undefined],
    ];
    for (const [name, run, status, reason] of cases) {
      const r = await run();
      expect([r.status, reason === undefined ? undefined : details(r)['reason']], name).toEqual([status, reason]);
    }
    const waiting = await seed([{ method: 'POST', path: '/api/v1/contacts', body }], 'waiting');
    expect(details(await send(ag, 'POST', '/api/v1/contacts', body, hdr(waiting, 0)))['reason']).toBe('state');
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1', [tenantId]))[0]!.n).toBe(before);
    expect(await stepRows(id)).toEqual([]);
  });

  it('never applies a body that repeats a key, even one stored before the propose-time check (security review 2 SF2)', async () => {
    const good = JSON.stringify({ contactType: 'vendor', displayName: `Dup ${stamp}` });
    const id = await seed([{ method: 'POST', path: '/api/v1/contacts', body: good }]);
    // A row stored before the check: its body (and hash) repeat displayName.
    const dup = `{"contactType":"vendor","displayName":"Dup ${stamp}","displayName":"Other ${stamp}"}`;
    const dupSha = crypto.createHash('sha256').update(dup, 'utf8').digest('hex');
    await q(`UPDATE mcp_actions SET steps = jsonb_set(jsonb_set(steps, '{0,body}', to_jsonb($1::text)), '{0,bodySha256}', to_jsonb($2::text))
      WHERE id = $3`, [dup, dupSha, id]);
    const r = await send(ag, 'POST', '/api/v1/contacts', dup, hdr(id, 0));
    expect([r.status, code(r), details(r)['reason'], details(r)['detail']]).toEqual([409, 'MCP_ACTION_MISMATCH', 'body', 'body_dup_key']);
    expect(await stepRows(id)).toEqual([]);
  });

  it('propose -> accept -> apply -> steps: entity ids recorded in the posting transaction, {step:N} resolved, done (T3)', async () => {
    const create = JSON.stringify({ contactType: 'vendor', displayName: `Flow ${stamp}` });
    const edit = JSON.stringify({ displayName: `Flow ${stamp} Ltd` });
    const p = (await propose(ag, [{ method: 'POST', path: '/api/v1/contacts', body: create },
      { method: 'PUT', path: '/api/v1/contacts/{step:0}', body: edit }])).json['action'];
    expect(p.status).toBe('waiting');
    // Not yet accepted: refused.
    expect(details(await send(ag, 'POST', '/api/v1/contacts', create, hdr(p.id, 0)))['reason']).toBe('state');
    await call('POST', `/api/v1/mcp-actions/${p.id}/accept`, { payloadSha256: p.payloadSha256 });
    await call('POST', `/api/v1/mcp-actions/${p.id}/apply`, undefined, as(ag));
    const s0 = await send(ag, 'POST', '/api/v1/contacts', create, hdr(p.id, 0));
    expect(s0.status, JSON.stringify(s0.json)).toBe(201);
    const contactId = s0.json['contact'].id as string;
    expect(await stepRows(p.id)).toEqual([{ step: 0, entity_ids: [contactId], entity_type: 'contact' }]);
    expect(await actionRow(p.id)).toEqual({ status: 'applying', next_step: 1 });
    // A resend of a done step tells the bridge what it made (the step table outlives the 24 h key).
    const again = await send(ag, 'POST', '/api/v1/contacts', create, hdr(p.id, 0));
    expect([again.status, code(again), details(again)['entityIds']]).toEqual([409, 'MCP_STEP_DONE', [contactId]]);
    // Step 1 must name step 0's record.
    expect(details(await send(ag, 'PUT', `/api/v1/contacts/${vendorId}`, edit, hdr(p.id, 1)))['reason']).toBe('path');
    const s1 = await send(ag, 'PUT', `/api/v1/contacts/${contactId}`, edit, hdr(p.id, 1));
    expect(s1.status, JSON.stringify(s1.json)).toBe(200);
    expect(await actionRow(p.id)).toEqual({ status: 'done', next_step: 2 });
    const audit = await q<{ action_id: string | null; origin: string | null }>(
      `SELECT action_id, origin FROM audit_log WHERE tenant_id = $1 AND entity_type = 'contact' AND entity_id = $2`, [tenantId, contactId]);
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect(audit.every((r) => r.action_id === p.id && r.origin === `mcp:${ag.id}`)).toBe(true);
    const trail = await q<{ after_data: string }>(`SELECT after_data FROM audit_log WHERE entity_type = 'mcp_action' AND entity_id = $1 ORDER BY created_at, id`, [p.id]);
    expect(trail.map((t) => JSON.parse(t.after_data).status)).toEqual(['waiting', 'accepted', 'applying', 'done']);
  });

  it('two sends of one step at once post once (T6)', async () => {
    for (let i = 0; i < 5; i++) {
      const body = JSON.stringify({ txnType: 'deposit', txnDate: '2026-05-15', depositToAccountId: bankId, lines: [{ accountId: revenueId, amount: '12.34' }] });
      const id = await seed([{ method: 'POST', path: '/api/v1/transactions', body }]);
      const n0 = (await q<{ n: number }>('SELECT count(*)::int AS n FROM transactions WHERE tenant_id = $1', [tenantId]))[0]!.n;
      const rs = await Promise.all([send(ag, 'POST', '/api/v1/transactions', body, hdr(id, 0)), send(ag, 'POST', '/api/v1/transactions', body, hdr(id, 0))]);
      // One posts; the other is refused (409 in progress / step done) or replays the same posting.
      expect(rs.every((r) => r.status === 201 || r.status === 409), JSON.stringify(rs.map((r) => r.status))).toBe(true);
      const ids = new Set(rs.filter((r) => r.status === 201).map((r) => r.json['transaction'].id as string));
      expect(ids.size).toBe(1);
      expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM transactions WHERE tenant_id = $1', [tenantId]))[0]!.n).toBe(n0 + 1);
      expect((await stepRows(id)).length).toBe(1);
      expect((await actionRow(id)).status).toBe('done');
    }
  });

  it('a posting that is refused records no step; fail with nothing done goes back to Waiting (T15)', async () => {
    await q('UPDATE companies SET lock_date = $1 WHERE id = $2', ['2026-01-31', companyId]);
    try {
      const body = JSON.stringify({ txnType: 'deposit', txnDate: '2026-01-15', depositToAccountId: bankId, lines: [{ accountId: revenueId, amount: '5.00' }] });
      const id = await seed([{ method: 'POST', path: '/api/v1/transactions', body }]);
      const r = await send(ag, 'POST', '/api/v1/transactions', body, hdr(id, 0));
      expect([r.status, code(r)]).toEqual([423, 'TB_PERIOD_LOCKED']);
      expect(await stepRows(id)).toEqual([]);
      expect(await actionRow(id)).toEqual({ status: 'applying', next_step: 0 });
      const f = await call('POST', `/api/v1/mcp-actions/${id}/fail`, { reason: 'closed period' }, as(ag));
      expect(f.json['action'].status).toBe('waiting');
    } finally {
      await q('UPDATE companies SET lock_date = NULL WHERE id = $1', [companyId]);
    }
  });

  it('reconciliation: the preview, then start -> ticks (setIdem) -> finish, all bound (Q-A11j)', async () => {
    const dep = await call('POST', '/api/v1/transactions', { txnType: 'deposit', txnDate: '2026-06-10', depositToAccountId: bankId, lines: [{ accountId: revenueId, amount: '40.00' }] });
    expect(dep.status, JSON.stringify(dep.json)).toBe(201);
    const pv0 = await send(ag, 'GET', `/api/v1/banking/reconciliations/preview?accountId=${bankId}&statementDate=2026-06-30&statementEndingBalance=0.00`, undefined, {});
    expect(pv0.status, JSON.stringify(pv0.json)).toBe(200);
    const lines = pv0.json['preview'].lines as Array<{ journalLineId: string; amountExact: string }>;
    const ending = lines.reduce((s, l) => s + Math.round(Number(l.amountExact) * 100), Math.round(Number(pv0.json['preview'].beginningBalanceExact) * 100));
    const endingText = (ending / 100).toFixed(2);
    const cleared = lines.map((l) => l.journalLineId);
    const pv = await send(ag, 'GET', `/api/v1/banking/reconciliations/preview?accountId=${bankId}&statementDate=2026-06-30&statementEndingBalance=${endingText}&cleared=${cleared.join(',')}`, undefined, {});
    expect(pv.json['preview'].differenceExact).toBe('0.0000');
    expect(await q('SELECT 1 FROM reconciliations WHERE tenant_id = $1 AND account_id = $2', [tenantId, bankId])).toEqual([]);

    const start = JSON.stringify({ accountId: bankId, statementDate: '2026-06-30', statementEndingBalance: endingText });
    const ticks = JSON.stringify({ lines: cleared.map((journalLineId) => ({ journalLineId, isCleared: true })) });
    const id = await seed([
      { method: 'POST', path: '/api/v1/banking/reconciliations', body: start },
      { method: 'PUT', path: '/api/v1/banking/reconciliations/{step:0}/lines', body: ticks },
      { method: 'POST', path: '/api/v1/banking/reconciliations/{step:0}/complete' },
    ]);
    const r0 = await send(ag, 'POST', '/api/v1/banking/reconciliations', start, hdr(id, 0));
    expect(r0.status, JSON.stringify(r0.json)).toBe(201);
    const reconId = r0.json['reconciliation'].id as string;
    const r1 = await send(ag, 'PUT', `/api/v1/banking/reconciliations/${reconId}/lines`, ticks, hdr(id, 1));
    expect(r1.status, JSON.stringify(r1.json)).toBe(200);
    // setIdem steps are recorded after their 2xx.
    await vi.waitFor(async () => expect((await actionRow(id)).next_step).toBe(2));
    const r2 = await send(ag, 'POST', `/api/v1/banking/reconciliations/${reconId}/complete`, undefined, hdr(id, 2));
    expect(r2.status, JSON.stringify(r2.json)).toBe(200);
    expect(await actionRow(id)).toEqual({ status: 'done', next_step: 3 });
    const rows = await stepRows(id);
    expect(rows.map((r) => r.step)).toEqual([0, 1, 2]);
    expect(rows[0]!.entity_ids).toEqual([reconId]);
    expect(rows[2]!.entity_ids[0]).toBe(reconId);
  });

  it('mcp-classes-v2 (Q-334): starting a reconciliation is Edit; one that enters a service charge or interest is Create', async () => {
    const info = await call('GET', '/api/v1/desktop/info');
    expect(info.json['capabilities']).toEqual(expect.arrayContaining(['mcp-classes-v2']));
    const plain = JSON.stringify({ accountId: bankId, statementDate: '2026-07-31', statementEndingBalance: '0.00' });
    const charged = JSON.stringify({ accountId: bankId, statementDate: '2026-07-31', statementEndingBalance: '0.00',
      serviceCharge: { amount: '5.00', date: '2026-07-31', accountId: expenseId } });
    const interest = JSON.stringify({ accountId: bankId, statementDate: '2026-07-31', statementEndingBalance: '0.00',
      serviceCharge: null, interest: { amount: '1.00', date: '2026-07-31', accountId: revenueId } });
    const step = (body: string) => ({ method: 'POST', path: '/api/v1/banking/reconciliations', body });
    // A proposal's classes (what the switches and Require review act on) follow the body.
    const classesOf = async (body: string) => {
      const p = await propose(ag, [step(body)], 'Reconcile');
      expect(p.status, JSON.stringify(p.json)).toBe(201);
      await call('POST', `/api/v1/mcp-actions/${p.json['action'].id}/reject`, { reason: 'test' });
      return p.json['action'].classes as string[];
    };
    expect(await classesOf(plain)).toEqual(['edit']);
    expect(await classesOf(charged)).toEqual(['create']);
    expect(await classesOf(interest)).toEqual(['create']);
    // The gate: Create off, Edit on. A start with charges is refused; one without starts.
    await setSettings({ ...ALL_ON, create: false, review: { create: false, edit: false, sendPrint: false } });
    try {
      for (const body of [charged, interest]) {
        const id = await seed([step(body)]);
        const r = await send(ag, 'POST', '/api/v1/banking/reconciliations', body, hdr(id, 0));
        expect([r.status, code(r), details(r)['class']], JSON.stringify(r.json)).toEqual([403, 'MCP_OFF', 'create']);
      }
      expect(await q('SELECT 1 FROM reconciliations WHERE tenant_id = $1 AND account_id = $2 AND status = $3', [tenantId, bankId, 'in_progress'])).toEqual([]);
      const id = await seed([step(plain)]);
      const r = await send(ag, 'POST', '/api/v1/banking/reconciliations', plain, hdr(id, 0));
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      const cancel = await call('POST', `/api/v1/banking/reconciliations/${r.json['reconciliation'].id}/cancel`, {});
      expect(cancel.status, JSON.stringify(cancel.json)).toBe(200);
    } finally {
      await setSettings({ ...ALL_ON, review: { create: true, edit: true, sendPrint: true } });
    }
  });

  it('a person\'s save with X-CL-Supersedes flips their claim in the posting transaction', async () => {
    const p = (await propose(ag, [contactStep()])).json['action'];
    await call('POST', `/api/v1/mcp-actions/${p.id}/claim`);
    const save = (name: string) => fetch(`http://127.0.0.1:${port}/api/v1/contacts`, {
      method: 'POST',
      headers: { 'x-cl-token': TOKEN, 'x-company-id': companyId, authorization: `Bearer ${ownerJwt}`, 'content-type': 'application/json', 'x-cl-supersedes': p.id },
      body: JSON.stringify({ contactType: 'vendor', displayName: name }),
    });
    const first = await save(`Superseding ${stamp}`);
    expect(first.status).toBe(201);
    expect((await actionRow(p.id)).status).toBe('superseded');
    const n0 = (await q<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1', [tenantId]))[0]!.n;
    const second = await save(`Superseding again ${stamp}`);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe('MCP_SUPERSEDE_LOST');
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1', [tenantId]))[0]!.n).toBe(n0);
  });
});

// ── U-301 (txn-reinstate-v1): reinstate a voided or deleted transaction ──

describe('txn-reinstate-v1', () => {
  let rbank = '';
  let customerId = '';
  const ids: string[] = [];
  const reinstate = (id: string, body: Record<string, unknown> = {}, extra: Hdrs = {}) => fetch(`http://127.0.0.1:${port}/api/v1/transactions/${id}/reinstate`, {
    method: 'POST', headers: { 'x-cl-token': TOKEN, 'x-company-id': companyId, authorization: `Bearer ${ownerJwt}`, 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, replayed: r.headers.get('idempotent-replayed'), json: (await r.json()) as Record<string, any> }));
  const voidIt = async (id: string) => {
    const r = await call('POST', `/api/v1/transactions/${id}/void`, { reason: 'Test void' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
  };
  const made = async (r: Promise<Res>, pick: (j: Record<string, any>) => string): Promise<string> => {
    const res = await r;
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
    const id = pick(res.json);
    ids.push(id);
    return id;
  };
  const je = (date = '2026-07-01', amount = '10.00') => made(call('POST', '/api/v1/transactions', { txnType: 'journal_entry', txnDate: date,
    lines: [{ accountId: expenseId, debit: amount, credit: '0' }, { accountId: rbank, debit: '0', credit: amount }] }), (j) => j['transaction'].id);
  const deposit = (amount = '25.00') => made(call('POST', '/api/v1/transactions', { txnType: 'deposit', txnDate: '2026-07-03', depositToAccountId: rbank,
    lines: [{ accountId: revenueId, amount }] }), (j) => j['transaction'].id);

  /** Trial balance (each account's balance and its posted-line sum), documents, the register and the worksheet. */
  async function books() {
    const tb = await q(`SELECT a.id, a.balance::text AS balance, COALESCE((SELECT SUM(jl.debit - jl.credit) FROM journal_lines jl
        JOIN transactions t ON t.id = jl.transaction_id WHERE jl.account_id = a.id AND t.status = 'posted'), 0)::text AS lines
      FROM accounts a WHERE a.tenant_id = $1 ORDER BY a.id`, [tenantId]);
    const docs = await q(`SELECT id, status, balance_due::text, bill_status, invoice_status, print_status, amount_paid::text, credits_applied::text
      FROM transactions WHERE tenant_id = $1 ORDER BY id`, [tenantId]);
    const reg = await call('GET', `/api/v1/accounts/${rbank}/register?startDate=2026-01-01&endDate=2026-12-31`);
    expect(reg.status, JSON.stringify(reg.json)).toBe(200);
    const pv = await call('GET', `/api/v1/banking/reconciliations/preview?accountId=${rbank}&statementDate=2026-12-31&statementEndingBalance=0.00&includeLaterLines=true`);
    expect(pv.status, JSON.stringify(pv.json)).toBe(200);
    return {
      tb, docs, ending: reg.json['endingBalance'],
      register: (reg.json['lines'] as Array<Record<string, unknown>>).map((l) => [l['lineId'], l['transactionId'], l['payment'], l['deposit'], l['runningBalance'], l['status'], l['hasSplits']]),
      worksheet: (pv.json['preview'].lines as Array<Record<string, unknown>>).map((l) => [l['journalLineId'], l['amountExact']]).sort(),
      cleared: pv.json['preview'].clearedBalanceExact,
    };
  }
  async function roundTrip(id: string) {
    const before = await books();
    await voidIt(id);
    expect(await books()).not.toEqual(before);
    const r = await reinstate(id, { reason: 'Put back' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['transaction'].status).toBe('posted');
    expect(await books()).toEqual(before);
  }

  beforeAll(async () => {
    rbank = (await call('POST', '/api/v1/accounts', { name: `Reinstate bank ${stamp}`, accountType: 'asset', detailType: 'bank' })).json['account'].id;
    customerId = (await call('POST', '/api/v1/contacts', { contactType: 'customer', displayName: `Reinstate client ${stamp}` })).json['contact'].id;
  });

  it('is advertised; reinstate-support lists the types never reinstated', async () => {
    const info = await call('GET', '/api/v1/desktop/info');
    expect(info.json['capabilities']).toEqual(expect.arrayContaining(['txn-reinstate-v1']));
    expect((await call('GET', '/api/v1/mcp-settings')).json['settings'].deleteVoidAvailable).toBe(true);
    const s = await call('GET', '/api/v1/transactions/reinstate-support');
    expect(s.json['unsupportedTypes'].map((t: { txnType: string }) => t.txnType)).toEqual(
      ['aje', 'bad_debt_recovery', 'customer_refund', 'daily_sales', 'inventory_adjustment', 'returned_payment', 'sales_tax_payment']);
    expect(s.json['conditions'].map((c: { code: string }) => c.code)).toEqual(expect.arrayContaining(['REINSTATE_LINKED', 'REINSTATE_TAX_PAID']));
  });

  it('journal entry: void -> reinstate -> void -> reinstate, the books identical each time', async () => {
    const id = await je();
    await roundTrip(id);
    await roundTrip(id);
    // Each cycle: the own lines stay; flagged lines net to zero by account.
    const lines = await q<{ n: number; flagged: number }>(`SELECT count(*) FILTER (WHERE NOT is_void_reversal)::int AS n,
      count(*) FILTER (WHERE is_void_reversal)::int AS flagged FROM journal_lines WHERE transaction_id = $1`, [id]);
    expect(lines[0]).toEqual({ n: 2, flagged: 8 });
    const audit = await q<{ after_data: unknown }>(`SELECT after_data FROM audit_log WHERE entity_type = 'transaction' AND entity_id = $1 AND action = 'update'`, [id]);
    expect(audit.length).toBe(2);
  });

  it('check (queued), deposit, bill and invoice round-trip', async () => {
    const check = await made(call('POST', '/api/v1/checks', { bankAccountId: rbank, payeeNameOnCheck: 'Queue Co', txnDate: '2026-07-02', amount: '7.00',
      printLater: true, lines: [{ accountId: expenseId, amount: '7.00' }] }), (j) => (j['check'] ?? j['transaction']).id);
    await roundTrip(check);
    expect((await q<{ print_status: string }>('SELECT print_status FROM transactions WHERE id = $1', [check]))[0]!.print_status).toBe('queue');
    await roundTrip(await deposit());
    await roundTrip(await made(call('POST', '/api/v1/bills', { txnDate: '2026-07-04', contactId: vendorId, lines: [{ accountId: expenseId, amount: '20.00' }] }),
      (j) => (j['bill'] ?? j['transaction']).id));
    await roundTrip(await made(call('POST', '/api/v1/invoices', { contactId: customerId, txnDate: '2026-07-05',
      lines: [{ accountId: revenueId, description: 'Work', quantity: '1', unitPrice: '50.00' }] }), (j) => (j['invoice'] ?? j['transaction']).id));
  });

  it('bill payment: its applications come back; a bill paid since refuses REINSTATE_LINKED', async () => {
    const bill = await made(call('POST', '/api/v1/bills', { txnDate: '2026-07-06', contactId: vendorId, lines: [{ accountId: expenseId, amount: '30.00' }] }),
      (j) => (j['bill'] ?? j['transaction']).id);
    const pay = async (amount: string) => {
      const r = await call('POST', '/api/v1/bill-payments', { bankAccountId: rbank, txnDate: '2026-07-07', method: 'check', printLater: true, bills: [{ billId: bill, amount }] });
      expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
      return (await q<{ id: string }>(`SELECT payment_id AS id FROM bill_payment_applications WHERE bill_id = $1 ORDER BY created_at DESC LIMIT 1`, [bill]))[0]!.id;
    };
    const p1 = await pay('30.00');
    await roundTrip(p1);
    await voidIt(p1);
    await pay('30.00');
    const r = await reinstate(p1);
    expect([r.status, r.json['error']?.code, r.json['error']?.details?.reason]).toEqual([409, 'REINSTATE_LINKED', 'applications']);
  });

  it('a voided customer payment that paid an invoice refuses REINSTATE_LINKED; a deleted deposit comes back', async () => {
    const inv = await made(call('POST', '/api/v1/invoices', { contactId: customerId, txnDate: '2026-07-08',
      lines: [{ accountId: revenueId, description: 'Work', quantity: '1', unitPrice: '40.00' }] }), (j) => (j['invoice'] ?? j['transaction']).id);
    const p = await call('POST', '/api/v1/payments/receive', { customerId, date: '2026-07-09', amount: '40.00', depositTo: rbank, applications: [{ invoiceId: inv, amount: '40.00' }] });
    expect(p.status, JSON.stringify(p.json)).toBeLessThan(300);
    const pid = p.json['payment'].id as string;
    await voidIt(pid);
    const r = await reinstate(pid);
    expect([r.status, r.json['error']?.code, r.json['error']?.details?.reason]).toEqual([409, 'REINSTATE_LINKED', 'applications']);

    const dep = await deposit('12.00');
    const before = await books();
    const del = await call('DELETE', `/api/v1/transactions/${dep}`);
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    const back = await reinstate(dep);
    expect(back.status, JSON.stringify(back.json)).toBe(200);
    expect(await books()).toEqual(before);
  });

  it('refuses by name: UNSUPPORTED, CONFLICT, NUMBER_TAKEN, TAX_PAID, not removed', async () => {
    const err = (r: { json: Record<string, any> }) => [r.json['error']?.code, r.json['error']?.details?.reason];
    const live = await je('2026-07-10');
    expect(err(await reinstate(live))).toEqual(['REINSTATE_CONFLICT', 'not_removed']);

    const typed = await je('2026-07-11');
    await voidIt(typed);
    await q(`UPDATE transactions SET txn_type = 'customer_refund' WHERE id = $1`, [typed]);
    expect(err(await reinstate(typed))).toEqual(['REINSTATE_UNSUPPORTED', 'type']);
    await q(`UPDATE transactions SET txn_type = 'journal_entry' WHERE id = $1`, [typed]);

    const changed = await je('2026-07-12');
    await voidIt(changed);
    await q(`UPDATE journal_lines SET debit = debit + 1 WHERE transaction_id = $1 AND NOT is_void_reversal AND debit > 0`, [changed]);
    expect(err(await reinstate(changed))).toEqual(['REINSTATE_CONFLICT', 'changed']);

    const check = (n: number) => made(call('POST', '/api/v1/checks', { bankAccountId: rbank, payeeNameOnCheck: 'Number Co', txnDate: '2026-07-13', amount: '3.00',
      printLater: false, checkNumber: n, lines: [{ accountId: expenseId, amount: '3.00' }] }), (j) => (j['check'] ?? j['transaction']).id);
    const n = 70000 + Math.floor(Math.random() * 9999);
    const first = await check(n);
    expect((await call('DELETE', `/api/v1/transactions/${first}`)).status).toBe(200);
    await check(n);
    expect(err(await reinstate(first))[0]).toBe('REINSTATE_NUMBER_TAKEN');

    const taxed = await deposit('9.00');
    const filer = await deposit('1.00');
    await voidIt(taxed);
    await q(`INSERT INTO transaction_tax_lines (tenant_id, company_id, transaction_id, kind, event_date, tax) VALUES ($1, $2, $3, 'sale', '2026-07-03', '0.50')`, [tenantId, companyId, taxed]);
    await q(`INSERT INTO sales_tax_payments (transaction_id, tenant_id, company_id, agency_id, through_date, method) VALUES ($1, $2, $3, $4, '2026-09-30', 'electronic')`,
      [filer, tenantId, companyId, crypto.randomUUID()]);
    try {
      expect(err(await reinstate(taxed))).toEqual(['REINSTATE_TAX_PAID', 'tax_paid']);
    } finally {
      await q('DELETE FROM sales_tax_payments WHERE transaction_id = $1', [filer]);
      await q('DELETE FROM transaction_tax_lines WHERE transaction_id = $1', [taxed]);
    }
  });

  it('idempotent replay, closed period, agents refused', async () => {
    const id = await je('2026-07-14');
    await voidIt(id);
    const key = { 'idempotency-key': crypto.randomUUID() };
    const a = await reinstate(id, {}, key);
    const b = await reinstate(id, {}, key);
    expect([a.status, b.status, b.replayed]).toEqual([200, 200, 'true']);
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM journal_lines WHERE transaction_id = $1', [id]))[0]!.n).toBe(6);

    const old = await je('2026-01-10');
    await voidIt(old);
    await q('UPDATE companies SET lock_date = $1 WHERE id = $2', ['2026-01-31', companyId]);
    try {
      const r = await reinstate(old);
      expect([r.status, r.json['error']?.code]).toEqual([423, 'TB_PERIOD_LOCKED']);
      expect((await q<{ status: string }>('SELECT status FROM transactions WHERE id = $1', [old]))[0]!.status).toBe('void');
    } finally {
      await q('UPDATE companies SET lock_date = NULL WHERE id = $1', [companyId]);
    }

    const r = await send(ag, 'POST', `/api/v1/transactions/${old}/reinstate`, '{}', {});
    expect([r.status, code(r)]).toEqual([403, 'MCP_OFF_LIMITS']);
  });

  // Delete/Void rules as an agent, now that they are allowed: each answers 2xx and leaves its step row.
  it('Delete/Void rules run as an agent and record their steps', async () => {
    await setSettings({ ...ALL_ON, deleteVoid: true, review: { create: true, edit: true, deleteVoid: true, sendPrint: true } });
    const voidBody = JSON.stringify({ reason: 'Agent void' });
    const bill = () => made(call('POST', '/api/v1/bills', { txnDate: '2026-07-15', contactId: vendorId, lines: [{ accountId: expenseId, amount: '5.00' }] }),
      (j) => (j['bill'] ?? j['transaction']).id);
    const inv = () => made(call('POST', '/api/v1/invoices', { contactId: customerId, txnDate: '2026-07-15',
      lines: [{ accountId: revenueId, description: 'Work', quantity: '1', unitPrice: '5.00' }] }), (j) => (j['invoice'] ?? j['transaction']).id);
    const credit = () => made(call('POST', '/api/v1/vendor-credits', { txnDate: '2026-07-15', contactId: vendorId, lines: [{ accountId: expenseId, amount: '2.00' }] }),
      (j) => (j['vendorCredit'] ?? j['credit'] ?? j['transaction']).id);
    const billPay = async () => {
      const b = await bill();
      const r = await call('POST', '/api/v1/bill-payments', { bankAccountId: rbank, txnDate: '2026-07-15', method: 'check', printLater: true, bills: [{ billId: b, amount: '5.00' }] });
      expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
      return (await q<{ id: string }>('SELECT payment_id AS id FROM bill_payment_applications WHERE bill_id = $1', [b]))[0]!.id;
    };
    const custPay = async () => (await call('POST', '/api/v1/payments/receive', { customerId, date: '2026-07-15', amount: '4.00', depositTo: rbank, applications: [] })).json['payment'].id as string;
    const contact = async () => (await call('POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `Gone ${crypto.randomUUID().slice(0, 6)}` })).json['contact'].id as string;
    const item = async () => (await call('POST', '/api/v1/items', { name: `Gone ${crypto.randomUUID().slice(0, 6)}`, incomeAccountId: revenueId, unitPrice: '1.00' })).json['item'].id as string;
    const account = async () => (await call('POST', '/api/v1/accounts', { name: `Gone ${crypto.randomUUID().slice(0, 6)}`, accountType: 'expense' })).json['account'].id as string;
    const cases: Array<[string, string, () => Promise<string>, (id: string) => string, string | undefined]> = [
      ['POST', 'ledger', () => je('2026-07-15'), (id) => `/api/v1/transactions/${id}/void`, voidBody],
      ['DELETE', 'ledger', () => deposit('2.00'), (id) => `/api/v1/transactions/${id}`, undefined],
      ['POST', 'ledger', bill, (id) => `/api/v1/bills/${id}/void`, voidBody],
      ['POST', 'ledger', billPay, (id) => `/api/v1/bill-payments/${id}/void`, voidBody],
      ['POST', 'ledger', credit, (id) => `/api/v1/vendor-credits/${id}/void`, voidBody],
      ['POST', 'ledger', inv, (id) => `/api/v1/invoices/${id}/void`, voidBody],
      ['POST', 'ledger', custPay, (id) => `/api/v1/payments/${id}/void`, voidBody],
      ['DELETE', 'setIdem', contact, (id) => `/api/v1/contacts/${id}`, undefined],
      ['DELETE', 'setIdem', item, (id) => `/api/v1/items/${id}`, undefined],
      ['DELETE', 'setIdem', account, (id) => `/api/v1/accounts/${id}`, undefined],
    ];
    for (const [method, kind, make, pathOf, body] of cases) {
      const p = pathOf(await make());
      const id = await seed([{ method, path: p, body: body ?? null }]);
      const r = await send(ag, method, p, body, hdr(id, 0));
      expect(r.status, `${method} ${p} ${JSON.stringify(r.json)}`).toBeLessThan(300);
      await vi.waitFor(async () => expect((await actionRow(id)).status, p).toBe('done'));
      const rows = await stepRows(id);
      expect(rows.length, p).toBe(1);
      if (kind === 'ledger') expect(rows[0]!.entity_ids.length, p).toBeGreaterThan(0);
    }
    await setSettings({ deleteVoid: false });
  });
});

// ── Every `ledger` rule records its step ─────────────────────────────

describe('every ledger rule records a step', () => {
  it('statically: every ledger rule takes an Idempotency-Key (the upload is keyed by its multipart step)', async () => {
    const { MCP_AGENT_RULES } = await import('../desktop/route-classes.js');
    const spec = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../../../openapi.json', import.meta.url)), 'utf8')) as { paths: Record<string, Record<string, Record<string, unknown>>> };
    const missing: string[] = [];
    for (const [pattern, , step] of MCP_AGENT_RULES) {
      if (step !== 'ledger') continue;
      const [m, p] = pattern.split(' ') as [string, string];
      const op = spec.paths[p]?.[m.toLowerCase()];
      expect(op, pattern).toBeTruthy();
      if (!op!['x-idempotency'] && pattern !== 'POST /api/v1/attachments') missing.push(pattern);
    }
    expect(missing).toEqual([]);
  });

  // Records made by a person for the edit cases (created once, on first use).
  const fx: Record<string, string> = {};
  const once = async (k: string, make: () => Promise<string>): Promise<string> => (fx[k] ??= await make());
  const made = async (r: Promise<Res>, pick: (j: Record<string, any>) => string): Promise<string> => {
    const res = await r;
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
    return pick(res.json);
  };
  const u6 = () => crypto.randomUUID().slice(0, 6);
  const itemId = () => once('item', () => made(call('POST', '/api/v1/items', { name: `Edit item ${u6()}`, incomeAccountId: revenueId, unitPrice: '10.00' }), (j) => j['item'].id));
  const levelId = () => once('level', () => made(call('POST', '/api/v1/price-levels', { name: `Edit level ${u6()}`, percent: '2' }), (j) => j['priceLevel'].id));
  const unitSetId = () => once('unitSet', () => made(call('POST', '/api/v1/unit-sets', { name: `Edit set ${u6()}`, baseUnitName: 'each', units: [] }), (j) => j['unitSet'].id));
  const tagId = () => once('tag', () => made(call('POST', '/api/v1/tags', { name: `Edit tag ${u6()}` }), (j) => j['tag'].id));
  const depositId = () => once('deposit', () => made(call('POST', '/api/v1/transactions', { txnType: 'deposit', txnDate: '2026-05-20', depositToAccountId: bankId, lines: [{ accountId: revenueId, amount: '3.00' }] }), (j) => j['transaction'].id));
  const queuedCheckId = () => once('check', () => made(call('POST', '/api/v1/checks', { bankAccountId: bankId, payeeNameOnCheck: 'Memo Co', txnDate: '2026-05-21', amount: '4.00', printLater: true, lines: [{ accountId: expenseId, amount: '4.00' }] }), (j) => (j['check'] ?? j['transaction']).id));
  const templateId = () => once('template', () => made(call('POST', '/api/v1/daily-sales/templates', { name: `Edit template ${u6()}` }), (j) => j['template'].id));
  const salesEntryId = async () => once('entry', async () => made(call('POST', '/api/v1/daily-sales/entries', { templateId: await templateId(), businessDate: '2026-05-22' }), (j) => j['entry'].id));
  const ruleId = () => once('rule', () => made(call('POST', '/api/v1/practice/conditional-rules', {
    name: `Edit rule ${u6()}`, conditions: { type: 'group', op: 'AND', children: [{ type: 'leaf', field: 'descriptor', operator: 'contains', value: 'TEA' }] },
    actions: [{ type: 'set_account', accountId: expenseId }] }), (j) => j['id']));
  const draft = async (): Promise<{ id: string; updatedAt: string }> => {
    const id = crypto.randomUUID();
    await q(`INSERT INTO document_drafts (id, tenant_id, company_id, content_sha256, status) VALUES ($1, $2, $3, $4, 'new')`,
      [id, tenantId, companyId, crypto.randomBytes(32).toString('hex')]);
    const g = await call('GET', `/api/v1/document-drafts/${id}`);
    expect(g.status, JSON.stringify(g.json)).toBe(200);
    return { id, updatedAt: g.json['draft'].updatedAt };
  };

  // Run as an agent through a bound action: each answers 2xx and leaves its step row.
  const cases: Array<[string, () => Promise<{ path: string; body?: unknown }>]> = [
    ['POST /api/v1/accounts', async () => ({ path: '/api/v1/accounts', body: { name: `Supplies ${crypto.randomUUID().slice(0, 6)}`, accountType: 'expense' } })],
    ['PUT /api/v1/accounts/{id}', async () => ({ path: `/api/v1/accounts/${expenseId}`, body: { description: 'Edited' } })],
    ['POST /api/v1/contacts', async () => ({ path: '/api/v1/contacts', body: { contactType: 'customer', displayName: `Rivera ${crypto.randomUUID().slice(0, 6)}` } })],
    ['PUT /api/v1/contacts/{id}', async () => ({ path: `/api/v1/contacts/${vendorId}`, body: { notes: 'Edited' } })],
    ['POST /api/v1/items', async () => ({ path: '/api/v1/items', body: { name: `Install ${crypto.randomUUID().slice(0, 6)}`, incomeAccountId: revenueId, unitPrice: '95.00' } })],
    ['POST /api/v1/tags', async () => ({ path: '/api/v1/tags', body: { name: `Crew ${crypto.randomUUID().slice(0, 6)}` } })],
    ['POST /api/v1/price-levels', async () => ({ path: '/api/v1/price-levels', body: { name: `Level ${crypto.randomUUID().slice(0, 6)}`, percent: '5' } })],
    ['POST /api/v1/transactions', async () => ({ path: '/api/v1/transactions', body: { txnType: 'deposit', txnDate: '2026-05-01', depositToAccountId: bankId, lines: [{ accountId: revenueId, amount: '1.00' }] } })],
    ['POST /api/v1/checks', async () => ({ path: '/api/v1/checks', body: { bankAccountId: bankId, payeeNameOnCheck: 'Cosmos', txnDate: '2026-05-02', amount: '2.00', printLater: true, lines: [{ accountId: expenseId, amount: '2.00' }] } })],
    ['POST /api/v1/bills', async () => ({ path: '/api/v1/bills', body: { txnDate: '2026-05-03', contactId: vendorId, lines: [{ accountId: expenseId, amount: '3.00' }] } })],
    ['POST /api/v1/practice/conditional-rules', async () => ({ path: '/api/v1/practice/conditional-rules', body: {
      name: `Rule ${crypto.randomUUID().slice(0, 6)}`, conditions: { type: 'group', op: 'AND', children: [{ type: 'leaf', field: 'descriptor', operator: 'contains', value: 'COFFEE' }] },
      actions: [{ type: 'set_account', accountId: expenseId }] } })],
    // Edits (U-300 gap): each records its step in the edit's own transaction, with its Idempotency-Key claimed.
    ['PUT /api/v1/items/{id}', async () => ({ path: `/api/v1/items/${await itemId()}`, body: { description: `Edited ${u6()}` } })],
    ['PUT /api/v1/price-levels/{id}', async () => ({ path: `/api/v1/price-levels/${await levelId()}`, body: { percent: '3' } })],
    ['PUT /api/v1/unit-sets/{id}', async () => ({ path: `/api/v1/unit-sets/${await unitSetId()}`, body: { name: `Edited set ${u6()}` } })],
    ['PUT /api/v1/tags/{id}', async () => ({ path: `/api/v1/tags/${await tagId()}`, body: { description: `Edited ${u6()}` } })],
    ['PUT /api/v1/tags/transactions/{id}', async () => ({ path: `/api/v1/tags/transactions/${await depositId()}`, body: { tagIds: [await tagId()] } })],
    ['PATCH /api/v1/checks/{id}/memo', async () => ({ path: `/api/v1/checks/${await queuedCheckId()}/memo`, body: { printedMemo: `Memo ${u6()}` } })],
    ['POST /api/v1/daily-sales/entries', async () => ({ path: '/api/v1/daily-sales/entries', body: { templateId: await templateId(), businessDate: '2026-05-23' } })],
    ['PUT /api/v1/daily-sales/entries/{id}', async () => ({ path: `/api/v1/daily-sales/entries/${await salesEntryId()}`, body: { notes: `Edited ${u6()}` } })],
    ['PUT /api/v1/document-drafts/{id}', async () => {
      const d = await draft();
      return { path: `/api/v1/document-drafts/${d.id}`, body: { expectedUpdatedAt: d.updatedAt, status: 'ready', docReference: 'INV-9' } };
    }],
    ['PUT /api/v1/practice/conditional-rules/{id}', async () => ({ path: `/api/v1/practice/conditional-rules/${await ruleId()}`, body: { name: `Edited rule ${u6()}` } })],
  ];
  it.each(cases)('%s', async (pattern, build) => {
    const { __mcpStepDiagnostics } = await import('../services/mcp-step-ledger.js');
    const { __idempotencyDiagnostics } = await import('../services/idempotency.service.js');
    __mcpStepDiagnostics.unrecorded.length = 0;
    __idempotencyDiagnostics.unclaimed.length = 0;
    const [method] = pattern.split(' ') as [string];
    const { path: p, body } = await build();
    const text = body === undefined ? undefined : JSON.stringify(body);
    const id = await seed([{ method, path: p, body: text ?? null }]);
    const r = await send(ag, method, p, text, hdr(id, 0));
    expect(r.status, JSON.stringify(r.json)).toBeGreaterThanOrEqual(200);
    expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
    // Recorded in the posting transaction: done when the response arrives, with the record's id.
    expect((await actionRow(id)).status).toBe('done');
    const rows = await stepRows(id);
    expect(rows.length).toBe(1);
    expect(rows[0]!.entity_ids.length, pattern).toBeGreaterThan(0);
    expect(__mcpStepDiagnostics.unrecorded).toEqual([]);
    expect(__idempotencyDiagnostics.unclaimed).toEqual([]);
  });

  // A11 review E3: every `ledger` rule is either run above (here or in the Delete/Void test) or listed here
  // with why it is not yet; a new ledger rule fails this test until it is one or the other. These still rely on
  // claimIdempotency recording the step first (idempotency.routes.test.ts forbids unclaimed 2xx on keyed routes);
  // the watchResponse fallback would show as __mcpStepDiagnostics.unrecorded.
  const DELETE_VOID_RUN = [
    'POST /api/v1/transactions/{id}/void', 'DELETE /api/v1/transactions/{id}', 'POST /api/v1/bills/{id}/void',
    'POST /api/v1/bill-payments/{id}/void', 'POST /api/v1/vendor-credits/{id}/void', 'POST /api/v1/invoices/{id}/void',
    'POST /api/v1/payments/{id}/void',
  ];
  const NOT_YET: Record<string, string> = {
    ...Object.fromEntries(['PUT /api/v1/transactions/{id}', 'PUT /api/v1/checks/{id}', 'PUT /api/v1/bills/{id}', 'PUT /api/v1/vendor-credits/{id}',
      'PUT /api/v1/invoices/{id}', 'PUT /api/v1/payments/{id}', 'PUT /api/v1/credit-memos/{id}', 'PUT /api/v1/sales-receipts/{id}',
      'PUT /api/v1/inventory/adjustments/{id}'].map((p) => [p, 'form edit: needs the whole form body of an existing record (fixture not written yet)'])),
    ...Object.fromEntries(['POST /api/v1/bill-payments', 'POST /api/v1/vendor-credits', 'POST /api/v1/invoices', 'POST /api/v1/payments/receive',
      'POST /api/v1/credit-memos', 'POST /api/v1/customer-refunds', 'POST /api/v1/sales-receipts', 'POST /api/v1/payments/write-off-recoveries']
      .map((p) => [p, 'form create: run only as setup by a person here; agent fixture not written yet'])),
    ...Object.fromEntries(['agencies', 'codes', 'exemptions', 'items'].flatMap((l) => [`POST /api/v1/sales-tax/${l}`, `PUT /api/v1/sales-tax/${l}/{id}`])
      .map((p) => [p, 'sales tax list: needs agency/code setup fixtures'])),
    'POST /api/v1/sales-tax/payments': 'needs tax owed for a closed filing period',
    'POST /api/v1/unit-sets': 'unit set body fixture not written yet (PUT is run)',
    'POST /api/v1/inventory/adjustments': 'needs an inventory item with stock',
    'POST /api/v1/inventory/adjustments/{id}/void': 'needs an inventory adjustment (refused at propose: not reversible)',
    'DELETE /api/v1/inventory/adjustments/{id}': 'needs an inventory adjustment (refused at propose: not reversible)',
    'POST /api/v1/inventory/counts': 'needs an inventory item with stock',
    'POST /api/v1/finance-charges/assess': 'needs overdue invoices and finance charge settings',
    'POST /api/v1/daily-sales/entries/{id}/post': 'needs a complete daily sales draft (template lines and tenders)',
    'POST /api/v1/daily-sales/entries/{id}/void': 'needs a posted daily sales entry (refused at propose: not reversible)',
    'POST /api/v1/banking/feed/accept': 'needs imported bank feed rows',
    'POST /api/v1/banking/reconciliations': 'run in reconciliation tests as a person; agent fixture not written yet',
    'POST /api/v1/banking/reconciliations/{id}/complete': 'needs a balanced reconciliation',
    'POST /api/v1/document-drafts': 'needs an uploaded document',
    'POST /api/v1/document-drafts/{id}/convert': 'needs a ready draft with extracted fields',
    'POST /api/v1/bill-captures/{id}/enter': 'needs a bill capture',
    'POST /api/v1/attachments': 'multipart: run in mcp-undo.test.ts (A11 review E2)',
    'POST /api/v1/attachments/{id}/link': 'needs an unlinked attachment',
    'POST /api/v1/attachments/{id}/unlink': 'needs a linked attachment',
    'POST /api/v1/customer-statement-runs': 'needs customers with open balances',
    'PATCH /api/v1/transactions/{id}/dimensions': 'dimension edit (U-342): needs a posted document and its line ids (agent fixture not written yet; '
      + 'its closed-period 423 is in dimension-edit.routes.test.ts)',
  };
  it('every ledger rule is run as an agent above or listed with its reason (A11 review E3)', async () => {
    const { MCP_AGENT_RULES } = await import('../desktop/route-classes.js');
    const ledger = MCP_AGENT_RULES.filter(([, , k]) => k === 'ledger').map(([p]) => p);
    const run = new Set([...cases.map(([p]) => p), ...DELETE_VOID_RUN]);
    const missing = ledger.filter((p) => !run.has(p) && !(p in NOT_YET));
    expect(missing, 'ledger rules neither run nor listed').toEqual([]);
    const stale = Object.keys(NOT_YET).filter((p) => run.has(p) || !ledger.includes(p));
    expect(stale, 'listed but run, or no longer a ledger rule').toEqual([]);
  });

  it('a failed two-step daily-sales change: the agent deletes its own draft as compensation; nothing else may (A11 review)', async () => {
    const create = { method: 'POST', path: '/api/v1/daily-sales/entries', body: JSON.stringify({ templateId: await templateId(), businessDate: '2026-05-24' }) };
    const id = await seed([create, { method: 'POST', path: '/api/v1/daily-sales/entries/{step:0}/post', body: null }]);
    const r = await send(ag, 'POST', create.path, create.body, hdr(id, 0));
    expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
    const entry = (await stepRows(id))[0]!.entity_ids[0]!;
    const comp = { 'x-cl-action': id, 'idempotency-key': `${id.replace(/-/g, '')}_c0_0` };
    // Not as a plain agent write, and not by a person's undo.
    expect((await send(ag, 'DELETE', `/api/v1/daily-sales/entries/${entry}`, undefined, hdr(id, 1))).status).toBeGreaterThanOrEqual(400);
    const human = await fetch(`http://127.0.0.1:${port}/api/v1/daily-sales/entries/${entry}`, {
      method: 'DELETE', headers: { 'x-cl-token': TOKEN, 'x-company-id': companyId, authorization: `Bearer ${ownerJwt}`, 'x-cl-action': id },
    });
    expect(human.status).toBe(409);
    const del = await send(ag, 'DELETE', `/api/v1/daily-sales/entries/${entry}`, undefined, comp);
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM daily_sales_entries WHERE id = $1', [entry]))[0]!.n).toBe(0);
    const f = await send(ag, 'POST', `/api/v1/mcp-actions/${id}/fail`, JSON.stringify({ reason: 'post failed' }), {});
    expect(f.status, JSON.stringify(f.json)).toBe(200);
    expect(f.json['compensated']).toEqual([0]);
  });
});
