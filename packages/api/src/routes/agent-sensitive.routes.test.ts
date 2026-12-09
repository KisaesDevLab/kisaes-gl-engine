// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// agent-sensitive-accounts-v1 (ClientLedger P37 security M4). An agent
// principal (an AI / MCP connection, authenticated by its API key) never holds
// `sensitive_accounts` from its role or a template; only an explicit override
// on its permission row grants it. Without it the agent sees what a person
// without the right sees: marked accounts and their lines are left out of the
// account list, registers, transaction search and reports. A person with the
// same role is unchanged. Desktop mode, real app, real keys.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import jwt from 'jsonwebtoken';

const TOKEN = 'agentsens_' + 'a'.repeat(40);
const HIDDEN_NAME = 'Canary Officer Pay';
const HIDDEN_AMOUNT = '4321.87';
const HIDDEN_MEMO = 'canarymemo-officer';
let dataDir = '';
let server: http.Server;
let port = 0;
let workspaceId = '';
let ownerId = '';
let tenantId = '';
let companyId = '';
let ownerJwt = '';
let bookkeeperJwt = '';
let hiddenId = '';
let hiddenTxn = '';
const users: string[] = [];
const stamp = crypto.randomUUID().slice(0, 8);

type Db = typeof import('../db/index.js');
let dbm: Db;

type Res = { status: number; text: string; json: Record<string, any> };
type Auth = { jwt?: string; key?: string };

async function call(method: string, p: string, body?: unknown, auth: Auth = { jwt: ownerJwt }): Promise<Res> {
  const headers: Record<string, string> = { 'x-cl-token': TOKEN, 'x-company-id': companyId };
  if (auth.key) headers['x-api-key'] = auth.key;
  else if (auth.jwt) headers['authorization'] = `Bearer ${auth.jwt}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json: Record<string, any> = {};
  try { json = text ? JSON.parse(text) as Record<string, any> : {}; } catch { json = {}; }
  return { status: r.status, text, json };
}
const code = (r: Res): string | undefined => r.json['error']?.code ?? r.json['code'];

async function q<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const { sql } = await import('drizzle-orm');
  const chunks = text.split(/\$(\d+)/);
  let query = sql.raw(chunks[0]!);
  for (let i = 1; i < chunks.length; i += 2) query = sql`${query}${params[Number(chunks[i]) - 1]}${sql.raw(chunks[i + 1]!)}`;
  return (await dbm.db.execute(query)).rows as T[];
}

async function mint(role: string, templateId?: string): Promise<{ id: string; key: string }> {
  const r = await call('POST', '/api/v1/mcp-connections', { name: `Agent ${role}`, role, ...(templateId ? { templateId } : {}) });
  expect(r.status, r.text).toBe(201);
  users.push(r.json['connection'].id);
  return { id: r.json['connection'].id, key: r.json['apiKey'] };
}

/** What a viewer sees of the hidden account on every read path the brief names. */
async function sees(auth: Auth): Promise<Record<string, boolean | number>> {
  const accounts = await call('GET', '/api/v1/accounts?limit=500', undefined, auth);
  expect(accounts.status, accounts.text).toBe(200);
  const register = await call('GET', `/api/v1/accounts/${hiddenId}/register`, undefined, auth);
  const search = await call('GET', `/api/v1/transactions?search=${HIDDEN_MEMO}`, undefined, auth);
  expect(search.status, search.text).toBe(200);
  const one = await call('GET', `/api/v1/transactions/${hiddenTxn}`, undefined, auth);
  const pl = await call('GET', '/api/v1/reports/profit-loss?start_date=2026-01-01&end_date=2026-12-31', undefined, auth);
  expect(pl.status, pl.text).toBe(200);
  const gl = await call('GET', '/api/v1/reports/general-ledger?start_date=2026-01-01&end_date=2026-12-31', undefined, auth);
  expect(gl.status, gl.text).toBe(200);
  const me = await call('GET', '/api/v1/auth/me', undefined, auth);
  return {
    accountList: accounts.text.includes(HIDDEN_NAME),
    register: register.status,
    search: search.text.includes(HIDDEN_MEMO),
    transaction: one.status,
    profitLoss: pl.text.includes(HIDDEN_NAME) || pl.text.includes(HIDDEN_AMOUNT),
    // The visible bank line of the same entry carries the same amount, so the ledger is checked by name and id.
    generalLedger: gl.text.includes(HIDDEN_NAME) || gl.text.includes(hiddenId),
    meRight: me.status === 200 ? (me.json['permissions']?.sensitive_accounts === 'view') : me.status,
  };
}

const VISIBLE = { accountList: true, register: 200, search: true, transaction: 200, profitLoss: true, generalLedger: true };
const HIDDEN = { accountList: false, register: 404, search: false, transaction: 403, profitLoss: false, generalLedger: false };

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-agentsens-'));
  vi.resetModules();
  const profile = await import('../desktop/profile.js');
  profile.loadDesktopProfile({ CL_MODE: 'desktop', CL_TOKEN: TOKEN, CL_BIND: '127.0.0.1:0', CL_DATA_DIR: dataDir });
  const { app } = await import('../app.js');
  dbm = await import('../db/index.js');
  server = http.createServer(app as Express);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  const { setDesktopBoundAddress } = await import('../middleware/desktop-gate.js');
  setDesktopBoundAddress('127.0.0.1', port);
  const ws = await import('../desktop/workspace.js');
  ws._resetWorkspaceCacheForTests();
  const created = await ws.createWorkspaceWithOwner({ email: `agentsens-owner-${stamp}@example.test`, displayName: 'Owner', password: 'owner password 1234' });
  workspaceId = created.workspaceTenantId;
  ownerId = created.userId;
  const { env } = await import('../config/env.js');
  const wsJwt = jwt.sign({ userId: ownerId, tenantId: workspaceId, role: 'owner', isSuperAdmin: true }, env.JWT_SECRET, { expiresIn: '30m' });
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/tenants`, {
    method: 'POST', headers: { 'x-cl-token': TOKEN, authorization: `Bearer ${wsJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `Agent Sensitive Co ${stamp}`, businessType: 'default' }),
  });
  expect(r.status).toBe(201);
  tenantId = ((await r.json()) as { id: string }).id;
  companyId = (await q<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1 LIMIT 1', [tenantId]))[0]!.id;
  ownerJwt = jwt.sign({ userId: ownerId, tenantId, role: 'owner', isSuperAdmin: true }, env.JWT_SECRET, { expiresIn: '30m' });

  // A person with the Bookkeeper role and no permission row (the built-in Bookkeeper).
  const [bk] = await q<{ id: string }>(`INSERT INTO users (tenant_id, email, password_hash, display_name, role, is_super_admin)
    VALUES ($1, $2, 'x', 'Human Bookkeeper', 'readonly', false) RETURNING id`, [workspaceId, `agentsens-bk-${stamp}@example.test`]);
  users.push(bk!.id);
  await q(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'bookkeeper')`, [bk!.id, tenantId]);
  bookkeeperJwt = jwt.sign({ userId: bk!.id, tenantId, role: 'bookkeeper', isSuperAdmin: false }, env.JWT_SECRET, { expiresIn: '30m' });

  // A marked account with one entry on it, next to a visible bank account.
  const accountsService = await import('../services/accounts.service.js');
  const ledger = await import('../services/ledger.service.js');
  const bank = (await accountsService.create(tenantId, { name: 'Plain Checking', accountType: 'asset' as never, accountNumber: '1011', detailType: 'bank' } as never)).id;
  hiddenId = (await accountsService.create(tenantId, { name: HIDDEN_NAME, accountType: 'expense' as never, accountNumber: '6997' } as never)).id;
  const txn = await ledger.postTransaction(tenantId, {
    txnType: 'journal_entry' as never, txnDate: '2026-03-15', memo: HIDDEN_MEMO,
    lines: [{ accountId: hiddenId, debit: HIDDEN_AMOUNT, credit: '0' }, { accountId: bank, debit: '0', credit: HIDDEN_AMOUNT }] as never,
  }, ownerId, companyId);
  hiddenTxn = txn.id;
  const mark = await call('PUT', `/api/v1/accounts/${hiddenId}/sensitive`, { isSensitive: true });
  expect(mark.status, mark.text).toBe(200);
  const mcpOn = await call('PUT', '/api/v1/mcp-settings', { enabled: true, read: true, create: true, edit: true, sendPrint: true, review: { create: false, edit: false, deleteVoid: false, sendPrint: false } });
  expect(mcpOn.status, mcpOn.text).toBe(200);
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
  for (const u of [...users, ownerId]) {
    await dbm.db.execute(sql`DELETE FROM api_keys WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM user_permissions WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM user_tenant_access WHERE user_id = ${u}`);
  }
  await dbm.db.execute(sql`DELETE FROM audit_log WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM users WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM tenants WHERE id = ${workspaceId}`);
  (await import('../desktop/workspace.js'))._resetWorkspaceCacheForTests();
  (await import('../desktop/profile.js'))._resetDesktopProfileForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('agent-sensitive-accounts-v1', () => {
  it('is advertised', async () => {
    const info = await call('GET', '/api/v1/desktop/info');
    expect(info.json['capabilities']).toEqual(expect.arrayContaining(['agent-sensitive-accounts-v1']));
  });

  it('a person with the Bookkeeper role and no permission row is unchanged: sees the marked account everywhere', async () => {
    expect(await sees({ jwt: bookkeeperJwt })).toEqual({ ...VISIBLE, meRight: true });
    expect(await sees({ jwt: ownerJwt })).toEqual({ ...VISIBLE, meRight: true });
  });

  it('a new Bookkeeper connection (no template) sees no marked account or its lines', async () => {
    const agent = await mint('bookkeeper');
    const seen = await sees({ key: agent.key });
    expect({ ...seen, meRight: undefined }).toEqual({ ...HIDDEN, meRight: undefined });
    // An unconverted report family is refused while anything is hidden from it.
    const cash = await call('GET', '/api/v1/reports/cash-flow?start_date=2026-01-01&end_date=2026-12-31', undefined, { key: agent.key });
    expect([cash.status, code(cash)], cash.text).toEqual([403, 'SENSITIVE_HIDDEN']);
    // Its other rights are the built-in Bookkeeper's: the visible books stay readable.
    const contacts = await call('GET', '/api/v1/contacts', undefined, { key: agent.key });
    expect(contacts.status, contacts.text).toBe(200);
  });

  it('an Accountant connection sees none of it without an override, all of it with one', async () => {
    const agent = await mint('accountant');
    const before = await sees({ key: agent.key });
    expect({ ...before, meRight: undefined }).toEqual({ ...HIDDEN, meRight: undefined });
    const grant = await call('PUT', `/api/v1/company/users/${agent.id}/permissions`, { templateId: null, overrides: { sensitive_accounts: 'view' } });
    expect(grant.status, grant.text).toBe(200);
    const after = await sees({ key: agent.key });
    expect({ ...after, meRight: undefined }).toEqual({ ...VISIBLE, meRight: undefined });
    // Taking the override away hides it again on the next request.
    const revoke = await call('PUT', `/api/v1/company/users/${agent.id}/permissions`, { templateId: null, overrides: { sensitive_accounts: 'none' } });
    expect(revoke.status, revoke.text).toBe(200);
    expect((await sees({ key: agent.key }))['accountList']).toBe(false);
  });

  it('a Bookkeeper connection on a template that lists the right still needs the override', async () => {
    const { PERMISSION_RESOURCES } = await import('@kis-books/shared');
    const map: Record<string, string> = {};
    for (const r of PERMISSION_RESOURCES as ReadonlyArray<{ key: string; writable: boolean }>) map[r.key] = r.writable ? 'full' : 'view';
    const [tpl] = await q<{ id: string }>(`INSERT INTO permission_templates (tenant_id, name, permissions) VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [tenantId, `Everything ${stamp}`, JSON.stringify(map)]);
    const agent = await mint('bookkeeper', tpl!.id);
    expect((await sees({ key: agent.key }))['accountList']).toBe(false);
    const grant = await call('PUT', `/api/v1/company/users/${agent.id}/permissions`, { templateId: tpl!.id, overrides: { sensitive_accounts: 'view' } });
    expect(grant.status, grant.text).toBe(200);
    const after = await sees({ key: agent.key });
    expect({ ...after, meRight: undefined }).toEqual({ ...VISIBLE, meRight: undefined });
  });
});
