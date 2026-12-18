// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// POST /accounts/merge (account-merge-v1, U-31): the source's postings and
// references move to the target in one transaction, the trial balance of
// every period is unchanged, budgets combine, each refusal changes nothing,
// the closing date applies (423 / 403 / override), stale stamps are 409 and
// another tenant's data is never touched.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import bcrypt from 'bcrypt';
import DecimalLib from 'decimal.js';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, auditLog, companies, journalLines, transactions, contacts } from '../db/schema/index.js';
import { accountsRouter } from './accounts.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';
import * as ledger from '../services/ledger.service.js';
import { buildTrialBalance } from '../services/report.service.js';
import { ACCOUNT_REFS } from '../services/account-merge-refs.js';

const Decimal = DecimalLib.default || DecimalLib;
type Decimal = InstanceType<typeof Decimal>;

const CLOSING_PHRASE = ['acct', 'merge', 'phrase', '4'].join('-');
const WRONG_PHRASE = ['nope', '22'].join('-');

let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];
const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);

function request(method: string, pathname: string, token: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  return new Promise<{ status: number; json: any; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
        ...extraHeaders,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null, headers: res.headers }); }
        catch { resolve({ status: res.statusCode ?? 0, json: raw, headers: res.headers }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** Best-effort cleanup of everything a test tenant wrote (tables with tenant_id; FK order by retrying). */
async function cleanTenant(tid: string) {
  const tables = (await db.execute(sql`
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND c.table_name NOT IN ('tenants', 'users')`)).rows as Array<{ table_name: string }>;
  await db.execute(sql`DELETE FROM budget_periods WHERE budget_id IN (SELECT id FROM budgets WHERE tenant_id = ${tid})`);
  await db.execute(sql`DELETE FROM budget_lines WHERE budget_id IN (SELECT id FROM budgets WHERE tenant_id = ${tid})`);
  let left = tables.map((t) => t.table_name);
  for (let pass = 0; pass < 6 && left.length > 0; pass++) {
    const failed: string[] = [];
    for (const t of left) {
      try { await db.execute(sql`DELETE FROM ${sql.identifier(t)} WHERE tenant_id = ${tid}`); } catch { failed.push(t); }
    }
    left = failed;
  }
  try {
    await db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${tid})`);
    await db.execute(sql`DELETE FROM users WHERE tenant_id = ${tid}`);
    await db.execute(sql`DELETE FROM tenants WHERE id = ${tid}`);
  } catch { /* another test file's fixtures may still name the tenant; left for the database reset */ }
}

interface Setup {
  tenantId: string; userId: string; token: string; companyId: string;
  bankId: string; keep: string; dup: string; other: string; income: string;
}

async function newAccount(tenantId: string, companyId: string | null, name: string, accountType: string, detailType: string | null, extra: Partial<typeof accounts.$inferInsert> = {}) {
  const [a] = await db.insert(accounts).values({
    tenantId, companyId, name: `${name} ${suffix()}`, accountType, detailType,
    accountNumber: String(70000 + Math.floor(Math.random() * 29999)), ...extra,
  }).returning();
  return a!;
}

async function setup(): Promise<Setup> {
  const reg = await authService.register({
    email: `acct-merge-${suffix()}@example.com`, password: 'password123',
    displayName: 'Owner', companyName: `Acct Merge ${suffix()}`,
  });
  const tenantId = reg.user.tenantId;
  tenantIds.push(tenantId);
  const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  const bank = await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.detailType, 'bank')) });
  const keep = await newAccount(tenantId, bank!.companyId, 'Office Supplies', 'expense', 'office_expenses');
  const dup = await newAccount(tenantId, bank!.companyId, 'Supplies (dup)', 'expense', 'office_expenses');
  const other = await newAccount(tenantId, bank!.companyId, 'Rent', 'expense', 'rent_or_lease');
  const income = await newAccount(tenantId, bank!.companyId, 'Sales', 'revenue', null);
  return {
    tenantId, userId: reg.user.id, token: reg.tokens.accessToken, companyId: company!.id,
    bankId: bank!.id, keep: keep.id, dup: dup.id, other: other.id, income: income.id,
  };
}

let s: Setup;

async function post(date: string, lines: Array<{ accountId: string; debit?: string; credit?: string }>, tenant: Setup = s) {
  return ledger.postTransaction(tenant.tenantId, {
    txnType: 'journal_entry', txnDate: date, memo: 'merge test',
    lines: lines.map((l) => ({ accountId: l.accountId, debit: l.debit ?? '0', credit: l.credit ?? '0' })),
  } as Parameters<typeof ledger.postTransaction>[1], tenant.userId, tenant.companyId);
}

async function account(id: string) {
  return (await db.query.accounts.findFirst({ where: eq(accounts.id, id) }))!;
}

async function linesOn(accountId: string) {
  return db.select().from(journalLines).where(eq(journalLines.accountId, accountId));
}

async function closeBooks(withPassword: boolean) {
  await db.update(companies).set({
    lockDate: '2026-06-30',
    ...(withPassword ? { closingPasswordHash: await bcrypt.hash(CLOSING_PHRASE, 4) } : {}),
  }).where(eq(companies.id, s.companyId));
}

function afterOf(row: { afterData: unknown }): any {
  return typeof row.afterData === 'string' ? JSON.parse(row.afterData) : row.afterData;
}

async function mergeAudits(tenantId = s.tenantId) {
  const rows = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'account')));
  return rows.filter((r) => afterOf(r)?.merged_into);
}

const merge = (body: Record<string, unknown>, token = s.token, headers: Record<string, string> = {}) =>
  request('POST', '/api/v1/accounts/merge', token, body, headers);

/** Two new accounts of one kind whose ids sort source after target (the order a text replace of keyed JSON got wrong). */
async function orderedPair(name: string, accountType: string, detailType: string | null) {
  const co = (await account(s.bankId)).companyId;
  for (;;) {
    const a = await newAccount(s.tenantId, co, `${name} A`, accountType, detailType);
    const b = await newAccount(s.tenantId, co, `${name} B`, accountType, detailType);
    if (a.id !== b.id) return a.id > b.id ? { source: a, target: b } : { source: b, target: a };
  }
}

/** account id -> net (debit - credit) exact, per period, from the engine's trial balance. */
async function trialBalances(periods: Array<[string, string]>) {
  const out: Array<{ nets: Map<string, Decimal>; debits: string; credits: string }> = [];
  for (const [from, to] of periods) {
    const tb = await buildTrialBalance(s.tenantId, from, to, s.companyId, null, 'accrual', { exactAmounts: true });
    const nets = new Map<string, Decimal>();
    for (const r of tb.data as Array<{ accountId?: string | null; netExact?: string }>) {
      if (r.accountId) nets.set(r.accountId, new Decimal(r.netExact ?? '0'));
    }
    out.push({ nets, debits: String(tb.totalDebits), credits: String(tb.totalCredits) });
  }
  return out;
}

beforeEach(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/accounts', accountsRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
  s = await setup();
});

afterEach(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  while (tenantIds.length) await cleanTenant(tenantIds.pop()!);
});

describe('account merge moves postings (U-31)', () => {
  it('keeps every period\'s trial balance, moves the lines and recomputes both balances', async () => {
    await post('2026-01-15', [{ accountId: s.dup, debit: '100.0000' }, { accountId: s.bankId, credit: '100.0000' }]);
    const both = await post('2026-02-10', [
      { accountId: s.dup, debit: '40.2500' }, { accountId: s.keep, debit: '9.7500' }, { accountId: s.bankId, credit: '50.0000' },
    ]);
    await post('2026-03-05', [{ accountId: s.keep, debit: '10.0000' }, { accountId: s.bankId, credit: '10.0000' }]);
    await post('2026-03-20', [{ accountId: s.other, debit: '700.0000' }, { accountId: s.bankId, credit: '700.0000' }]);
    const periods: Array<[string, string]> = [
      ['2026-01-01', '2026-01-31'], ['2026-02-01', '2026-02-28'], ['2026-03-01', '2026-03-31'], ['2026-01-01', '2026-12-31'],
    ];
    const before = await trialBalances(periods);
    const dupBefore = await account(s.dup);

    const res = await merge({ sourceId: s.dup, targetId: s.keep });
    expect(res.status).toBe(200);
    expect(res.json.account.id).toBe(s.keep);
    expect(res.json.moved['journal_lines.account_id']).toBe(2);
    expect(res.json.transactions).toBe(2);
    expect(res.json.closedPeriodOverride).toBe(false);

    const after = await trialBalances(periods);
    for (let i = 0; i < periods.length; i++) {
      const b = before[i]!;
      const a = after[i]!;
      expect(a.debits).toBe(b.debits);
      expect(a.credits).toBe(b.credits);
      const ids = new Set([...b.nets.keys(), ...a.nets.keys()]);
      for (const id of ids) {
        const was = b.nets.get(id) ?? new Decimal(0);
        const now = a.nets.get(id) ?? new Decimal(0);
        if (id === s.dup) expect(now.toFixed(4)).toBe('0.0000');
        else if (id === s.keep) expect(now.toFixed(4)).toBe(was.plus(b.nets.get(s.dup) ?? 0).toFixed(4));
        else expect(now.toFixed(4)).toBe(was.toFixed(4));
      }
    }

    // Lines moved as they are: the February entry still has three lines, two now on the kept account.
    const feb = await db.select().from(journalLines).where(eq(journalLines.transactionId, both.id));
    expect(feb).toHaveLength(3);
    expect(feb.filter((l) => l.accountId === s.keep).map((l) => l.debit).sort()).toEqual(['40.2500', '9.7500']);
    expect(await linesOn(s.dup)).toEqual([]);

    const kept = await account(s.keep);
    const gone = await account(s.dup);
    expect(new Decimal(kept.balance ?? '0').toFixed(4)).toBe('160.0000');
    expect(new Decimal(gone.balance ?? '0').toFixed(4)).toBe('0.0000');
    expect(gone.isActive).toBe(false);
    expect(gone.name).toBe(dupBefore.name);
    expect(gone.accountNumber).toBe(dupBefore.accountNumber);

    const audits = await mergeAudits();
    expect(audits).toHaveLength(1);
    const audit = afterOf(audits[0]!);
    expect(audit.merged_into).toBe(s.keep);
    expect(audit.moved['journal_lines.account_id']).toBe(2);
    expect(audit.transactions.count).toBe(2);
    expect(audit.balances).toMatchObject({ sourceAfter: expect.stringMatching(/^0(\.0+)?$/) });
    expect(audit.closedPeriodOverride).toBeNull();
  });

  it('re-points references, combines budgets and keeps the target\'s row on a key clash', async () => {
    await post('2026-04-02', [{ accountId: s.dup, debit: '5.0000' }, { accountId: s.bankId, credit: '5.0000' }]);
    const t = s.tenantId;
    const [vendor] = await db.insert(contacts).values({ tenantId: t, contactType: 'vendor', displayName: `V ${suffix()}`, defaultExpenseAccountId: s.dup }).returning();
    const rule = (await db.execute(sql`INSERT INTO bank_rules (tenant_id, company_id, name, assign_account_id)
      VALUES (${t}, ${s.companyId}, 'Office', ${s.dup}) RETURNING id`)).rows[0] as { id: string };
    await db.update(companies).set({ writeOffAccountId: s.dup }).where(eq(companies.id, s.companyId));
    const child = await newAccount(t, (await account(s.dup)).companyId, 'Paper', 'expense', 'office_expenses', { parentId: s.dup });
    // Budgets: both accounts in one budget combine; a period only the source has moves.
    const budget = (await db.execute(sql`INSERT INTO budgets (tenant_id, name, fiscal_year) VALUES (${t}, 'FY26', 2026) RETURNING id, version`)).rows[0] as { id: string; version: number };
    await db.execute(sql`INSERT INTO budget_lines (budget_id, account_id, month_1) VALUES (${budget.id}, ${s.keep}, '100.1000')`);
    await db.execute(sql`INSERT INTO budget_lines (budget_id, account_id, month_1, month_2) VALUES (${budget.id}, ${s.dup}, '50.5000', '10.0000')`);
    await db.execute(sql`INSERT INTO budget_periods (budget_id, account_id, period_index, amount) VALUES
      (${budget.id}, ${s.keep}, 1, '100.1000'), (${budget.id}, ${s.dup}, 1, '50.5000'), (${budget.id}, ${s.dup}, 2, '10.0000')`);
    // A unique mapping both accounts have: the target's stays, the source's is dropped.
    await db.execute(sql`INSERT INTO vendor_1099_account_mappings (tenant_id, account_id, form_box) VALUES (${t}, ${s.keep}, 'NEC-1'), (${t}, ${s.dup}, 'MISC-1')`);
    // JSON holders: a saved filter (text JSON) and the TB equity roles (keyed by account id).
    await db.execute(sql`INSERT INTO saved_report_filters (tenant_id, company_id, name, report_type, filters)
      VALUES (${t}, ${s.companyId}, 'Supplies', 'general_ledger', ${JSON.stringify({ accountIds: [s.dup.toUpperCase(), s.other] })})`);
    // A filter on both accounts names the kept one once.
    await db.execute(sql`INSERT INTO saved_report_filters (tenant_id, company_id, name, report_type, filters)
      VALUES (${t}, ${s.companyId}, 'Both', 'general_ledger', ${JSON.stringify({ accountIds: [s.keep, s.dup] })})`);
    await db.execute(sql`INSERT INTO company_tax_profiles (tenant_id, company_id, return_form, equity_roles)
      VALUES (${t}, ${s.companyId}, '1120S', ${JSON.stringify({ [s.dup]: 'distributions' })}::jsonb)`);
    // A tenant rule (jsonb actions), a statement override on both accounts (nullable key: the target's wins)
    // and a saved standard report filtered on the source (report-refs-v1, versioned).
    const ruleRow = (await db.execute(sql`INSERT INTO conditional_rules (tenant_id, name, conditions, actions, scope, owner_user_id)
      VALUES (${t}, 'Supplies', ${JSON.stringify({ type: 'leaf', field: 'descriptor', operator: 'contains', value: 'paper' })}::jsonb,
        ${JSON.stringify([{ type: 'set_account', accountId: s.dup }])}::jsonb, 'tenant_user', ${s.userId}) RETURNING id`)).rows[0] as { id: string };
    await db.execute(sql`INSERT INTO fs_cash_flow_overrides (tenant_id, company_id, account_id, classification)
      VALUES (${t}, ${s.companyId}, ${s.keep}, 'operating'), (${t}, ${s.companyId}, ${s.dup}, 'investing')`);
    const report = (await db.execute(sql`INSERT INTO report_definitions (tenant_id, company_id, name, kind, definition_json)
      VALUES (${t}, ${s.companyId}, 'Supplies GL', 'standard',
        ${JSON.stringify({ schemaVersion: 1, kind: 'standard', reportKey: 'general-ledger', options: { filters: { accountIds: [s.dup] } } })}::jsonb)
      RETURNING id`)).rows[0] as { id: string };

    const res = await merge({ sourceId: s.dup, targetId: s.keep });
    expect(res.status).toBe(200);
    expect(res.json.moved).toMatchObject({
      'contacts.default_expense_account_id': 1, 'bank_rules.assign_account_id': 1, 'companies.write_off_account_id': 1,
      'accounts.parent_id': 1, 'budget_lines.account_id': 1, 'budget_periods.account_id': 2,
      'saved_report_filters.filters': 2, 'company_tax_profiles.equity_roles': 1,
      'conditional_rules.actions': 1, 'report_definitions.definition_json': 1,
    });
    expect(res.json.dropped).toEqual({ 'vendor_1099_account_mappings.account_id': 1, 'fs_cash_flow_overrides.account_id': 1 });
    const ruleAfter = (await db.execute(sql`SELECT actions FROM conditional_rules WHERE id = ${ruleRow.id}`)).rows[0] as { actions: unknown };
    expect(ruleAfter.actions).toEqual([{ type: 'set_account', accountId: s.keep }]);
    const cf = (await db.execute(sql`SELECT account_id, classification FROM fs_cash_flow_overrides WHERE tenant_id = ${t}`)).rows;
    expect(cf).toEqual([{ account_id: s.keep, classification: 'operating' }]);
    const def = (await db.execute(sql`SELECT definition_json, version FROM report_definitions WHERE id = ${report.id}`)).rows[0] as { definition_json: any; version: number };
    expect(def.definition_json.options.filters.accountIds).toEqual([s.keep]);
    expect(def.version).toBe(2);

    expect((await db.query.contacts.findFirst({ where: eq(contacts.id, vendor!.id) }))!.defaultExpenseAccountId).toBe(s.keep);
    expect(((await db.execute(sql`SELECT assign_account_id FROM bank_rules WHERE id = ${rule.id}`)).rows[0] as { assign_account_id: string }).assign_account_id).toBe(s.keep);
    expect((await db.query.companies.findFirst({ where: eq(companies.id, s.companyId) }))!.writeOffAccountId).toBe(s.keep);
    expect((await account(child.id)).parentId).toBe(s.keep);
    const lines = (await db.execute(sql`SELECT account_id, month_1::text AS m1, month_2::text AS m2 FROM budget_lines WHERE budget_id = ${budget.id}`)).rows as Array<{ account_id: string; m1: string; m2: string }>;
    expect(lines).toEqual([{ account_id: s.keep, m1: '150.6000', m2: '10.0000' }]);
    const cells = (await db.execute(sql`SELECT account_id, period_index, amount::text AS amount FROM budget_periods WHERE budget_id = ${budget.id} ORDER BY period_index`)).rows;
    expect(cells).toEqual([
      { account_id: s.keep, period_index: 1, amount: '150.6000' },
      { account_id: s.keep, period_index: 2, amount: '10.0000' },
    ]);
    const maps = (await db.execute(sql`SELECT account_id, form_box FROM vendor_1099_account_mappings WHERE tenant_id = ${t}`)).rows;
    expect(maps).toEqual([{ account_id: s.keep, form_box: 'NEC-1' }]);
    const filters = (await db.execute(sql`SELECT name, filters FROM saved_report_filters WHERE tenant_id = ${t} ORDER BY name`)).rows as Array<{ filters: string }>;
    expect(filters.map((f) => JSON.parse(f.filters))).toEqual([{ accountIds: [s.keep] }, { accountIds: [s.keep, s.other] }]);
    // U-203: the budget's version moved, so a grid read before the merge can not write the old cells back.
    const bv = (await db.execute(sql`SELECT version FROM budgets WHERE id = ${budget.id}`)).rows[0] as { version: number };
    expect(bv.version).toBe(budget.version + 1);
    const roles = (await db.execute(sql`SELECT equity_roles FROM company_tax_profiles WHERE tenant_id = ${t}`)).rows[0] as { equity_roles: unknown };
    expect(roles.equity_roles).toEqual({ [s.keep]: 'distributions' });

    // Sweep: outside history, the chart row itself and change logs, nothing names the merged account any more.
    const leave = new Set(['accounts', 'audit_log', ...ACCOUNT_REFS.filter((r) => r.action === 'leave').map((r) => r.table)]);
    const tables = (await db.execute(sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).rows as Array<{ table_name: string }>;
    const naming: string[] = [];
    for (const { table_name } of tables) {
      if (leave.has(table_name)) continue;
      const r = await db.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table_name)} x WHERE position(${s.dup} in lower(x::text)) > 0`);
      if ((r.rows[0] as { n: number }).n > 0) naming.push(table_name);
    }
    expect(naming).toEqual([]);
  });

  it('merges a bank register into another one, with the check settings default', async () => {
    const bank2 = await newAccount(s.tenantId, (await account(s.bankId)).companyId, 'Old Checking', 'asset', 'checking');
    await post('2026-05-01', [{ accountId: bank2.id, debit: '25.0000' }, { accountId: s.income, credit: '25.0000' }]);
    await db.execute(sql`UPDATE companies SET check_settings = jsonb_set(COALESCE(check_settings, '{}'::jsonb), '{defaultBankAccountId}', to_jsonb(${bank2.id}::text)) WHERE id = ${s.companyId}`);
    // The seeded bank account is built in (refused); merge into another, ordinary bank account.
    const kept = await newAccount(s.tenantId, bank2.companyId, 'Checking', 'asset', 'bank');
    const res = await merge({ sourceId: bank2.id, targetId: kept.id });
    expect(res.status).toBe(200);
    const co = (await db.execute(sql`SELECT check_settings->>'defaultBankAccountId' AS d FROM companies WHERE id = ${s.companyId}`)).rows[0] as { d: string };
    expect(co.d).toBe(kept.id);
    expect(await linesOn(bank2.id)).toEqual([]);
  });

  it('check settings keyed by account: the higher next check number and the target\'s layout (source id sorts last)', async () => {
    const { source, target } = await orderedPair('Checking', 'asset', 'checking');
    expect(source.id > target.id).toBe(true);
    const settings = {
      nextCheckNumbers: { [target.id]: 1012, [source.id]: 2051, [s.bankId]: 7 },
      layouts: { [target.id]: { format: 'voucher', note: 'target' }, [source.id]: { format: 'standard', note: 'source' } },
      defaultBankAccountId: source.id,
      printMicrLine: true,
    };
    await db.execute(sql`UPDATE companies SET check_settings = ${JSON.stringify(settings)}::jsonb WHERE id = ${s.companyId}`);
    const res = await merge({ sourceId: source.id, targetId: target.id });
    expect(res.status).toBe(200);
    expect(res.json.moved['companies.check_settings']).toBe(1);
    const co = (await db.execute(sql`SELECT check_settings FROM companies WHERE id = ${s.companyId}`)).rows[0] as { check_settings: any };
    expect(co.check_settings).toEqual({
      nextCheckNumbers: { [target.id]: 2051, [s.bankId]: 7 },
      layouts: { [target.id]: { format: 'voucher', note: 'target' } },
      defaultBankAccountId: target.id,
      printMicrLine: true,
    });
  });

  it('client statement layouts: the source becomes the target, or is dropped where the target is placed', async () => {
    const t = s.tenantId;
    const layout = (body: unknown[]) => ({
      version: 1,
      statements: [{ id: 'is', kind: 'income_statement', enabled: true, body }],
      schedules: { enabled: false, dividerTitle: 'Schedules', numbering: 'numeric' },
    });
    const only = layout([
      { type: 'account', id: 'dup', caption: 'Supplies (dup)', refs: [{ accountId: s.dup }] },
      { type: 'account', id: 'rent', caption: 'Rent', refs: [{ accountId: s.other }] },
    ]);
    const both = layout([
      { type: 'account', id: 'sup', caption: 'Supplies', refs: [{ accountId: s.keep }, { accountId: s.dup }] },
      { type: 'account', id: 'rent', caption: 'Rent', refs: [{ accountId: s.other }] },
    ]);
    const ids: string[] = [];
    for (const [name, json] of [['Only', only], ['Both', both]] as const) {
      const r = (await db.execute(sql`INSERT INTO fs_company_layouts (tenant_id, company_id, name, layout_json, style_json)
        VALUES (${t}, ${s.companyId}, ${name}, ${JSON.stringify(json)}::jsonb, '{}'::jsonb) RETURNING id`)).rows[0] as { id: string };
      ids.push(r.id);
    }
    const res = await merge({ sourceId: s.dup, targetId: s.keep });
    expect(res.status).toBe(200);
    expect(res.json.moved['fs_company_layouts.layout_json']).toBe(2);
    const { fsClientLayoutSchema } = await import('@kis-books/shared');
    const read = async (lid: string) => fsClientLayoutSchema.parse(((await db.execute(sql`SELECT layout_json FROM fs_company_layouts WHERE id = ${lid}`)).rows[0] as { layout_json: unknown }).layout_json);
    const refsOf = (l: Awaited<ReturnType<typeof read>>) => (l.statements[0]!.body as Array<{ refs?: unknown }>).map((n) => n.refs);
    expect(refsOf(await read(ids[0]!))).toEqual([[{ accountId: s.keep }], [{ accountId: s.other }]]);
    expect(refsOf(await read(ids[1]!))).toEqual([[{ accountId: s.keep }], [{ accountId: s.other }]]);
  });

  it('an Idempotency-Key retry replays the merge\'s reply', async () => {
    await post('2026-04-02', [{ accountId: s.dup, debit: '5.0000' }, { accountId: s.bankId, credit: '5.0000' }]);
    const key = { 'Idempotency-Key': `acct-merge-${Math.random().toString(36).slice(2, 12)}` };
    const first = await merge({ sourceId: s.dup, targetId: s.keep }, s.token, key);
    expect(first.status).toBe(200);
    expect(first.json.moved['journal_lines.account_id']).toBe(1);
    const again = await merge({ sourceId: s.dup, targetId: s.keep }, s.token, key);
    expect(again.status).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json.moved).toEqual(first.json.moved);
    expect(await mergeAudits()).toHaveLength(1);
  });
});

describe('account merge refusals change nothing', () => {
  async function expectUnchanged(sourceId: string, lineCount: number) {
    const a = await account(sourceId);
    expect(a.isActive).toBe(true);
    expect(await linesOn(sourceId)).toHaveLength(lineCount);
    expect(await mergeAudits()).toEqual([]);
  }

  beforeEach(async () => {
    await post('2026-04-10', [{ accountId: s.dup, debit: '12.0000' }, { accountId: s.bankId, credit: '12.0000' }]);
  });

  it('the same account, different types, another tenant\'s or unknown accounts', async () => {
    expect((await merge({ sourceId: s.dup, targetId: s.dup })).status).toBe(400);
    expect((await merge({ sourceId: s.dup, targetId: s.income })).status).toBe(400);
    const other = await setup();
    expect((await merge({ sourceId: s.dup, targetId: other.keep })).status).toBe(404);
    expect((await merge({ sourceId: other.dup, targetId: s.keep })).status).toBe(404);
    expect((await merge({ sourceId: s.dup, targetId: other.keep }, other.token)).status).toBe(404);
    await expectUnchanged(s.dup, 1);
  });

  it('built-in accounts on either side: 409 ACCOUNT_MERGE_SYSTEM', async () => {
    const sys = await newAccount(s.tenantId, (await account(s.dup)).companyId, 'Built in', 'expense', 'office_expenses', { isSystem: true, systemTag: 'test_system' });
    for (const body of [{ sourceId: s.dup, targetId: sys.id }, { sourceId: sys.id, targetId: s.dup }]) {
      const r = await merge(body);
      expect([r.status, r.json.error.code]).toEqual([409, 'ACCOUNT_MERGE_SYSTEM']);
    }
    await expectUnchanged(s.dup, 1);
  });

  it('a reconciled or connected source: 409 ACCOUNT_MERGE_RECONCILED', async () => {
    const co = (await account(s.bankId)).companyId;
    const reconciled = await newAccount(s.tenantId, co, 'Reconciled', 'asset', 'checking');
    await db.execute(sql`INSERT INTO reconciliations (tenant_id, company_id, account_id, statement_date, statement_ending_balance, beginning_balance)
      VALUES (${s.tenantId}, ${s.companyId}, ${reconciled.id}, '2026-03-31', '0', '0')`);
    const connected = await newAccount(s.tenantId, co, 'Connected', 'asset', 'checking');
    await db.execute(sql`INSERT INTO bank_connections (tenant_id, company_id, account_id) VALUES (${s.tenantId}, ${s.companyId}, ${connected.id})`);
    const kept = await newAccount(s.tenantId, co, 'Checking', 'asset', 'checking');
    for (const [src, use] of [[reconciled.id, 'reconciliations'], [connected.id, 'bank connection']] as const) {
      const r = await merge({ sourceId: src, targetId: kept.id });
      expect([r.status, r.json.error.code]).toEqual([409, 'ACCOUNT_MERGE_RECONCILED']);
      expect(r.json.error.details.uses).toEqual([use]);
      expect((await account(src)).isActive).toBe(true);
    }
    // Into a reconciled or connected target is fine (refusals are about the source).
    expect((await merge({ sourceId: s.dup, targetId: s.keep })).status).toBe(200);
  });

  it('a firm-wide rule naming the source: 409 ACCOUNT_MERGE_FIRM_RULE, the shared rule untouched', async () => {
    const firm = (await db.execute(sql`INSERT INTO firms (name, slug) VALUES ('Firm', ${'firm-' + suffix()}) RETURNING id`)).rows[0] as { id: string };
    const actions = JSON.stringify([{ type: 'set_account', accountId: s.dup }]);
    const rule = (await db.execute(sql`INSERT INTO conditional_rules (tenant_id, name, conditions, actions, scope, owner_firm_id)
      VALUES (NULL, 'Firm rule', ${JSON.stringify({ type: 'leaf', field: 'descriptor', operator: 'contains', value: 'x' })}::jsonb,
        ${actions}::jsonb, 'global_firm', ${firm.id}) RETURNING id`)).rows[0] as { id: string };
    try {
      const r = await merge({ sourceId: s.dup, targetId: s.keep });
      expect([r.status, r.json.error.code]).toEqual([409, 'ACCOUNT_MERGE_FIRM_RULE']);
      const after = (await db.execute(sql`SELECT actions FROM conditional_rules WHERE id = ${rule.id}`)).rows[0] as { actions: unknown };
      expect(after.actions).toEqual(JSON.parse(actions));
      await expectUnchanged(s.dup, 1);
    } finally {
      await db.execute(sql`DELETE FROM conditional_rules WHERE id = ${rule.id}`);
      await db.execute(sql`DELETE FROM firms WHERE id = ${firm.id}`);
    }
  });

  it('an inventory asset account as the target: 409 ACCOUNT_IN_USE', async () => {
    const co = (await account(s.bankId)).companyId;
    const stock = await newAccount(s.tenantId, co, 'Parts Inventory', 'asset', 'inventory');
    const prepaid = await newAccount(s.tenantId, co, 'Prepaid', 'asset', 'other_current_asset');
    await db.execute(sql`INSERT INTO items (tenant_id, company_id, name, item_type, income_account_id, asset_account_id, cogs_account_id, is_active)
      VALUES (${s.tenantId}, ${s.companyId}, ${'Widget ' + suffix()}, 'inventory_part', ${s.income}, ${stock.id}, ${s.other}, true)`);
    const r = await merge({ sourceId: prepaid.id, targetId: stock.id });
    expect([r.status, r.json.error.code]).toEqual([409, 'ACCOUNT_IN_USE']);
    expect((await account(prepaid.id)).isActive).toBe(true);
  });

  it('one hidden and one not: 409 ACCOUNT_MERGE_SENSITIVE', async () => {
    await db.update(accounts).set({ isSensitive: true }).where(eq(accounts.id, s.keep));
    const r = await merge({ sourceId: s.dup, targetId: s.keep });
    expect([r.status, r.json.error.code]).toEqual([409, 'ACCOUNT_MERGE_SENSITIVE']);
    await expectUnchanged(s.dup, 1);
  });

  it('a bank into a non-bank, a target under the source, shared into company: 400', async () => {
    const co = (await account(s.bankId)).companyId;
    const bank2 = await newAccount(s.tenantId, co, 'Old Checking', 'asset', 'checking');
    const prepaid = await newAccount(s.tenantId, co, 'Prepaid', 'asset', 'other_current_asset');
    let r = await merge({ sourceId: bank2.id, targetId: prepaid.id });
    expect([r.status, r.json.error.code]).toEqual([400, 'ACCOUNT_MERGE_REGISTER']);
    // And the other way: an ordinary asset into a bank register.
    r = await merge({ sourceId: prepaid.id, targetId: bank2.id });
    expect([r.status, r.json.error.code]).toEqual([400, 'ACCOUNT_MERGE_REGISTER']);
    expect(await mergeAudits()).toEqual([]);
    const under = await newAccount(s.tenantId, (await account(s.dup)).companyId, 'Under dup', 'expense', 'office_expenses', { parentId: s.dup });
    r = await merge({ sourceId: s.dup, targetId: under.id });
    expect([r.status, r.json.error.code]).toEqual([400, 'ACCOUNT_MERGE_DESCENDANT']);
    const otherScope = await newAccount(s.tenantId, co ? null : s.companyId, 'Other scope', 'expense', 'office_expenses');
    r = await merge({ sourceId: s.dup, targetId: otherScope.id });
    expect([r.status, r.json.error.code]).toEqual([400, 'ACCOUNT_MERGE_COMPANY']);
    await expectUnchanged(s.dup, 1);
  });

  it('an inactive target: 409 ACCOUNT_MERGE_INACTIVE_TARGET', async () => {
    await db.update(accounts).set({ isActive: false }).where(eq(accounts.id, s.keep));
    const r = await merge({ sourceId: s.dup, targetId: s.keep });
    expect([r.status, r.json.error.code]).toEqual([409, 'ACCOUNT_MERGE_INACTIVE_TARGET']);
    await expectUnchanged(s.dup, 1);
  });

  it('a stale stamp: 409 STALE', async () => {
    const r = await merge({ sourceId: s.dup, targetId: s.keep, stamps: { [s.dup]: '2001-01-01T00:00:00.000Z' } });
    expect([r.status, r.json.error.code]).toEqual([409, 'STALE']);
    await expectUnchanged(s.dup, 1);
  });
});

describe('account merge and the closing date (U-47)', () => {
  it('423 without the password, 403 with a wrong one, nothing changed', async () => {
    await post('2026-06-10', [{ accountId: s.dup, debit: '30.0000' }, { accountId: s.bankId, credit: '30.0000' }]);
    await closeBooks(false);
    const locked = await merge({ sourceId: s.dup, targetId: s.keep });
    expect([locked.status, locked.json.error.code]).toEqual([423, 'TB_PERIOD_LOCKED']);
    await closeBooks(true);
    const wrong = await merge({ sourceId: s.dup, targetId: s.keep, closingPassword: WRONG_PHRASE });
    expect([wrong.status, wrong.json.error.code]).toEqual([403, 'CLOSING_PASSWORD_INVALID']);
    expect(await linesOn(s.dup)).toHaveLength(1);
    expect((await account(s.dup)).isActive).toBe(true);
    expect(await mergeAudits()).toEqual([]);
  });

  it('a closed-period payment naming the source as its write-off account also needs the password', async () => {
    const t = s.tenantId;
    const inv = (await db.execute(sql`INSERT INTO transactions (tenant_id, company_id, txn_type, txn_date, total) VALUES (${t}, ${s.companyId}, 'invoice', '2026-05-01', '10.0000') RETURNING id`)).rows[0] as { id: string };
    const pay = (await db.execute(sql`INSERT INTO transactions (tenant_id, company_id, txn_type, txn_date, total) VALUES (${t}, ${s.companyId}, 'customer_payment', '2026-05-20', '9.0000') RETURNING id`)).rows[0] as { id: string };
    await db.execute(sql`INSERT INTO payment_applications (tenant_id, company_id, payment_id, invoice_id, amount, write_off_amount, write_off_account_id)
      VALUES (${t}, ${s.companyId}, ${pay.id}, ${inv.id}, '9.0000', '1.0000', ${s.dup})`);
    await closeBooks(false);
    const locked = await merge({ sourceId: s.dup, targetId: s.keep });
    expect([locked.status, locked.json.error.code]).toEqual([423, 'TB_PERIOD_LOCKED']);
    const row = (await db.execute(sql`SELECT write_off_account_id FROM payment_applications WHERE payment_id = ${pay.id}`)).rows[0] as { write_off_account_id: string };
    expect(row.write_off_account_id).toBe(s.dup);
  });

  it('merges with the password; the audit marks the override', async () => {
    const closed = await post('2026-06-10', [{ accountId: s.dup, debit: '30.0000' }, { accountId: s.bankId, credit: '30.0000' }]);
    const open = await post('2026-07-10', [{ accountId: s.dup, debit: '5.0000' }, { accountId: s.bankId, credit: '5.0000' }]);
    await closeBooks(true);
    const res = await merge({ sourceId: s.dup, targetId: s.keep, closingPassword: CLOSING_PHRASE });
    expect(res.status).toBe(200);
    expect(res.json.closedPeriodOverride).toBe(true);
    expect(res.json.transactions).toBe(2);
    const audit = afterOf((await mergeAudits())[0]!);
    expect(audit.closedPeriodOverride).toMatchObject({ method: 'password', count: 1, ids: [closed.id] });
    expect([...audit.transactions.ids].sort()).toEqual([closed.id, open.id].sort());
    const overrides = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, s.tenantId), eq(auditLog.entityType, 'closing_date_override')));
    expect(overrides).toHaveLength(1);
    expect(afterOf(overrides[0]!)).toMatchObject({ context: 'account_merge', mergeSourceId: s.dup, mergeTargetId: s.keep });
    expect(JSON.stringify([...await mergeAudits(), ...overrides])).not.toContain(CLOSING_PHRASE);
  });
});

describe('account merge and other tenants', () => {
  it('never touches another tenant\'s postings or balances', async () => {
    const other = await setup();
    await post('2026-02-01', [{ accountId: other.dup, debit: '77.0000' }, { accountId: other.bankId, credit: '77.0000' }], other);
    await post('2026-02-01', [{ accountId: s.dup, debit: '11.0000' }, { accountId: s.bankId, credit: '11.0000' }]);
    const before = await db.select().from(journalLines).where(eq(journalLines.tenantId, other.tenantId));
    const balances = await db.select({ id: accounts.id, balance: accounts.balance, isActive: accounts.isActive }).from(accounts).where(eq(accounts.tenantId, other.tenantId));
    expect((await merge({ sourceId: s.dup, targetId: s.keep })).status).toBe(200);
    expect(await db.select().from(journalLines).where(eq(journalLines.tenantId, other.tenantId))).toEqual(before);
    expect(await db.select({ id: accounts.id, balance: accounts.balance, isActive: accounts.isActive }).from(accounts).where(eq(accounts.tenantId, other.tenantId))).toEqual(balances);
    expect(await db.select().from(transactions).where(and(eq(transactions.tenantId, other.tenantId)))).toHaveLength(1);
  });
});
