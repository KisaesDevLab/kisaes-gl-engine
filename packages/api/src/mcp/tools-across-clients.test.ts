// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// get_clients_overview. Every client gets its own cash amount, so a figure
// that leaks from a client that must stay shut is found in the answer text.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';

vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));
import { db, pool } from '../db/index.js';
import {
  accountantCompanyExclusions, accounts, bankConnections, bankFeedItems, companies, contacts, documentRequests, findings, mcpRequestLog, portalContacts,
} from '../db/schema/index.js';
import { createBill } from '../services/bill.service.js';
import { setFlag } from '../services/feature-flags.service.js';
import { createInvoice } from '../services/invoice.service.js';
import * as ledger from '../services/ledger.service.js';
import { setUserPermissions } from '../services/permission.service.js';
import { getSuspenseAccountId } from '../services/system-accounts.service.js';
import {
  addCompany, callTool, cleanMcpDb, data, failure, grant, makeClient, makeKey, makeStaff, setUpSystem, type TestClient,
} from './practice-test-kit.js';

const TOOL = 'get_clients_overview';
const FLAGS = ['CLOSE_REVIEW_V1', 'UNCATEGORIZED_REVIEW_V1', 'RECURRING_DOC_REQUESTS_V1'] as const;
const MAY = { month: '2026-05-01' };
const PARTS = ['close', 'uncategorized', 'document_requests', 'cash', 'receivables', 'payables', 'profit'];

type Line = Record<string, unknown> & { company_name: string; not_shown?: Record<string, { code: string; reason: string }> };
interface Overview {
  clients: Line[]; left_out: Array<{ company_name: string; code: string; reason: string }>;
  total: number; next_offset: number | null; not_covered_by_key: number; profit_period: Record<string, string>;
}

let alpha: TestClient;
let staff = '';
let key = '';

const overview = async (token = key, args: Record<string, unknown> = MAY) => data<Overview>(await callTool(token, TOOL, { limit: 25, ...args }));
const line = (o: Overview, name: string) => o.clients.find((c) => c.company_name === name)!;
const codes = (l: Line) => Object.fromEntries(Object.entries(l.not_shown ?? {}).map(([k, v]) => [k, v.code]));

async function account(tenantId: string, where: ReturnType<typeof sql>): Promise<string> {
  const [a] = await db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.tenantId, tenantId), where)).limit(1);
  return a!.id;
}

/** Cash sale of `cash`, an open invoice of 611.11 and an open bill of 322.22, all in May 2026. */
async function books(c: TestClient, cash: string, companyId = c.companyId): Promise<void> {
  const [bank, income, expense] = await Promise.all([
    account(c.tenantId, sql`account_type = 'asset' AND detail_type = 'bank'`), account(c.tenantId, sql`account_type = 'revenue'`),
    account(c.tenantId, sql`account_type = 'expense' AND system_tag IS NULL`),
  ]);
  await ledger.postTransaction(c.tenantId, {
    txnType: 'journal_entry', txnDate: '2026-05-15', total: cash,
    lines: [{ accountId: bank, debit: cash, credit: '0' }, { accountId: income, debit: '0', credit: cash }],
  }, c.ownerId, companyId);
  const [who] = await db.insert(contacts).values({ tenantId: c.tenantId, displayName: 'Both Ways', contactType: 'both' }).returning();
  await createInvoice(c.tenantId, {
    contactId: who!.id, txnDate: '2026-05-15', lines: [{ accountId: income, quantity: '1', unitPrice: '611.11' }],
  }, c.ownerId, companyId);
  await createBill(c.tenantId, {
    contactId: who!.id, txnDate: '2026-05-15', dueDate: '2026-06-15', lines: [{ accountId: expense, amount: '322.22' }],
  }, c.ownerId, companyId);
}

beforeAll(async () => {
  await cleanMcpDb();
  await db.execute(sql`TRUNCATE firms CASCADE`);
  await setUpSystem();
  alpha = await makeClient('Alpha', FLAGS);
  await books(alpha, '7341.25');
  staff = await makeStaff(alpha);
  key = await makeKey(staff, alpha.tenantId, 'all');

  const finding = (over: Partial<typeof findings.$inferInsert> = {}) => db.insert(findings).values({
    tenantId: alpha.tenantId, companyId: alpha.companyId, checkKey: 'round_dollar_above_threshold', severity: 'med',
    periodStart: '2026-05-01', periodEnd: '2026-06-01', payload: {}, ...over,
  });
  await finding(); await finding(); await finding({ status: 'resolved' });

  const bank = await account(alpha.tenantId, sql`account_type = 'asset' AND detail_type = 'bank'`);
  const [conn] = await db.insert(bankConnections).values({ tenantId: alpha.tenantId, companyId: alpha.companyId, accountId: bank }).returning();
  await db.insert(bankFeedItems).values([1, 2, 3].map((n) => ({
    tenantId: alpha.tenantId, companyId: alpha.companyId, bankConnectionId: conn!.id, feedDate: '2026-05-20', description: `Line ${n}`, amount: '5.00',
  })));
  const suspense = await getSuspenseAccountId(alpha.tenantId, alpha.companyId, alpha.ownerId);
  const income = await account(alpha.tenantId, sql`account_type = 'revenue'`);
  // In June, on two profit accounts: May's figures and June's profit stay as they are.
  await ledger.postTransaction(alpha.tenantId, {
    txnType: 'journal_entry', txnDate: '2026-06-10', total: '9.00',
    lines: [{ accountId: suspense, debit: '9.00', credit: '0' }, { accountId: income, debit: '0', credit: '9.00' }],
  }, alpha.ownerId, alpha.companyId);

  const [ann] = await db.insert(portalContacts).values({ tenantId: alpha.tenantId, email: 'ann@example.com' }).returning();
  const ask = (dueDate: Date) => ({
    tenantId: alpha.tenantId, companyId: alpha.companyId, contactId: ann!.id, documentType: 'bank_statement', description: 'Statement', periodLabel: '2026-05', dueDate,
  });
  await db.insert(documentRequests).values([ask(new Date('2020-01-01')), ask(new Date('2090-01-01'))]);
}, 90_000);

afterAll(async () => {
  await db.execute(sql`TRUNCATE firms CASCADE`);
  await cleanMcpDb();
  await pool.end();
});

describe(TOOL, () => {
  it('shows every part of a client, money as decimal strings', async () => {
    const o = await overview();
    expect(o.clients).toEqual([{
      company_id: alpha.companyId, company_name: 'Alpha Co',
      close: { status: 'not_started', open_findings: 2, checks_were_run: false },
      uncategorized: { bank_lines_not_posted: 3, transactions_in_suspense: 1 },
      document_requests: { overdue: 1, open: 2, received_not_reviewed: 0 },
      cash: '7341.2500', receivables: '611.1100', payables: '322.2200', profit: '7630.1400',
    }]);
    expect(o).toMatchObject({ profit_period: { start_date: '2026-05-01', end_date: '2026-05-31', basis: 'accrual' }, left_out: [], total: 1, next_offset: null });
  });

  it('follows the period asked for, and refuses one that makes no sense', async () => {
    const june = line(await overview(key, { ...MAY, start_date: '2026-06-01', end_date: '2026-06-30' }), 'Alpha Co');
    expect(june).toMatchObject({ profit: '0.0000', payables: '322.2200' });
    for (const bad of [{ start_date: '2026-05-01' }, { start_date: '2026-06-01', end_date: '2026-05-01' }, { start_date: '2026-02-01', end_date: '2026-02-31' }]) {
      expect(failure(await callTool(key, TOOL, { ...MAY, ...bad })), JSON.stringify(bad)).toMatch(/^INVALID_PARAMS/);
    }
    expect(failure(await callTool(key, TOOL, { month: '2026-05-02' }))).toMatch(/^INVALID_PARAMS/);
  });

  it('never shows a figure of a client that is shut to the person', async () => {
    const userId = await makeStaff(alpha);
    const token = await makeKey(userId, alpha.tenantId, 'all');
    const shut: Record<string, [amount: string, code: string | null]> = {
      McpOff: ['91001.01', 'MCP_DISABLED'], NoConsent: ['92002.02', 'AI_NOT_OPTED_IN'], Hidden: ['93003.03', 'SENSITIVE_HIDDEN'],
      ReadOnly: ['94004.04', 'PRACTICE_STAFF_ONLY'], OtherFirm: ['95005.05', null], Excluded: ['96006.06', null], NoRight: ['97007.07', null],
    };
    const made: Record<string, TestClient> = {};
    for (const [name, [amount]] of Object.entries(shut)) {
      made[name] = await makeClient(name, FLAGS);
      await books(made[name]!, amount);
      if (name !== 'OtherFirm') await grant(userId, made[name]!, name === 'ReadOnly' ? 'readonly' : name === 'Hidden' || name === 'NoRight' ? 'bookkeeper' : 'accountant');
    }
    await db.update(companies).set({ mcpEnabled: false }).where(eq(companies.id, made['McpOff']!.companyId));
    await db.update(companies).set({ aiEnabled: false }).where(eq(companies.id, made['NoConsent']!.companyId));
    await db.update(accounts).set({ isSensitive: true }).where(eq(accounts.id, await account(made['Hidden']!.tenantId, sql`account_type = 'expense'`)));
    // Allowed every figure, but not the hidden account.
    await setUserPermissions(made['Hidden']!.tenantId, userId, { overrides: {
      banking: 'full', contacts: 'full', dashboard: 'view', reports: 'view', financial_reports: 'view', invoices: 'full', bills: 'full', sensitive_accounts: 'none',
    } });
    await db.insert(accountantCompanyExclusions).values({ userId, companyId: made['Excluded']!.companyId });
    await setUserPermissions(made['NoRight']!.tenantId, userId, { overrides: {
      banking: 'none', contacts: 'none', dashboard: 'none', reports: 'none', financial_reports: 'none', invoices: 'none', bills: 'none',
    } });

    const o = await overview(token);
    const said = JSON.stringify(o);
    for (const [amount] of Object.values(shut)) expect(said).not.toContain(amount.slice(0, 5));
    expect(o.clients.map((c) => c.company_name)).toEqual(['Alpha Co', 'NoRight Co']);
    const none = line(o, 'NoRight Co');
    for (const part of PARTS) expect(none[part], part).toBeNull();
    expect(codes(none)).toEqual(Object.fromEntries(PARTS.map((p) => [p, 'PERMISSION_DENIED'])));
    expect(Object.fromEntries(o.left_out.map((e) => [e.company_name, e.code]))).toEqual(
      Object.fromEntries(Object.entries(shut).filter(([, [, c]]) => c).map(([n, [, c]]) => [`${n} Co`, c])));
    expect(said).not.toContain('OtherFirm');
    expect(said).not.toContain('Excluded');

    const logged = await db.select().from(mcpRequestLog).where(and(eq(mcpRequestLog.userId, userId), eq(mcpRequestLog.toolName, TOOL)));
    expect(logged.map((r) => r.companyId).filter(Boolean).sort()).toEqual([alpha.companyId, made['NoRight']!.companyId].sort());
  }, 90_000);

  it('leaves out only the part whose permission or feature is missing', async () => {
    const userId = await makeStaff(alpha, 'bookkeeper');
    const token = await makeKey(userId, alpha.tenantId, 'practice_read,read,reports');
    const without: Array<[Record<string, 'none'>, string[]]> = [
      [{ banking: 'none' }, ['close', 'uncategorized']], [{ contacts: 'none' }, ['document_requests']], [{ dashboard: 'none' }, ['cash', 'receivables', 'payables']],
      [{ financial_reports: 'none' }, ['profit']], [{ reports: 'none' }, ['profit']],
    ];
    const all = { banking: 'view', contacts: 'view', dashboard: 'view', invoices: 'view', bills: 'view', reports: 'view', financial_reports: 'view' } as const;
    for (const [overrides, parts] of without) {
      await setUserPermissions(alpha.tenantId, userId, { overrides: { ...all, ...overrides } });
      const l = line(await overview(token), 'Alpha Co');
      expect(codes(l), JSON.stringify(overrides)).toEqual(Object.fromEntries(parts.map((p) => [p, 'PERMISSION_DENIED'])));
      for (const part of PARTS) expect(l[part] === null, `${JSON.stringify(overrides)} ${part}`).toBe(parts.includes(part));
    }

    for (const flag of FLAGS) await setFlag(alpha.tenantId, flag, { enabled: false });
    const l = line(await overview(), 'Alpha Co');
    for (const flag of FLAGS) await setFlag(alpha.tenantId, flag, { enabled: true });
    expect(codes(l)).toEqual({ close: 'FEATURE_OFF', uncategorized: 'FEATURE_OFF', document_requests: 'FEATURE_OFF' });
    expect(l).toMatchObject({ close: null, uncategorized: null, document_requests: null, cash: '7341.2500' });
  });

  it('shows no balance to a connection that lacks the scope of the single-client report', async () => {
    const l = line(await overview(await makeKey(staff, alpha.tenantId, 'practice_read')), 'Alpha Co');
    expect(codes(l)).toEqual({ cash: 'SCOPE_DENIED', receivables: 'SCOPE_DENIED', payables: 'SCOPE_DENIED', profit: 'SCOPE_DENIED' });
    expect(l).toMatchObject({ close: { open_findings: 2 }, cash: null, profit: null });
    expect(failure(await callTool(await makeKey(staff, alpha.tenantId, 'read,reports'), TOOL, MAY))).toMatch(/^SCOPE_DENIED/);
  });

  it('is closed to portal users', async () => {
    const o = await overview(await makeKey(await makeStaff(alpha, 'owner', 'client'), alpha.tenantId, 'all'));
    expect(o).toMatchObject({ clients: [], left_out: [{ code: 'FEATURE_NOT_AVAILABLE' }] });
  });

  it('keeps companies that share a file apart', async () => {
    const twin = await makeClient('Twin', FLAGS);
    const second = await addCompany(twin, 'Second Co');
    await books(twin, '1000.00');
    await books(twin, '50.00', second);
    const o = await overview(await makeKey(await makeStaff(twin), twin.tenantId, 'all'));
    expect(line(o, 'Twin Co')).toMatchObject({ profit: '1288.8900', cash: null, receivables: null, payables: null });
    expect(codes(line(o, 'Twin Co'))).toEqual({ cash: 'SHARED_FILE', receivables: 'SHARED_FILE', payables: 'SHARED_FILE' });
    expect(line(o, 'Second Co')).toMatchObject({ profit: '338.8900', cash: null, receivables: null, payables: null });
  }, 60_000);

  it('pages, and a restricted key covers only its own clients', async () => {
    const userId = await makeStaff(alpha);
    const bravo = await makeClient('Bravo', FLAGS);
    await grant(userId, bravo, 'accountant');
    const token = await makeKey(userId, alpha.tenantId, 'all');
    const first = await overview(token, { ...MAY, limit: 1, offset: 0 });
    expect(first).toMatchObject({ total: 2, next_offset: 1, clients: [{ company_name: 'Alpha Co' }] });
    expect(await overview(token, { ...MAY, limit: 1, offset: 1 })).toMatchObject({ next_offset: null, clients: [{ company_name: 'Bravo Co' }] });
    // The cost of one more client, all checks included.
    const spy = vi.spyOn(pool, 'query');
    await overview(token, { ...MAY, limit: 1 });
    const one = spy.mock.calls.length;
    spy.mockClear();
    await overview(token, { ...MAY, limit: 2 });
    const perClient = spy.mock.calls.length - one;
    spy.mockRestore();
    console.info(`[overview] queries per client: ${perClient}`);
    expect(perClient).toBeGreaterThan(0);
    expect(perClient).toBeLessThanOrEqual(35);

    const narrow = await overview(await makeKey(userId, alpha.tenantId, 'all', bravo.companyId));
    expect(narrow).toMatchObject({ total: 1, not_covered_by_key: 1 });
    expect(JSON.stringify(narrow)).not.toContain('Alpha');
  });
});
