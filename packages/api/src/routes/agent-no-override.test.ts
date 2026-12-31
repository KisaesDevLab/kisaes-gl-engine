// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// U-298 (agent-no-override-v1, ClientLedger A11 T10) in desktop mode: an AI
// connection (agent principal, U-297) gets 423 for any date on or before the
// closing date, before the closing-password and staff-override branches:
// a correct password, a wrong one (423, not 403) and overrideConfirmed are
// all refused, nothing is audited as an override or a failed password, and
// the AJE exemption does not apply. A reconciliation whose statement date is
// on or before the closing date is 423 for the agent. People are unchanged.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { desktopToken } from '../desktop/session.test-support.js';
import { mcpAutoBind } from './mcp.test-support.js';
import bcrypt from 'bcrypt';

const TOKEN = 'agentnoovr_' + 'a'.repeat(40);
const PASSWORD = 'closing pw for u298';
const LOCK = '2026-01-31';
let dataDir = '';
let app: Express;
let server: http.Server;
let port = 0;
let workspaceId = '';
let ownerId = '';
let tenantId = '';
let companyId = '';
let ownerJwt = '';
let agent = { id: '', key: '' };
let bankId = '';
let revenueId = '';
const stamp = crypto.randomUUID().slice(0, 8);

type Db = typeof import('../db/index.js');
let dbm: Db;

type Res = { status: number; json: Record<string, any> };

async function call(method: string, p: string, body?: unknown, auth: { jwt?: string; key?: string } = { jwt: ownerJwt }): Promise<Res> {
  const headers: Record<string, string> = { 'x-cl-token': TOKEN, 'x-company-id': companyId };
  if (auth.key) headers['x-api-key'] = auth.key;
  else if (auth.jwt) headers['authorization'] = `Bearer ${auth.jwt}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  // U-300 B (mcp-step-ledger-v1): an agent write needs an applying action; each gets a one-step one.
  Object.assign(headers, await mcpAutoBind(dbm.db, auth.key, method, p, body === undefined ? undefined : JSON.stringify(body)));
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = r.headers.get('content-type') ?? '';
  return { status: r.status, json: ct.includes('application/json') ? (await r.json()) as Record<string, any> : {} };
}
const code = (r: Res): string | undefined => r.json['error']?.code ?? r.json['code'];
const asAgent = () => ({ key: agent.key });

async function q<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const { sql } = await import('drizzle-orm');
  const chunks = text.split(/\$(\d+)/);
  let query = sql.raw(chunks[0]!);
  for (let i = 1; i < chunks.length; i += 2) query = sql`${query}${params[Number(chunks[i]) - 1]}${sql.raw(chunks[i + 1]!)}`;
  return (await dbm.db.execute(query)).rows as T[];
}

const deposit = (txnDate: string, extra: Record<string, unknown> = {}) => ({
  txnType: 'deposit', txnDate, depositToAccountId: bankId, lines: [{ accountId: revenueId, amount: '10.00' }], ...extra,
});

async function setLock(withPassword: boolean): Promise<void> {
  const hash = withPassword ? await bcrypt.hash(PASSWORD, 4) : null;
  await q('UPDATE companies SET lock_date = $1, closing_password_hash = $2 WHERE id = $3', [LOCK, hash, companyId]);
}

async function agentAuditRows(entityType: string): Promise<number> {
  const rows = await q<{ n: string }>('SELECT count(*)::text AS n FROM audit_log WHERE tenant_id = $1 AND user_id = $2 AND entity_type = $3',
    [tenantId, agent.id, entityType]);
  return Number(rows[0]!.n);
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-agent-lock-'));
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
  const created = await ws.createWorkspaceWithOwner({ email: `u298-owner-${stamp}@example.test`, displayName: 'Owner', password: 'owner password 1234' });
  workspaceId = created.workspaceTenantId;
  ownerId = created.userId;
  const { env } = await import('../config/env.js');
  const wsJwt = await desktopToken({ userId: ownerId, tenantId: workspaceId, role: 'owner', isSuperAdmin: true });
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/tenants`, {
    method: 'POST', headers: { 'x-cl-token': TOKEN, authorization: `Bearer ${wsJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `U298 Co ${stamp}`, businessType: 'default' }),
  });
  expect(r.status).toBe(201);
  tenantId = ((await r.json()) as { id: string }).id;
  companyId = (await q<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1 LIMIT 1', [tenantId]))[0]!.id;
  ownerJwt = await desktopToken({ userId: ownerId, tenantId, role: 'owner', isSuperAdmin: true });
  bankId = (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND detail_type = 'bank' AND is_active ORDER BY account_number LIMIT 1`, [tenantId]))[0]!.id;
  revenueId = (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = 'revenue' AND is_active AND is_system IS NOT TRUE ORDER BY account_number LIMIT 1`, [tenantId]))[0]!.id;
  const m = await call('POST', '/api/v1/mcp-connections', { name: 'Claude', role: 'accountant' });
  expect(m.status, JSON.stringify(m.json)).toBe(201);
  agent = { id: m.json['connection'].id, key: m.json['apiKey'] };
  // U-300 (mcp-store-v1): MCP starts off; these tests run with every switch on and no review.
  const mcpOn = await call('PUT', '/api/v1/mcp-settings', { enabled: true, read: true, create: true, edit: true, sendPrint: true, review: { create: false, edit: false, deleteVoid: false, sendPrint: false } });
  expect(mcpOn.status, JSON.stringify(mcpOn.json)).toBe(200);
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
  for (const u of [agent.id, ownerId].filter(Boolean)) {
    await dbm.db.execute(sql`DELETE FROM api_keys WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM user_permissions WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM user_tenant_access WHERE user_id = ${u}`);
  }
  await dbm.db.execute(sql`DELETE FROM audit_log WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${workspaceId})`);
  await dbm.db.execute(sql`DELETE FROM users WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM tenants WHERE id = ${workspaceId}`);
  (await import('../desktop/workspace.js'))._resetWorkspaceCacheForTests();
  (await import('../desktop/profile.js'))._resetDesktopProfileForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('agent principals never open a closed period (U-298, T10)', () => {
  it('is advertised; an open date posts as usual', async () => {
    const info = await call('GET', '/api/v1/desktop/info');
    expect(info.json['capabilities']).toEqual(expect.arrayContaining(['agent-no-override-v1']));
    await setLock(true);
    const open = await call('POST', '/api/v1/transactions', deposit('2026-02-15'), asAgent());
    expect(open.status, JSON.stringify(open.json)).toBe(201);
  });

  it('with a closing-date password: correct and wrong passwords are both 423 for the agent; a person posts with it', async () => {
    await setLock(true);
    const plain = await call('POST', '/api/v1/transactions', deposit('2026-01-15'), asAgent());
    expect([plain.status, code(plain)]).toEqual([423, 'TB_PERIOD_LOCKED']);
    expect(plain.json['error']['details']).toMatchObject({ lockDate: LOCK, canOverride: false, closingPasswordRequired: false, agent: true });
    const right = await call('POST', '/api/v1/transactions', deposit('2026-01-15', { closingPassword: PASSWORD }), asAgent());
    expect([right.status, code(right)]).toEqual([423, 'TB_PERIOD_LOCKED']);
    const wrong = await call('POST', '/api/v1/transactions', deposit('2026-01-15', { closingPassword: 'not the password' }), asAgent());
    expect([wrong.status, code(wrong)]).toEqual([423, 'TB_PERIOD_LOCKED']);
    const both = await call('POST', '/api/v1/transactions', deposit('2026-01-15', { closingPassword: PASSWORD, overrideConfirmed: true }), asAgent());
    expect(both.status).toBe(423);
    expect(await agentAuditRows('closing_date_override')).toBe(0);
    expect(await agentAuditRows('closing_password')).toBe(0);
    const failed = await q('SELECT 1 FROM audit_log WHERE tenant_id = $1 AND user_id = $2 AND action ILIKE $3', [tenantId, agent.id, '%fail%']);
    expect(failed).toEqual([]);
    // The same request from a person with the password posts (U-15 unchanged).
    const human = await call('POST', '/api/v1/transactions', deposit('2026-01-15', { closingPassword: PASSWORD }));
    expect(human.status, JSON.stringify(human.json)).toBe(201);
  });

  it('an edit that would move a posted entry into the closed period is 423', async () => {
    await setLock(true);
    const made = await call('POST', '/api/v1/transactions', deposit('2026-02-20'), asAgent());
    expect(made.status).toBe(201);
    const txn = made.json['transaction'] ?? made.json;
    const moved = await call('PUT', `/api/v1/transactions/${txn.id}`, {
      ...deposit('2026-01-20', { closingPassword: PASSWORD }), expectedUpdatedAt: txn.updatedAt,
    }, asAgent());
    expect([moved.status, code(moved)]).toEqual([423, 'TB_PERIOD_LOCKED']);
  });

  it('without a password: overrideConfirmed opens it for staff, never for the agent', async () => {
    await setLock(false);
    const confirmed = await call('POST', '/api/v1/transactions', deposit('2026-01-10', { overrideConfirmed: true }), asAgent());
    expect([confirmed.status, code(confirmed)]).toEqual([423, 'TB_PERIOD_LOCKED']);
    expect(confirmed.json['error']['details']).toMatchObject({ canOverride: false, agent: true });
    expect(await agentAuditRows('closing_date_override')).toBe(0);
    const human = await call('POST', '/api/v1/transactions', deposit('2026-01-10', { overrideConfirmed: true }));
    expect(human.status, JSON.stringify(human.json)).toBe(201);
  });

  it('the AJE exemption does not apply to an agent', async () => {
    await setLock(false);
    const ledger = await import('../services/ledger.service.js');
    const pc = await import('../services/principal-context.js');
    await expect(ledger.checkLockDate(dbm.db, tenantId, '2026-01-10', companyId, undefined, { ajeExempt: true })).resolves.toBeUndefined();
    await expect(pc.runWithPrincipal({ kind: 'agent', userId: agent.id, origin: `mcp:${agent.id}`, actionId: null },
      () => ledger.checkLockDate(dbm.db, tenantId, '2026-01-10', companyId, { userType: 'staff', overrideConfirmed: true, closingPassword: PASSWORD }, { ajeExempt: true })))
      .rejects.toMatchObject({ statusCode: 423, code: 'TB_PERIOD_LOCKED' });
    // An open date is untouched for the agent too.
    await expect(pc.runWithPrincipal({ kind: 'agent', userId: agent.id, origin: `mcp:${agent.id}`, actionId: null },
      () => ledger.checkLockDate(dbm.db, tenantId, '2026-02-10', companyId))).resolves.toBeUndefined();
  });

  it('a reconciliation whose statement date is on or before the closing date is 423 for the agent', async () => {
    await setLock(true);
    const closedStart = { accountId: bankId, statementDate: LOCK, statementEndingBalance: '0.00' };
    const refused = await call('POST', '/api/v1/banking/reconciliations', closedStart, asAgent());
    expect([refused.status, code(refused)]).toEqual([423, 'TB_PERIOD_LOCKED']);
    expect(await q('SELECT 1 FROM reconciliations WHERE tenant_id = $1', [tenantId])).toEqual([]);
    // A person starts it; the agent cannot tick, refresh, edit, finish or discard it.
    const started = await call('POST', '/api/v1/banking/reconciliations', closedStart);
    expect(started.status, JSON.stringify(started.json)).toBe(201);
    const id = (started.json['reconciliation'] ?? started.json)['id'] as string;
    expect(id).toBeTruthy();
    for (const [m, p, b] of [
      ['PUT', `/api/v1/banking/reconciliations/${id}/lines`, { lines: [] }],
      ['POST', `/api/v1/banking/reconciliations/${id}/refresh`, {}],
      ['POST', `/api/v1/banking/reconciliations/${id}/complete`, { closingPassword: PASSWORD }],
      ['POST', `/api/v1/banking/reconciliations/${id}/cancel`, {}],
    ] as const) {
      const r = await call(m, p, b, asAgent());
      // Since agent-allow-list-v1 (U-299), refresh and cancel are off the agent's list: 403 MCP_OFF_LIMITS before the 423.
      const offList = p.endsWith('/refresh') || p.endsWith('/cancel');
      expect([r.status, code(r)], `${m} ${p}`).toEqual(offList ? [403, 'MCP_OFF_LIMITS'] : [423, 'TB_PERIOD_LOCKED']);
    }
    // The person can still discard it; an open statement date works for the agent.
    expect((await call('POST', `/api/v1/banking/reconciliations/${id}/cancel`, {})).status).toBe(200);
    const open = await call('POST', '/api/v1/banking/reconciliations', { ...closedStart, statementDate: '2026-02-28' }, asAgent());
    expect(open.status, JSON.stringify(open.json)).toBe(201);
  });
});
