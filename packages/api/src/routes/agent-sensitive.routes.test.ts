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
import { desktopToken } from '../desktop/session.test-support.js';
import { mcpAutoBind } from './mcp.test-support.js';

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
let restrictedJwt = '';
let hiddenId = '';
let hiddenTxn = '';
let bankId = '';
let hiddenFile = '';
let plainFile = '';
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
  // An agent write needs an applying action (mcp-step-ledger-v1); each gets a one-step one.
  Object.assign(headers, await mcpAutoBind(dbm.db, auth.key, method, p, body === undefined ? undefined : JSON.stringify(body)));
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
  const wsJwt = await desktopToken({ userId: ownerId, tenantId: workspaceId, role: 'owner', isSuperAdmin: true });
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/tenants`, {
    method: 'POST', headers: { 'x-cl-token': TOKEN, authorization: `Bearer ${wsJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `Agent Sensitive Co ${stamp}`, businessType: 'default' }),
  });
  expect(r.status).toBe(201);
  tenantId = ((await r.json()) as { id: string }).id;
  companyId = (await q<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1 LIMIT 1', [tenantId]))[0]!.id;
  ownerJwt = await desktopToken({ userId: ownerId, tenantId, role: 'owner', isSuperAdmin: true });

  // A person with the Bookkeeper role and no permission row (the built-in Bookkeeper).
  const [bk] = await q<{ id: string }>(`INSERT INTO users (tenant_id, email, password_hash, display_name, role, is_super_admin)
    VALUES ($1, $2, 'x', 'Human Bookkeeper', 'readonly', false) RETURNING id`, [workspaceId, `agentsens-bk-${stamp}@example.test`]);
  users.push(bk!.id);
  await q(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'bookkeeper')`, [bk!.id, tenantId]);
  bookkeeperJwt = await desktopToken({ userId: bk!.id, tenantId, role: 'bookkeeper', isSuperAdmin: false });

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
  bankId = bank;
  const supplies = (await accountsService.create(tenantId, { name: 'Plain Supplies', accountType: 'expense' as never, accountNumber: '6001' } as never)).id;
  // A visible entry, and a file on each entry.
  const plain = await ledger.postTransaction(tenantId, {
    txnType: 'journal_entry' as never, txnDate: '2026-03-16', memo: 'plain entry',
    lines: [{ accountId: supplies, debit: '10.00', credit: '0' }, { accountId: bank, debit: '0', credit: '10.00' }] as never,
  }, ownerId, companyId);
  const file = async (name: string, txnId: string) => (await q<{ id: string }>(
    `INSERT INTO attachments (tenant_id, company_id, file_name, file_path, file_size, mime_type, attachable_type, attachable_id)
     VALUES ($1, $2, $3, $4, 3, 'application/pdf', 'journal_entry', $5) RETURNING id`,
    [tenantId, companyId, name, `x/${name}`, txnId]))[0]!.id;
  hiddenFile = await file('canary-officer-receipt.pdf', hiddenTxn);
  plainFile = await file('plain-receipt.pdf', plain.id);

  // A restricted person: a Bookkeeper on a template with every right but sensitive_accounts.
  const { PERMISSION_RESOURCES } = await import('@kis-books/shared');
  const noSensitive: Record<string, string> = {};
  for (const r of PERMISSION_RESOURCES as ReadonlyArray<{ key: string; writable: boolean }>) {
    if (r.key !== 'sensitive_accounts') noSensitive[r.key] = r.writable ? 'full' : 'view';
  }
  const [tplR] = await q<{ id: string }>(`INSERT INTO permission_templates (tenant_id, name, permissions) VALUES ($1, $2, $3::jsonb) RETURNING id`,
    [tenantId, `No sensitive ${stamp}`, JSON.stringify(noSensitive)]);
  const [rbk] = await q<{ id: string }>(`INSERT INTO users (tenant_id, email, password_hash, display_name, role, is_super_admin)
    VALUES ($1, $2, 'x', 'Restricted Bookkeeper', 'readonly', false) RETURNING id`, [workspaceId, `agentsens-rbk-${stamp}@example.test`]);
  users.push(rbk!.id);
  await q(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'bookkeeper')`, [rbk!.id, tenantId]);
  await q(`INSERT INTO user_permissions (tenant_id, user_id, template_id, overrides) VALUES ($1, $2, $3, '{}'::jsonb)`, [tenantId, rbk!.id, tplR!.id]);
  restrictedJwt = await desktopToken({ userId: rbk!.id, tenantId, role: 'bookkeeper', isSuperAdmin: false });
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
  await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${workspaceId})`);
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

  it('a View-only connection stays without the right even with the override', async () => {
    const agent = await mint('readonly');
    const grant = await call('PUT', `/api/v1/company/users/${agent.id}/permissions`, { templateId: null, overrides: { sensitive_accounts: 'view' } });
    expect(grant.status, grant.text).toBe(200);
    const accounts = await call('GET', '/api/v1/accounts?limit=500', undefined, { key: agent.key });
    expect(accounts.status, accounts.text).toBe(200);
    expect(accounts.text).not.toContain(HIDDEN_NAME);
  });

  it('a connection can neither grant itself the right nor mark accounts', async () => {
    const agent = await mint('accountant');
    const self = await call('PUT', `/api/v1/company/users/${agent.id}/permissions`, { templateId: null, overrides: { sensitive_accounts: 'view' } }, { key: agent.key });
    expect(self.status, self.text).toBe(403);
    expect((await q('SELECT 1 FROM user_permissions WHERE user_id = $1', [agent.id])).length).toBe(0);
    const mark = await call('PUT', `/api/v1/accounts/${bankId}/sensitive`, { isSensitive: true }, { key: agent.key });
    expect(mark.status, mark.text).toBe(403);
    const unmark = await call('PUT', `/api/v1/accounts/${hiddenId}/sensitive`, { isSensitive: false }, { key: agent.key });
    expect([403, 404]).toContain(unmark.status);
    expect((await q<{ is_sensitive: boolean }>('SELECT is_sensitive FROM accounts WHERE id = $1', [hiddenId]))[0]!.is_sensitive).toBe(true);
  });

  it('a connection without the right: a write on a hidden account is 403 SENSITIVE_ACCOUNT and names nothing', async () => {
    const agent = await mint('bookkeeper');
    const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM transactions WHERE tenant_id = $1', [tenantId]))[0]!.n;
    const write = await call('POST', '/api/v1/transactions', {
      txnType: 'journal_entry', txnDate: '2026-04-01', memo: 'agent try',
      lines: [{ accountId: hiddenId, debit: '5.00', credit: '0' }, { accountId: bankId, debit: '0', credit: '5.00' }],
    }, { key: agent.key });
    expect([write.status, code(write)], write.text).toEqual([403, 'SENSITIVE_ACCOUNT']);
    expect(write.text).not.toContain(HIDDEN_NAME);
    expect(write.text).not.toContain(hiddenId);
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM transactions WHERE tenant_id = $1', [tenantId]))[0]!.n).toBe(before);
  });

  it('a connection without the right: change feed and dashboard are refused, a saved custom report hides the account', async () => {
    const agent = await mint('bookkeeper');
    for (const p of ['/api/v1/changes', '/api/v1/dashboard/summary', '/api/v1/dashboard/account-balances']) {
      const r = await call('GET', p, undefined, { key: agent.key });
      expect(r.status, `${p} ${r.text}`).toBe(403);
      expect(r.text).not.toContain(HIDDEN_NAME);
    }
    // The owner saves a report naming the hidden account; the connection sees it read-only and without the name.
    const definition = {
      schemaVersion: 1, kind: 'builder', title: 'Officer pay', dates: { mode: 'range' },
      columns: { detailFields: ['date', 'account', 'amount'], compare: [], headers: {} },
      nodes: [{
        type: 'section', id: 'w', caption: 'w', source: 'gl', measure: 'amount', polarity: 'debit',
        filters: [{ field: 'account', op: 'in', ids: [hiddenId, bankId] }], groupBy: [{ key: 'account' }],
        display: 'detail', defaultExpanded: true, showTotal: true, hideZero: false,
      }],
    };
    const saved = await call('POST', '/api/v1/report-builder/definitions', { name: `Officer pay ${stamp}`, definition });
    expect(saved.status, saved.text).toBe(201);
    const got = await call('GET', `/api/v1/report-builder/definitions/${saved.json['id']}`, undefined, { key: agent.key });
    expect(got.status, got.text).toBe(200);
    expect(got.json).toMatchObject({ canEdit: false, hiddenRefs: true });
    expect(got.text).not.toContain(HIDDEN_NAME);
    const list = await call('GET', '/api/v1/report-builder/definitions', undefined, { key: agent.key });
    expect(list.status, list.text).toBe(200);
    expect(list.text).not.toContain(HIDDEN_NAME);
    const { BUILDER_STARTERS } = await import('@kis-books/shared');
    const pl = BUILDER_STARTERS.find((s) => s.key === 'profit_loss')!.definition;
    const ran = await call('POST', '/api/v1/report-builder/run', {
      definition: pl, dates: { from: '2026-01-01', to: '2026-12-31' }, fiscalYearStarts: ['2026-01-01'], expandAll: true,
    }, { key: agent.key });
    expect(ran.status, ran.text).toBe(200);
    expect(ran.text).not.toContain(HIDDEN_NAME);
    expect(ran.text).not.toContain(HIDDEN_AMOUNT);
    const ownerRan = await call('POST', '/api/v1/report-builder/run', {
      definition: pl, dates: { from: '2026-01-01', to: '2026-12-31' }, fiscalYearStarts: ['2026-01-01'], expandAll: true,
    });
    expect(ownerRan.text).toContain(HIDDEN_NAME);
  });

  it('attachments on a transaction touching a hidden account are left out of lists and 404 by id (agents and restricted people)', async () => {
    const agent = await mint('bookkeeper');
    for (const auth of [{ key: agent.key }, { jwt: restrictedJwt }] as Auth[]) {
      const list = await call('GET', '/api/v1/attachments?limit=100', undefined, auth);
      expect(list.status, list.text).toBe(200);
      const ids = (list.json['data'] as Array<{ id: string }>).map((a) => a.id);
      expect(ids).toContain(plainFile);
      expect(ids).not.toContain(hiddenFile);
      const lib = await call('GET', '/api/v1/attachments/library?limit=100', undefined, auth);
      expect(lib.status, lib.text).toBe(200);
      const libIds = (lib.json['data'] as Array<{ id: string }>).map((a) => a.id);
      expect(libIds).toContain(plainFile);
      expect(libIds).not.toContain(hiddenFile);
      expect(lib.text).not.toContain(HIDDEN_MEMO);
      expect((await call('GET', `/api/v1/attachments/${hiddenFile}`, undefined, auth)).status).toBe(404);
      expect((await call('GET', `/api/v1/attachments/${plainFile}`, undefined, auth)).status).toBe(200);
    }
    // People with the right (owner, row-less Bookkeeper) see both.
    for (const auth of [{ jwt: ownerJwt }, { jwt: bookkeeperJwt }] as Auth[]) {
      const list = await call('GET', '/api/v1/attachments?limit=100', undefined, auth);
      expect((list.json['data'] as Array<{ id: string }>).map((a) => a.id)).toEqual(expect.arrayContaining([plainFile, hiddenFile]));
      const lib = await call('GET', '/api/v1/attachments/library?limit=100', undefined, auth);
      expect((lib.json['data'] as Array<{ id: string }>).map((a) => a.id)).toEqual(expect.arrayContaining([plainFile, hiddenFile]));
      expect((await call('GET', `/api/v1/attachments/${hiddenFile}`, undefined, auth)).status).toBe(200);
    }
  });
});
