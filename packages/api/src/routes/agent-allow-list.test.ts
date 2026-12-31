// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// U-299 (agent-allow-list-v1, ClientLedger A11 T1/T2 over HTTP) in desktop
// mode: an agent key reaches only the routes in MCP_AGENT_RULES (403
// MCP_OFF_LIMITS for the rest, GET included), every request runs in the
// connection's company (S10), and a removed or unbound connection is 403
// MCP_OFF. People are unchanged. The route-table walk is in
// desktop/route-classes.test.ts.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { desktopToken } from '../desktop/session.test-support.js';
import { closeAutoBound, mcpAutoBind } from './mcp.test-support.js';

const TOKEN = 'agentallow_' + 'a'.repeat(40);
let dataDir = '';
let app: Express;
let server: http.Server;
let port = 0;
let workspaceId = '';
let ownerId = '';
let tenantId = '';
let companyId = '';
let otherCompanyId = '';
let ownerJwt = '';
let agent = { id: '', key: '' };
const stamp = crypto.randomUUID().slice(0, 8);

type Db = typeof import('../db/index.js');
let dbm: Db;

type Res = { status: number; json: Record<string, any> };

async function call(
  method: string, p: string, body?: unknown,
  auth: { jwt?: string; key?: string; company?: string | null } = { jwt: ownerJwt },
): Promise<Res> {
  const headers: Record<string, string> = { 'x-cl-token': TOKEN };
  const company = auth.company === undefined ? companyId : auth.company;
  if (company) headers['x-company-id'] = company;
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
const reason = (r: Res): string | undefined => r.json['error']?.details?.reason;
const asAgent = (company?: string | null) => ({ key: agent.key, company });

async function q<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const { sql } = await import('drizzle-orm');
  const chunks = text.split(/\$(\d+)/);
  let query = sql.raw(chunks[0]!);
  for (let i = 1; i < chunks.length; i += 2) query = sql`${query}${params[Number(chunks[i]) - 1]}${sql.raw(chunks[i + 1]!)}`;
  return (await dbm.db.execute(query)).rows as T[];
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-agent-allow-'));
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
  const created = await ws.createWorkspaceWithOwner({ email: `u299-owner-${stamp}@example.test`, displayName: 'Owner', password: 'owner password 1234' });
  workspaceId = created.workspaceTenantId;
  ownerId = created.userId;
  const { env } = await import('../config/env.js');
  const wsJwt = await desktopToken({ userId: ownerId, tenantId: workspaceId, role: 'owner', isSuperAdmin: true });
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/tenants`, {
    method: 'POST', headers: { 'x-cl-token': TOKEN, authorization: `Bearer ${wsJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `U299 Co ${stamp}`, businessType: 'default' }),
  });
  expect(r.status).toBe(201);
  tenantId = ((await r.json()) as { id: string }).id;
  companyId = (await q<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1 LIMIT 1', [tenantId]))[0]!.id;
  // A second company in the same file: the connection must never reach it.
  otherCompanyId = (await q<{ id: string }>(`INSERT INTO companies (tenant_id, business_name) VALUES ($1, 'Other Co') RETURNING id`, [tenantId]))[0]!.id;
  ownerJwt = await desktopToken({ userId: ownerId, tenantId, role: 'owner', isSuperAdmin: true });
  const m = await call('POST', '/api/v1/mcp-connections', { name: 'Claude', role: 'accountant' });
  expect(m.status, JSON.stringify(m.json)).toBe(201);
  agent = { id: m.json['connection'].id, key: m.json['apiKey'] };
  // agent-sensitive-accounts-v1: these tests mark accounts sensitive along the way; the connection is given the
  // right explicitly so the company-scope checks below are not answered first by SENSITIVE_HIDDEN.
  const grant = await call('PUT', `/api/v1/company/users/${agent.id}/permissions`, { templateId: null, overrides: { sensitive_accounts: 'view' } });
  expect(grant.status, JSON.stringify(grant.json)).toBe(200);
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

describe('the agent allow-list (U-299)', () => {
  it('is advertised; the connection is bound to the minting company', async () => {
    const info = await call('GET', '/api/v1/desktop/info');
    expect(info.json['capabilities']).toEqual(expect.arrayContaining(['agent-allow-list-v1']));
    const list = await call('GET', '/api/v1/mcp-connections');
    expect(list.json['connections']).toEqual([expect.objectContaining({ id: agent.id, companyId })]);
    const [k] = await q<{ allowed_companies: string }>('SELECT allowed_companies FROM api_keys WHERE user_id = $1', [agent.id]);
    expect(k!.allowed_companies).toBe(companyId);
  });

  it('listed routes work; anything else, GET included, is 403 MCP_OFF_LIMITS (T2)', async () => {
    expect((await call('GET', '/api/v1/accounts', undefined, asAgent())).status).toBe(200);
    expect((await call('GET', '/api/v1/reports/profit-loss?start_date=2026-01-01&end_date=2026-12-31', undefined, asAgent())).status).toBe(200);
    const made = await call('POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `U299 Vendor ${stamp}` }, asAgent());
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    for (const [m, p, b] of [
      ['GET', '/api/v1/company', undefined], ['GET', '/api/v1/company/users', undefined], ['GET', '/api/v1/mcp-connections', undefined],
      ['GET', '/api/v1/api-keys', undefined], ['GET', '/api/v1/auth/me', undefined], ['GET', '/api/v1/tenants', undefined],
      ['PUT', '/api/v1/company/settings', { lockDate: '2026-01-31' }], ['PUT', '/api/v1/accounts/bulk', { accounts: [] }],
      ['POST', '/api/v1/batch/save', {}], ['POST', '/api/v1/imports/upload', {}], ['POST', '/api/v1/banking/feed/import', {}],
      ['POST', `/api/v1/imports/batches/${crypto.randomUUID()}/stage`, { seq: 0, sha256: '0'.repeat(64), part: { type: 'lists', rows: [{}] } }],
      ['GET', '/api/v1/accounts/export', undefined], ['GET', "/api/v1/bills/${crypto.randomUUID()}/no-such-action", undefined],
      ['GET', '/api/v2/accounts', undefined], ['POST', '/api/v1/integrity/checks', {}],
    ] as const) {
      const r = await call(m, p, b, asAgent());
      expect([r.status, code(r), reason(r)], `${m} ${p}`).toEqual([403, 'MCP_OFF_LIMITS', 'route']);
    }
    // A person reaches the same routes as before.
    expect((await call('GET', '/api/v1/company')).status).toBe(200);
    expect((await call('GET', '/api/v1/company/users')).status).toBe(200);
    // P35.1 review E-S1: app.ts mounts the stage route's own parser, which hashes the raw part (a missing mount is a 500).
    const part = { type: 'lists', rows: [{ kind: 'account', sourceType: 'Account', sourceId: 'A1', name: 'X', fullName: 'X', accountType: 'asset', qbType: 'Bank', active: true }] };
    const partSha = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
    const stagePath = `/api/v1/imports/batches/${crypto.randomUUID()}/stage`;
    const lying = await call('POST', stagePath, { seq: 0, sha256: '0'.repeat(64), part });
    expect([lying.status, code(lying)]).toEqual([422, 'IMPORT_STAGE_HASH_MISMATCH']);
    expect((await call('POST', stagePath, { seq: 0, sha256: partSha, part })).status).toBe(404);
  });

  it('every request runs in the connection company; naming another one is 403 (S10)', async () => {
    // No X-Company-Id: the bound company is used.
    const noHeader = await call('POST', '/api/v1/contacts', { contactType: 'customer', displayName: `U299 Customer ${stamp}` }, asAgent(null));
    expect(noHeader.status, JSON.stringify(noHeader.json)).toBe(201);
    const [row] = await q<{ company_id: string | null }>('SELECT company_id FROM contacts WHERE id = $1', [noHeader.json['contact'].id]);
    expect([companyId, null]).toContain(row!.company_id);
    for (const [p, company] of [
      ['/api/v1/accounts', otherCompanyId],
      [`/api/v1/accounts?_company=${otherCompanyId}`, null],
      [`/api/v1/audit-log?company=${otherCompanyId}`, undefined],
    ] as const) {
      const r = await call('GET', p, undefined, asAgent(company));
      expect([r.status, code(r), reason(r)], p).toEqual([403, 'MCP_OFF_LIMITS', 'company']);
    }
    for (const scope of [otherCompanyId, null]) {
      const rule = await call('POST', '/api/v1/practice/conditional-rules', { name: 'x', companyId: scope }, asAgent());
      expect([rule.status, code(rule), reason(rule)], String(scope)).toEqual([403, 'MCP_OFF_LIMITS', 'company']);
    }
    expect((await call('GET', '/api/v1/audit-log?company=current', undefined, asAgent())).status).toBe(200);
    expect((await call('GET', `/api/v1/audit-log?company=${companyId}`, undefined, asAgent())).status).toBe(200);
    // A person may still open the other company.
    expect((await call('GET', '/api/v1/accounts', undefined, { jwt: ownerJwt, company: otherCompanyId })).status).toBe(200);
  });

  it('an agent reads JSON only: file formats are 400 MCP_FORMAT, file routes are off the list (security review 2 M1)', async () => {
    for (const f of ['csv', 'pdf', 'xlsx', 'CSV', 'text/csv']) {
      const r = await call('GET', `/api/v1/reports/profit-loss?start_date=2026-01-01&end_date=2026-12-31&format=${encodeURIComponent(f)}`, undefined, asAgent());
      expect([r.status, code(r)], f).toEqual([400, 'MCP_FORMAT']);
    }
    const bodyFormat = await call('POST', '/api/v1/reports/general-ledger', { start_date: '2026-01-01', end_date: '2026-12-31', format: 'pdf' }, asAgent());
    expect([bodyFormat.status, code(bodyFormat)]).toEqual([400, 'MCP_FORMAT']);
    // A JSON layout choice passes; a person still gets the CSV.
    expect((await call('GET', '/api/v1/reports/profit-loss?start_date=2026-01-01&end_date=2026-12-31&format=json', undefined, asAgent())).status).toBe(200);
    const person = await fetch(`http://127.0.0.1:${port}/api/v1/reports/profit-loss?start_date=2026-01-01&end_date=2026-12-31&format=csv`,
      { headers: { 'x-cl-token': TOKEN, 'x-company-id': companyId, authorization: `Bearer ${ownerJwt}` } });
    expect([person.status, person.headers.get('content-type')?.startsWith('text/csv')]).toEqual([200, true]);
    for (const p of [`/api/v1/attachments/${crypto.randomUUID()}/download`, `/api/v1/bill-captures/${crypto.randomUUID()}/file`]) {
      const r = await call('GET', p, undefined, asAgent());
      expect([r.status, code(r), reason(r)], p).toEqual([403, 'MCP_OFF_LIMITS', 'route']);
    }
  });

  it('an agent never sends email itself: the send routes are refused, the Outbox (email-later) routes stay (PR-A3 SF-1)', async () => {
    const { mcpAgentRuleOf, MCP_AGENT_REFUSED } = await import('../desktop/route-classes.js');
    const id = crypto.randomUUID();
    for (const doc of ['invoices', 'credit-memos', 'sales-receipts', 'customer-statements']) {
      expect(mcpAgentRuleOf('POST', `/api/v1/${doc}/${id}/email`), doc).toBeNull();
      expect(mcpAgentRuleOf('POST', `/api/v1/${doc}/{id}/email`, { template: true }), doc).toBeNull();
      expect(MCP_AGENT_REFUSED[`POST /api/v1/${doc}/*/email`], doc).toBe('a person sends from the Outbox (PR-A3 SF-1)');
      expect(mcpAgentRuleOf('POST', `/api/v1/${doc}/${id}/email-later`), doc)
        .toEqual({ pattern: `POST /api/v1/${doc}/{id}/email-later`, cls: 'sendPrint', stepKind: 'none' });
      const direct = await call('POST', `/api/v1/${doc}/${id}/email`, { to: ['a@example.test'], subject: 's', body: 'b' }, asAgent());
      expect([direct.status, code(direct), reason(direct)], doc).toEqual([403, 'MCP_OFF_LIMITS', 'route']);
      const p = await call('POST', '/api/v1/mcp-actions', { summary: 'Send', steps: [{ method: 'POST', path: `/api/v1/${doc}/${id}/email`, body: '{}' }] }, asAgent());
      expect([p.status, code(p), p.json['error']?.details?.reason], doc).toEqual([400, 'MCP_BAD_STEP', 'route']);
      const later = await call('POST', '/api/v1/mcp-actions', { summary: 'Queue', steps: [{ method: 'POST', path: `/api/v1/${doc}/${id}/email-later`, body: '{}' }] }, asAgent());
      expect([later.status, later.json['action']?.classes], doc).toEqual([201, ['sendPrint']]);
    }
    // No send route is left on the agent list.
    const { MCP_AGENT_RULES } = await import('../desktop/route-classes.js');
    expect(MCP_AGENT_RULES.map(([p]) => p).filter((p) => /\/email$/.test(p))).toEqual([]);
  });

  it('PR-A3: DELETE /contacts/{id} of a contact of another company in the file is 404 and the contact stays active', async () => {
    const person = (company: string | null) => ({ jwt: ownerJwt, company });
    const theirs = await call('POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `PR-A3 Other ${stamp}` }, person(otherCompanyId));
    expect(theirs.status, JSON.stringify(theirs.json)).toBe(201);
    const tid = theirs.json['contact'].id as string;
    // POST /contacts leaves company_id empty (a shared contact); a contact of one company carries it.
    await q('UPDATE contacts SET company_id = $1 WHERE id = $2', [otherCompanyId, tid]);
    for (const company of [companyId, null]) {
      const r = await call('DELETE', `/api/v1/contacts/${tid}`, undefined, person(company));
      expect(r.status, String(company)).toBe(404);
    }
    expect((await q<{ is_active: boolean }>('SELECT is_active FROM contacts WHERE id = $1', [tid]))[0]!.is_active).toBe(true);
    // Its own company inactivates it; a contact with no company is shared.
    expect((await call('DELETE', `/api/v1/contacts/${tid}`, undefined, person(otherCompanyId))).status).toBe(200);
    expect((await q<{ is_active: boolean }>('SELECT is_active FROM contacts WHERE id = $1', [tid]))[0]!.is_active).toBe(false);
    const shared = await call('POST', '/api/v1/contacts', { contactType: 'vendor', displayName: `PR-A3 Shared ${stamp}` }, person(companyId));
    const sid = shared.json['contact'].id as string;
    expect((await q<{ company_id: string | null }>('SELECT company_id FROM contacts WHERE id = $1', [sid]))[0]!.company_id).toBeNull();
    expect((await call('DELETE', `/api/v1/contacts/${sid}`, undefined, person(otherCompanyId))).status).toBe(200);
  });

  describe('security PR after A11: the other writes by id keep to the request\'s company', () => {
    const person = (company: string | null) => ({ jwt: ownerJwt, company });
    const STALE = '2000-01-01T00:00:00.000Z';
    let income = '';
    beforeAll(async () => {
      income = (await q<{ id: string }>(`INSERT INTO accounts (tenant_id, company_id, name, account_type) VALUES ($1, $2, $3, 'revenue') RETURNING id`,
        [tenantId, companyId, `Scope Income ${stamp}`]))[0]!.id;
    });
    const account = async (company: string | null, tag: string) => (await q<{ id: string }>(
      `INSERT INTO accounts (tenant_id, company_id, name, account_type) VALUES ($1, $2, $3, 'expense') RETURNING id`,
      [tenantId, company, `Scope ${tag} ${stamp} ${crypto.randomUUID().slice(0, 6)}`]))[0]!.id;
    const item = async (company: string | null, tag: string) => (await q<{ id: string }>(
      'INSERT INTO items (tenant_id, company_id, name, income_account_id) VALUES ($1, $2, $3, $4) RETURNING id',
      [tenantId, company, `Scope ${tag} ${stamp} ${crypto.randomUUID().slice(0, 6)}`, income]))[0]!.id;
    const contact = async (company: string | null, tag: string) => (await q<{ id: string }>(
      `INSERT INTO contacts (tenant_id, company_id, contact_type, display_name) VALUES ($1, $2, 'vendor', $3) RETURNING id`,
      [tenantId, company, `Scope ${tag} ${stamp} ${crypto.randomUUID().slice(0, 6)}`]))[0]!.id;
    const row = async (table: string, id: string) =>
      (await q<Record<string, unknown>>(`SELECT * FROM ${table} WHERE id = $1`, [id]))[0]!;

    // [label, table, make, method, path, body, stale variant (path, body)]
    type Case = {
      label: string; table: 'accounts' | 'items' | 'contacts'; make: (c: string | null, tag: string) => Promise<string>;
      method: 'PUT' | 'DELETE'; path: (id: string) => string; body?: Record<string, unknown>;
      stale: (id: string) => { path: string; body?: Record<string, unknown> };
    };
    const cases: Case[] = [
      { label: 'PUT /contacts/{id}', table: 'contacts', make: contact, method: 'PUT', path: (id) => `/api/v1/contacts/${id}`,
        body: { phone: '555-0100' }, stale: (id) => ({ path: `/api/v1/contacts/${id}`, body: { phone: '555-0100', expectedUpdatedAt: STALE } }) },
      { label: 'PUT /accounts/{id}', table: 'accounts', make: account, method: 'PUT', path: (id) => `/api/v1/accounts/${id}`,
        body: { description: 'changed' }, stale: (id) => ({ path: `/api/v1/accounts/${id}`, body: { description: 'changed', expectedUpdatedAt: STALE } }) },
      { label: 'DELETE /accounts/{id}', table: 'accounts', make: account, method: 'DELETE', path: (id) => `/api/v1/accounts/${id}`,
        stale: (id) => ({ path: `/api/v1/accounts/${id}?expectedUpdatedAt=${encodeURIComponent(STALE)}` }) },
      { label: 'PUT /accounts/{id}/sensitive', table: 'accounts', make: account, method: 'PUT', path: (id) => `/api/v1/accounts/${id}/sensitive`,
        body: { isSensitive: true }, stale: (id) => ({ path: `/api/v1/accounts/${id}/sensitive`, body: { isSensitive: true, expectedUpdatedAt: STALE } }) },
      { label: 'PUT /items/{id}', table: 'items', make: item, method: 'PUT', path: (id) => `/api/v1/items/${id}`,
        body: { description: 'changed' }, stale: (id) => ({ path: `/api/v1/items/${id}`, body: { description: 'changed', expectedUpdatedAt: STALE } }) },
      { label: 'DELETE /items/{id}', table: 'items', make: item, method: 'DELETE', path: (id) => `/api/v1/items/${id}`,
        stale: (id) => ({ path: `/api/v1/items/${id}?expectedUpdatedAt=${encodeURIComponent(STALE)}` }) },
    ];

    for (const c of cases) {
      it(`${c.label}: another company's record is 404 (also with a stale stamp) and unchanged; its own company and a shared record work`, async () => {
        const theirs = await c.make(otherCompanyId, 'Theirs');
        const before = await row(c.table, theirs);
        // The request's company is the header's, else the first company of the file (companyId).
        for (const company of [companyId, null]) {
          const r = await call(c.method, c.path(theirs), c.body, person(company));
          expect(r.status, `${String(company)} ${JSON.stringify(r.json)}`).toBe(404);
          const s = c.stale(theirs);
          const rs = await call(c.method, s.path, s.body, person(company));
          expect(rs.status, `stale ${String(company)} ${JSON.stringify(rs.json)}`).toBe(404);
        }
        expect(await row(c.table, theirs)).toEqual(before);
        // Its own company still writes it.
        const own = await call(c.method, c.path(theirs), c.body, person(otherCompanyId));
        expect(own.status, JSON.stringify(own.json)).toBe(200);
        // A record with no company is shared: either company writes it.
        for (const company of [companyId, otherCompanyId]) {
          const shared = await c.make(null, 'Shared');
          const r = await call(c.method, c.path(shared), c.body, person(company));
          expect(r.status, `${company} ${JSON.stringify(r.json)}`).toBe(200);
        }
        // And the request's own company's record.
        const mine = await c.make(companyId, 'Mine');
        expect((await call(c.method, c.path(mine), c.body, person(companyId))).status).toBe(200);
      });
    }
  });

  describe('company-scope-v2: reconciliations and AI reads keep to the company (security scope 2)', () => {
    const person = (company: string | null) => ({ jwt: ownerJwt, company });
    const STALE = '2000-01-01T00:00:00.000Z';
    const tag = () => crypto.randomUUID().slice(0, 6);
    const acct = async (company: string | null, type: string, detail: string | null, name: string) => (await q<{ id: string }>(
      'INSERT INTO accounts (tenant_id, company_id, name, account_type, detail_type) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [tenantId, company, `${name} ${stamp} ${tag()}`, type, detail]))[0]!.id;
    const recon = async (id: string) => (await q<{ status: string; cleared: number }>(
      `SELECT r.status, (SELECT count(*)::int FROM reconciliation_lines rl WHERE rl.reconciliation_id = r.id AND rl.is_cleared) AS cleared
       FROM reconciliations r WHERE r.id = $1`, [id]))[0];
    const txnCount = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM transactions WHERE tenant_id = $1', [tenantId]))[0]!.n;
    const je = (debit: string, credit: string, amount: string, memo: string) => ({
      txnType: 'journal_entry', txnDate: '2026-09-15', memo,
      lines: [{ accountId: debit, debit: amount, credit: '0' }, { accountId: credit, debit: '0', credit: amount }],
    });

    it('finding 1: another company\'s reconciliation is 404 for its AI connection and its people, nothing changes; its own company works', async () => {
      const theirBank = await acct(otherCompanyId, 'asset', 'bank', 'Their Bank');
      const theirFee = await acct(otherCompanyId, 'expense', null, 'Their Fees');
      const theirCash = await acct(otherCompanyId, 'asset', 'bank', 'Their Cash');
      // A posted line on their bank account, so the worksheet has something to tick.
      const posted = await call('POST', '/api/v1/transactions', je(theirBank, theirFee, '25.00', `Their deposit ${stamp}`), person(otherCompanyId));
      expect(posted.status, JSON.stringify(posted.json)).toBe(201);
      const started = await call('POST', '/api/v1/banking/reconciliations', {
        accountId: theirBank, statementDate: '2026-10-31', statementEndingBalance: '15.00',
        serviceCharge: { amount: '10.00', date: '2026-10-31', accountId: theirFee },
      }, person(otherCompanyId));
      expect(started.status, JSON.stringify(started.json)).toBe(201);
      const rid = started.json['reconciliation'].id as string;
      const line = (await call('GET', `/api/v1/banking/reconciliations/${rid}`, undefined, person(otherCompanyId))).json['reconciliation'].lines[0];
      expect(line).toBeTruthy();
      const before = await txnCount();

      for (const who of [asAgent(), person(companyId), person(null)]) {
        const label = JSON.stringify({ agent: 'key' in who, company: who.company });
        const reads = [
          `/api/v1/banking/reconciliations/${rid}`, `/api/v1/banking/reconciliations/${rid}?view=summary`,
          `/api/v1/banking/reconciliations/${rid}/proof`, `/api/v1/banking/reconciliations/${rid}/statement-matches`,
          `/api/v1/banking/reconciliations?account_id=${theirBank}`,
          `/api/v1/banking/reconciliations/preview?accountId=${theirBank}&statementDate=2026-11-30&statementEndingBalance=0.00`,
          `/api/v1/reports/reconciliation-detail?reconciliation_id=${rid}`,
          `/api/v1/reports/bank-reconciliation-summary?reconciliation_id=${rid}`,
          `/api/v1/reports/bank-reconciliation-summary?account_id=${theirBank}`,
          `/api/v1/reports/reconciliation-discrepancy?account_id=${theirBank}`,
        ];
        for (const p of reads) expect((await call('GET', p, undefined, who)).status, `${label} ${p}`).toBe(404);
        const tick = await call('PUT', `/api/v1/banking/reconciliations/${rid}/lines`, { lines: [{ journalLineId: line.journal_line_id, isCleared: true }] }, who);
        expect(tick.status, `${label} tick ${JSON.stringify(tick.json)}`).toBe(404);
        const done = await call('POST', `/api/v1/banking/reconciliations/${rid}/complete`, {}, who);
        expect(done.status, `${label} complete ${JSON.stringify(done.json)}`).toBe(404);
        // A second start on the same account: 404, not the 409 that would name their reconciliation.
        const again = await call('POST', '/api/v1/banking/reconciliations', { accountId: theirBank, statementDate: '2026-11-30', statementEndingBalance: '0.00' }, who);
        expect(again.status, `${label} start ${JSON.stringify(again.json)}`).toBe(404);
        // And a fresh start on another of their accounts.
        const fresh = await call('POST', '/api/v1/banking/reconciliations', { accountId: theirCash, statementDate: '2026-10-31', statementEndingBalance: '0.00' }, who);
        expect(fresh.status, `${label} fresh ${JSON.stringify(fresh.json)}`).toBe(404);
        if (!('key' in who)) {
          for (const p of [`/api/v1/banking/reconciliations/${rid}/cancel`, `/api/v1/banking/reconciliations/${rid}/refresh`]) {
            expect((await call('POST', p, {}, who)).status, `${label} ${p}`).toBe(404);
          }
          expect((await call('PATCH', `/api/v1/banking/reconciliations/${rid}`, { statementEndingBalance: '1.00' }, who)).status, label).toBe(404);
        }
      }
      // The service checks on its own too (api-v2 and the engine's MCP tools reach it without the router guard).
      const svc = await import('../services/reconciliation.service.js');
      await expect(svc.getReconciliation(tenantId, rid, companyId)).rejects.toMatchObject({ statusCode: 404 });
      await expect(svc.complete(tenantId, rid, ownerId, companyId)).rejects.toMatchObject({ statusCode: 404 });
      await expect(svc.applyLineUpdates(tenantId, rid, [{ journalLineId: line.journal_line_id, isCleared: true }], companyId))
        .rejects.toMatchObject({ statusCode: 404 });
      // The summary report without an account leaves their bank account out for this company.
      const summary = await call('GET', '/api/v1/reports/bank-reconciliation-summary', undefined, asAgent());
      expect(summary.status, JSON.stringify(summary.json).slice(0, 300)).toBe(200);
      expect(JSON.stringify(summary.json)).not.toContain(theirBank);
      expect(await recon(rid)).toEqual({ status: 'in_progress', cleared: 0 });
      expect(await txnCount()).toBe(before);
      expect((await q('SELECT 1 FROM reconciliations WHERE account_id = $1', [theirCash])).length).toBe(0);

      // Their own company: tick and finish work (the service charge posts).
      const ok = await call('PUT', `/api/v1/banking/reconciliations/${rid}/lines`, { lines: [{ journalLineId: line.journal_line_id, isCleared: true }] }, person(otherCompanyId));
      expect(ok.status, JSON.stringify(ok.json)).toBe(200);
      const fin = await call('POST', `/api/v1/banking/reconciliations/${rid}/complete`, {}, person(otherCompanyId));
      expect(fin.status, JSON.stringify(fin.json)).toBe(200);
      expect(await txnCount()).toBe(before + 1);
    });

    it('finding 1: confirming a statement line of another company\'s statement is 404; its own company\'s reaches the handler', async () => {
      const stmts: Record<string, string> = {};
      const line = async (company: string) => {
        const bank = await acct(company, 'asset', 'bank', 'Stmt Bank');
        const [s] = await q<{ id: string }>(`INSERT INTO bank_statements (tenant_id, company_id, account_id, period_end, closing_balance)
          VALUES ($1, $2, $3, '2026-10-31', '0') RETURNING id`, [tenantId, company, bank]);
        stmts[company] = s!.id;
        return (await q<{ id: string }>(`INSERT INTO bank_statement_lines (tenant_id, statement_id, line_date, amount)
          VALUES ($1, $2, '2026-10-15', '5.00') RETURNING id`, [tenantId, s!.id]))[0]!.id;
      };
      const theirs = await line(otherCompanyId);
      const mine = await line(companyId);
      // The statements list: an AI connection sees its company's, people the whole file.
      const listed = async (who: ReturnType<typeof asAgent> | ReturnType<typeof person>) =>
        ((await call('GET', '/api/v1/banking/statements?limit=200', undefined, who)).json['statements'] as Array<{ id: string }>).map((s) => s.id);
      expect(await listed(asAgent())).toEqual(expect.arrayContaining([stmts[companyId]]));
      expect(await listed(asAgent())).not.toContain(stmts[otherCompanyId]);
      expect(await listed(person(companyId))).toEqual(expect.arrayContaining([stmts[companyId], stmts[otherCompanyId]]));
      // A start from another company's statement is 404 (before the statement-link answer); from its own it starts.
      for (const who of [asAgent(), person(companyId)]) {
        const r = await call('POST', '/api/v1/banking/reconciliations', { statementId: stmts[otherCompanyId] }, who);
        expect([r.status, r.json['error']?.message], JSON.stringify(r.json)).toEqual([404, 'Bank statement not found']);
      }
      expect((await q('SELECT 1 FROM bank_statements WHERE id = $1 AND reconciliation_id IS NOT NULL', [stmts[otherCompanyId]])).length).toBe(0);
      const body = { journalLineId: crypto.randomUUID() };
      for (const who of [asAgent(), person(companyId)]) {
        const r = await call('POST', `/api/v1/banking/statement-lines/${theirs}/confirm`, body, who);
        expect([r.status, r.json['error']?.message], JSON.stringify(r.json)).toEqual([404, 'Statement line not found']);
        // Own company: past the guard (the handler refuses an unlinked line in its own words).
        const own = await call('POST', `/api/v1/banking/statement-lines/${mine}/confirm`, body, who);
        expect(own.json['error']?.message, JSON.stringify(own.json)).not.toBe('Statement line not found');
      }
      const ownStart = await call('POST', '/api/v1/banking/reconciliations', { statementId: stmts[companyId] }, asAgent());
      expect(ownStart.status, JSON.stringify(ownStart.json)).toBe(201);
    });

    it('finding 1: the AI connection reconciles its own company\'s and a shared bank account; a charge on another company\'s account is refused', async () => {
      for (const company of [companyId, null]) {
        const bank = await acct(company, 'asset', 'bank', 'Own Bank');
        const s = await call('POST', '/api/v1/banking/reconciliations', { accountId: bank, statementDate: '2026-10-31', statementEndingBalance: '0.00' }, asAgent());
        expect(s.status, `${String(company)} ${JSON.stringify(s.json)}`).toBe(201);
        const rid = s.json['reconciliation'].id as string;
        expect((await call('GET', `/api/v1/banking/reconciliations/${rid}`, undefined, asAgent())).status).toBe(200);
        expect((await call('GET', `/api/v1/banking/reconciliations?account_id=${bank}`, undefined, asAgent())).json['reconciliations'].length).toBe(1);
        const done = await call('POST', `/api/v1/banking/reconciliations/${rid}/complete`, {}, asAgent());
        expect(done.status, JSON.stringify(done.json)).toBe(200);
      }
      // A shared bank account: its charge account must be the request company's or shared.
      const shared = await acct(null, 'asset', 'bank', 'Shared Bank');
      const theirFee = await acct(otherCompanyId, 'expense', null, 'Their Fee');
      const bad = await call('POST', '/api/v1/banking/reconciliations', {
        accountId: shared, statementDate: '2026-10-31', statementEndingBalance: '-5.00',
        serviceCharge: { amount: '5.00', date: '2026-10-31', accountId: theirFee },
      }, asAgent());
      expect([bad.status, bad.json['error']?.code], JSON.stringify(bad.json)).toEqual([400, 'RECONCILE_CHARGE_ACCOUNT_INVALID']);
    });

    it('finding 2: an AI connection reads only its company\'s and shared accounts, contacts and items; people read the whole file', async () => {
      const mine = await acct(companyId, 'expense', null, 'Scope2 Mine');
      const theirs = await acct(otherCompanyId, 'expense', null, 'Scope2 Theirs');
      const shared = await acct(null, 'expense', null, 'Scope2 Shared');
      const ids = (r: Res) => (r.json['data'] as Array<{ id: string }>).map((x) => x.id);
      const listA = await call('GET', `/api/v1/accounts?search=${encodeURIComponent(`Scope2`)}&limit=100`, undefined, asAgent());
      expect(listA.status).toBe(200);
      expect(ids(listA)).toEqual(expect.arrayContaining([mine, shared]));
      expect(ids(listA)).not.toContain(theirs);
      expect(ids(await call('GET', `/api/v1/accounts?search=Scope2&limit=100`, undefined, person(companyId)))).toEqual(expect.arrayContaining([mine, shared, theirs]));
      for (const p of ['', '/ledger', '/register', '/register/summary']) {
        expect((await call('GET', `/api/v1/accounts/${theirs}${p}`, undefined, asAgent())).status, p).toBe(404);
        expect((await call('GET', `/api/v1/accounts/${shared}${p}`, undefined, asAgent())).status, p).toBe(200);
        expect((await call('GET', `/api/v1/accounts/${theirs}${p}`, undefined, person(companyId))).status, `person ${p}`).toBe(200);
      }

      const contact = async (company: string | null, name: string) => (await q<{ id: string }>(
        `INSERT INTO contacts (tenant_id, company_id, contact_type, display_name) VALUES ($1, $2, 'vendor', $3) RETURNING id`,
        [tenantId, company, `Scope2C ${name} ${stamp} ${tag()}`]))[0]!.id;
      const [cMine, cTheirs, cShared] = [await contact(companyId, 'Mine'), await contact(otherCompanyId, 'Theirs'), await contact(null, 'Shared')];
      const cl = await call('GET', `/api/v1/contacts?search=Scope2C&limit=100`, undefined, asAgent());
      expect(ids(cl)).toEqual(expect.arrayContaining([cMine, cShared]));
      expect(ids(cl)).not.toContain(cTheirs);
      expect(ids(await call('GET', `/api/v1/contacts?search=Scope2C&limit=100`, undefined, person(companyId)))).toContain(cTheirs);
      for (const p of ['', '/transactions', '/suggest-account']) {
        expect((await call('GET', `/api/v1/contacts/${cTheirs}${p}`, undefined, asAgent())).status, p).toBe(404);
        expect((await call('GET', `/api/v1/contacts/${cShared}${p}`, undefined, asAgent())).status, p).toBe(200);
      }
      expect((await call('GET', `/api/v1/contacts/${cTheirs}`, undefined, person(companyId))).status).toBe(200);

      const income = await acct(null, 'revenue', null, 'Scope2 Income');
      const item = async (company: string | null, name: string) => (await q<{ id: string }>(
        'INSERT INTO items (tenant_id, company_id, name, income_account_id) VALUES ($1, $2, $3, $4) RETURNING id',
        [tenantId, company, `Scope2I ${name} ${stamp} ${tag()}`, income]))[0]!.id;
      const [iMine, iTheirs, iShared] = [await item(companyId, 'Mine'), await item(otherCompanyId, 'Theirs'), await item(null, 'Shared')];
      const il = await call('GET', `/api/v1/items?search=Scope2I&limit=100`, undefined, asAgent());
      expect(ids(il)).toEqual(expect.arrayContaining([iMine, iShared]));
      expect(ids(il)).not.toContain(iTheirs);
      expect((await call('GET', `/api/v1/items/${iTheirs}`, undefined, asAgent())).status).toBe(404);
      expect((await call('GET', `/api/v1/items/${iShared}`, undefined, asAgent())).status).toBe(200);
      expect((await call('GET', `/api/v1/items/${iTheirs}`, undefined, person(companyId))).status).toBe(200);
    });

    it('finding 2: a shared account\'s register shows an AI connection its company\'s and company-less entries only', async () => {
      const bank = await acct(null, 'asset', 'bank', 'Scope2 Shared Bank');
      const fee = await acct(null, 'expense', null, 'Scope2 Shared Fee');
      for (const [company, amount] of [[companyId, '11.00'], [otherCompanyId, '22.00']] as const) {
        const r = await call('POST', '/api/v1/transactions', je(fee, bank, amount, `Scope2 ${amount}`), person(company));
        expect(r.status, JSON.stringify(r.json)).toBe(201);
      }
      const stamped = await q<{ company_id: string | null }>(`SELECT DISTINCT t.company_id FROM transactions t JOIN journal_lines jl ON jl.transaction_id = t.id WHERE jl.account_id = $1`, [bank]);
      expect(stamped.map((r) => r.company_id).sort()).toEqual([companyId, otherCompanyId].sort());
      const reg = (who: ReturnType<typeof asAgent> | ReturnType<typeof person>) =>
        call('GET', `/api/v1/accounts/${bank}/register?start_date=2026-01-01&end_date=2026-12-31&exact=1`, undefined, who);
      const agentReg = await reg(asAgent());
      expect(agentReg.status, JSON.stringify(agentReg.json)).toBe(200);
      expect(agentReg.json['lines'].map((l: { payment: string }) => l.payment)).toEqual(['11.0000']);
      expect(agentReg.json['endingBalance']).toBe('-11.0000');
      const personReg = await reg(person(companyId));
      expect(personReg.json['lines'].map((l: { payment: string }) => l.payment).sort()).toEqual(['11.0000', '22.0000']);
      const sum = await call('GET', `/api/v1/accounts/${bank}/register/summary?exact=1`, undefined, asAgent());
      expect([sum.json['endingBalance'], sum.json['unclearedCount']]).toEqual(['-11.0000', 1]);
    });

    it('finding 3: PUT and DELETE of another company\'s price level, and DELETE of its unit set, are 404 before a stale stamp', async () => {
      const level = (await q<{ id: string }>(`INSERT INTO price_levels (tenant_id, company_id, name, percent) VALUES ($1, $2, $3, '5') RETURNING id`,
        [tenantId, otherCompanyId, `Scope2 Level ${stamp}`]))[0]!.id;
      const set = await call('POST', '/api/v1/unit-sets', { name: `Scope2 Set ${stamp}`, baseUnitName: 'each', units: [] }, person(otherCompanyId));
      expect(set.status, JSON.stringify(set.json)).toBe(201);
      const setId = (set.json['unitSet'] ?? set.json)['id'] as string;
      for (const company of [companyId, null]) {
        const put = await call('PUT', `/api/v1/price-levels/${level}`, { name: 'x', expectedUpdatedAt: STALE }, person(company));
        expect(put.status, `${String(company)} ${JSON.stringify(put.json)}`).toBe(404);
        const del = await call('DELETE', `/api/v1/price-levels/${level}?expectedUpdatedAt=${encodeURIComponent(STALE)}`, undefined, person(company));
        expect(del.status, JSON.stringify(del.json)).toBe(404);
        const delSet = await call('DELETE', `/api/v1/unit-sets/${setId}?expectedUpdatedAt=${encodeURIComponent(STALE)}`, undefined, person(company));
        expect(delSet.status, JSON.stringify(delSet.json)).toBe(404);
      }
      const agentPut = await call('PUT', `/api/v1/price-levels/${level}`, { name: 'x', expectedUpdatedAt: STALE }, asAgent());
      expect(agentPut.status, JSON.stringify(agentPut.json)).toBe(404);
      // Its own company still gets the stale answer, then the change.
      const own = await call('PUT', `/api/v1/price-levels/${level}`, { name: 'x', expectedUpdatedAt: STALE }, person(otherCompanyId));
      expect([own.status, own.json['error']?.code]).toEqual([409, 'STALE']);
      expect((await call('DELETE', `/api/v1/unit-sets/${setId}`, undefined, person(otherCompanyId))).status).toBe(200);
    });

    it('an AI connection can\'t run a report over every company of the file (scope=consolidated is 403)', async () => {
      for (const p of ['/api/v1/reports/profit-loss?start_date=2026-01-01&end_date=2026-12-31&scope=consolidated',
        '/api/v1/reports/bank-reconciliation-summary?scope=Consolidated', '/api/v1/reports/balance-sheet?as_of_date=2026-12-31&scope=consolidated&scope=x']) {
        const r = await call('GET', p, undefined, asAgent());
        expect([r.status, code(r), reason(r)], p).toEqual([403, 'MCP_OFF_LIMITS', 'company']);
      }
      expect((await call('GET', '/api/v1/reports/profit-loss?start_date=2026-01-01&end_date=2026-12-31', undefined, asAgent())).status).toBe(200);
      expect((await call('GET', '/api/v1/reports/profit-loss?start_date=2026-01-01&end_date=2026-12-31&scope=consolidated', undefined, person(companyId))).status).toBe(200);
    });

    it('security scope 3: a bank rule of another company is 404 on writes by id (all callers, before 409 STALE) and on AI reads', async () => {
      const [fee] = await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND account_type = 'expense' AND company_id IS NULL LIMIT 1`, [tenantId]);
      const rule = async (company: string | null, tagName: string) => {
        const r = await call('POST', '/api/v1/practice/conditional-rules', {
          name: `Scope3 ${tagName} ${stamp} ${tag()}`, companyId: company,
          conditions: { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'acme' },
          actions: [{ type: 'set_account', accountId: fee!.id }],
        }, person(company ?? companyId));
        expect(r.status, JSON.stringify(r.json)).toBe(201);
        return r.json['id'] as string;
      };
      const theirs = await rule(otherCompanyId, 'Theirs');
      const shared = await rule(null, 'Shared');
      const before = (await q<Record<string, unknown>>('SELECT * FROM conditional_rules WHERE id = $1', [theirs]))[0];
      for (const who of [person(companyId), person(null), asAgent()]) {
        const label = JSON.stringify({ agent: 'key' in who, company: who.company });
        const put = await call('PUT', `/api/v1/practice/conditional-rules/${theirs}`, { name: 'changed', expectedUpdatedAt: STALE }, who);
        expect(put.status, `${label} ${JSON.stringify(put.json)}`).toBe(404);
        if (!('key' in who)) {
          const del = await call('DELETE', `/api/v1/practice/conditional-rules/${theirs}?expectedUpdatedAt=${encodeURIComponent(STALE)}`, undefined, who);
          expect(del.status, `${label} ${JSON.stringify(del.json)}`).toBe(404);
          expect((await call('POST', `/api/v1/practice/conditional-rules/${theirs}/promote`, {}, who)).status, label).toBe(404);
        }
      }
      expect((await q<Record<string, unknown>>('SELECT * FROM conditional_rules WHERE id = $1', [theirs]))[0]).toEqual(before);
      // Reads: an AI connection doesn't see it; people still do (the list shows every rule of the file).
      expect((await call('GET', `/api/v1/practice/conditional-rules/${theirs}`, undefined, asAgent())).status).toBe(404);
      const agentList = (await call('GET', '/api/v1/practice/conditional-rules', undefined, asAgent())).json['rules'] as Array<{ id: string }>;
      expect(agentList.map((r) => r.id)).toContain(shared);
      expect(agentList.map((r) => r.id)).not.toContain(theirs);
      expect((await call('GET', `/api/v1/practice/conditional-rules/${theirs}`, undefined, person(companyId))).status).toBe(200);
      // Its own company and a shared rule work.
      const own = await call('PUT', `/api/v1/practice/conditional-rules/${theirs}`, { name: `Scope3 renamed ${stamp}` }, person(otherCompanyId));
      expect(own.status, JSON.stringify(own.json)).toBe(200);
      const sharedPut = await call('PUT', `/api/v1/practice/conditional-rules/${shared}`, { name: `Scope3 shared renamed ${stamp}` }, asAgent());
      expect(sharedPut.status, JSON.stringify(sharedPut.json)).toBe(200);
    });

    it('advertises company-scope-v2', async () => {
      expect((await call('GET', '/api/v1/desktop/info')).json['capabilities']).toEqual(expect.arrayContaining(['company-scope-v2']));
    });
  });

  it('a connection with no company is 403 MCP_OFF (unbound); a removed one is 403 MCP_OFF (revoked)', async () => {
    await q('UPDATE api_keys SET allowed_companies = NULL WHERE user_id = $1', [agent.id]);
    const unbound = await call('GET', '/api/v1/accounts', undefined, asAgent());
    expect([unbound.status, code(unbound), reason(unbound)]).toEqual([403, 'MCP_OFF', 'unbound']);
    await q('UPDATE api_keys SET allowed_companies = $1 WHERE user_id = $2', [companyId, agent.id]);
    expect((await call('GET', '/api/v1/accounts', undefined, asAgent())).status).toBe(200);

    // mcp-store-v1: a revoke waits for applying rows; the auto-bound ones never finish.
    await closeAutoBound(dbm.db, agent.id);
    expect((await call('DELETE', `/api/v1/mcp-connections/${agent.id}`)).status).toBe(200);
    for (const p of ['/api/v1/accounts', '/api/v1/company']) {
      const r = await call('GET', p, undefined, asAgent());
      expect([r.status, code(r), reason(r)], p).toEqual([403, 'MCP_OFF', 'revoked']);
    }
  });
});
