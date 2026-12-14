// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Project reports (project-reports-v1; ClientLedger U-341): Project
// Profitability on accrual and cash basis ties to the Profit and Loss, with
// a partly paid invoice, a payment discount and a write-off (both under "No
// project", Q-P47ad), a bill in three projects paid in three parts (the
// cent allocation keeps each share with its line's project), a journal
// entry and a cross-project credit memo (Q-P47al); Unbilled Costs as of a
// date (Q-P47ac); the Report Builder project dimension on both bases; and
// the CSV export and report-pack wiring.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import 'express-async-errors';
import { and, eq } from 'drizzle-orm';
import { BUILDER_STARTERS, REPORT_CATALOG, type BuilderDefinition, type RbSectionNode } from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, auditLog, billableCostLinks, billPaymentApplications, contacts, journalLines, transactions } from '../db/schema/index.js';
import { projectsRouter, projectTypesRouter } from './projects.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { billsRouter } from './bills.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { creditMemosRouter } from './credit-memos.routes.js';
import { reportsRouter } from './reports.routes.js';
import { reportBuilderRouter } from './report-builder.routes.js';
import * as ledger from '../services/ledger.service.js';
import { buildProfitAndLoss, buildProjectProfitability, PROJECT_PROFITABILITY_FOOTNOTE } from '../services/report.service.js';
import { receivePayment, applyCreditMemo } from '../services/payment.service.js';
import { payBills } from '../services/bill-payment.service.js';
import { REPORT_AREAS } from '../services/report-areas.js';
import { REPORT_PACK_RENDERERS } from '../services/report-pack-render.js';
import { ReportDecimal as Decimal } from '../services/report-exact.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const h = new Harness();
let c: Co;
let vendor: string;
let P: string; let Q: string; let R: string;
let invP: string;
let billableP: string; let billableNone: string;

const call = (method: string, p: string, body?: unknown) =>
  h.request(method, `/api/v1${p}`, c.token, body, method === 'GET' ? {} : { 'Idempotency-Key': key() });
const ok = (r: { status: number; json: Body }, status = 201) => { expect(r.status, JSON.stringify(r.json).slice(0, 500)).toBe(status); return r.json; };
const D = (x: string | number | null | undefined) => new Decimal(x ?? 0).toFixed(2);

async function project(name: string, customerId: string): Promise<string> {
  return String(ok(await call('POST', '/projects', { customerId, name }))['project'].id);
}
async function invoice(date: string, amount: string, projectId: string | null, customer = c.customer, extra: Body[] = []): Promise<string> {
  const j = ok(await call('POST', '/invoices', {
    contactId: customer, txnDate: date, ...(projectId ? { projectId } : {}),
    lines: [{ accountId: c.roles['sales'], description: 'Work', quantity: '1', unitPrice: amount, isTaxable: false }, ...extra],
  }));
  return String(j['invoice']?.id ?? j['id']);
}
async function billLines(id: string) {
  return db.select().from(journalLines).where(and(eq(journalLines.transactionId, id), eq(journalLines.isVoidReversal, false)))
    .orderBy(journalLines.lineOrder);
}

beforeAll(async () => {
  h.extraCleanup = [async (tid) => {
    await db.delete(billableCostLinks).where(eq(billableCostLinks.tenantId, tid));
    await db.delete(billPaymentApplications).where(eq(billPaymentApplications.tenantId, tid));
    await db.delete(auditLog).where(eq(auditLog.tenantId, tid));
  }];
  await h.start([['/api/v1/projects', projectsRouter], ['/api/v1/project-types', projectTypesRouter],
    ['/api/v1/invoices', invoicesRouter], ['/api/v1/bills', billsRouter], ['/api/v1/transactions', transactionsRouter],
    ['/api/v1/credit-memos', creditMemosRouter], ['/api/v1/reports', reportsRouter], ['/api/v1/report-builder', reportBuilderRouter]]);
  c = await h.company();
  const [v] = await db.insert(contacts).values({ tenantId: c.tenantId, companyId: c.companyId, contactType: 'vendor', displayName: 'Lumber Yard' }).returning();
  vendor = v!.id;
  const [wo] = await db.insert(accounts).values({ tenantId: c.tenantId, companyId: c.companyId, name: 'Bad Debt', accountNumber: '6990', accountType: 'expense' } as never).returning();
  const [disc] = await db.insert(accounts).values({ tenantId: c.tenantId, companyId: c.companyId, name: 'Discounts Given', accountNumber: '4990', accountType: 'revenue' } as never).returning();
  P = await project('Kitchen', c.customer);
  Q = await project('Porch', c.customer);
  R = await project('Kennel Run', c.other);

  // 1. P: invoiced 1,000.00, paid 400.00 (partly paid).
  invP = await invoice('2026-02-01', '1000.00', P);
  await receivePayment(c.tenantId, { customerId: c.customer, date: '2026-02-15', amount: '400.00', depositTo: c.roles['checking'],
    applications: [{ invoiceId: invP, amount: '400.00' }] } as never, c.userId, c.companyId);
  // 2. Q: invoiced 500.00, paid 490.00 with a 10.00 discount.
  const invQ = await invoice('2026-03-01', '500.00', Q);
  await receivePayment(c.tenantId, { customerId: c.customer, date: '2026-03-05', amount: '490.00', depositTo: c.roles['checking'],
    discountAccountId: disc!.id, applications: [{ invoiceId: invQ, amount: '490.00', discountAmount: '10.00' }] } as never, c.userId, c.companyId);
  // 3. R (the other customer): invoiced 200.00, paid 199.50 with a 0.50 write-off.
  const invR = await invoice('2026-03-10', '200.00', R, c.other);
  await receivePayment(c.tenantId, { customerId: c.other, date: '2026-03-20', amount: '199.50', depositTo: c.roles['checking'],
    writeOffAccountId: wo!.id, applications: [{ invoiceId: invR, amount: '199.50', writeOffAmount: '0.50' }] } as never, c.userId, c.companyId);
  // 4. A bill split over P (100.00), Q (50.00) and no project (30.00), paid in three parts of 60.00.
  const bill = ok(await call('POST', '/bills', { contactId: vendor, txnDate: '2026-02-05', lines: [
    { accountId: c.roles['expense'], amount: '100.00', contactId: c.customer, projectId: P },
    { accountId: c.roles['expense'], amount: '50.00', contactId: c.customer, projectId: Q },
    { accountId: c.roles['expense'], amount: '30.00' },
  ] }));
  const billId = String(bill['bill']?.id ?? bill['id']);
  for (const date of ['2026-02-10', '2026-03-10', '2026-04-10']) {
    await payBills(c.tenantId, { bankAccountId: c.roles['checking'], txnDate: date, method: 'ach', bills: [{ billId, amount: '60.00' }] } as never, c.userId, c.companyId);
  }
  // 5. A journal entry: 25.00 of expense in P, from the bank.
  ok(await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-02-20', lines: [
    { accountId: c.roles['expense'], debit: '25.00', credit: '0', contactId: c.customer, projectId: P },
    { accountId: c.roles['checking'], debit: '0', credit: '25.00' },
  ] }));
  // 6. A credit memo in Q (100.00) applied to P's invoice (Q-P47al: allowed, footnoted).
  const memo = ok(await call('POST', '/credit-memos', { contactId: c.customer, txnDate: '2026-03-15', projectId: Q,
    lines: [{ accountId: c.roles['sales'], description: 'Returned', quantity: '1', unitPrice: '100.00', isTaxable: false }] }));
  const memoId = String(memo['creditMemo'].id);
  await applyCreditMemo(c.tenantId, memoId, { date: '2026-03-15', applications: [{ invoiceId: invP, amount: '100.00' }] } as never, c.userId, c.companyId);
  // 8. The plug cent: 10.00 in each of P, Q and no project, paid 10.00 (each share 3.33; one line takes 3.34).
  const plug = ok(await call('POST', '/bills', { contactId: vendor, txnDate: '2024-06-01', lines: [
    { accountId: c.roles['expense'], amount: '10.00', contactId: c.customer, projectId: P },
    { accountId: c.roles['expense'], amount: '10.00', contactId: c.customer, projectId: Q },
    { accountId: c.roles['expense'], amount: '10.00' },
  ] }));
  await payBills(c.tenantId, { bankAccountId: c.roles['checking'], txnDate: '2024-06-15', method: 'ach',
    bills: [{ billId: String(plug['bill'].id), amount: '10.00' }] } as never, c.userId, c.companyId);
  // 7. Billable costs (Unbilled Costs): 40.00 in P (billed on an invoice of 2026-03-01), 15.00 with no project (never billed).
  const costs = ok(await call('POST', '/bills', { contactId: vendor, txnDate: '2026-02-12', lines: [
    { accountId: c.roles['expense'], amount: '40.00', contactId: c.customer, projectId: P, isBillable: true },
    { accountId: c.roles['expense'], amount: '15.00', contactId: c.customer, isBillable: true },
  ] }));
  const costLines = (await billLines(String(costs['bill']?.id ?? costs['id']))).filter((l) => l.isBillable);
  billableP = costLines.find((l) => l.projectId === P)!.id;
  billableNone = costLines.find((l) => l.projectId === null)!.id;
  ok(await call('POST', '/invoices', { contactId: c.customer, txnDate: '2026-03-01', projectId: P,
    lines: [{ billableSourceLineId: billableP, accountId: c.roles['sales'], isTaxable: false }] }));
}, 180_000);

afterAll(async () => {
  for (const tid of h.tenantIds) expect((await ledger.validateBalance(tid)).valid, 'trial balance').toBe(true);
  await h.stop();
});

type Fig = { incomeExact: string; cogsExact: string; grossProfitExact: string; expensesExact: string; netExact: string };
const fig = (r: Fig) => ({ income: D(r.incomeExact), cogs: D(r.cogsExact), expenses: D(r.expensesExact), net: D(r.netExact) });

/** The report's rows add up to its totals, and its totals are the Profit and Loss of the same range and basis. */
async function tie(basis: 'accrual' | 'cash', from: string, to: string) {
  const rep = await buildProjectProfitability(c.tenantId, from, to, basis, c.companyId);
  const pl = await buildProfitAndLoss(c.tenantId, from, to, basis, c.companyId, null, null, { exactAmounts: true });
  const sum = { income: new Decimal(0), cogs: new Decimal(0), expenses: new Decimal(0), net: new Decimal(0) };
  for (const r of [...rep.projects, rep.noProject]) {
    sum.income = sum.income.plus(r.incomeExact); sum.cogs = sum.cogs.plus(r.cogsExact);
    sum.expenses = sum.expenses.plus(r.expensesExact); sum.net = sum.net.plus(r.netExact);
    expect(D(new Decimal(r.incomeExact).minus(r.cogsExact).minus(r.expensesExact).toString())).toBe(D(r.netExact));
  }
  expect([sum.income, sum.cogs, sum.expenses, sum.net].map((x) => D(x.toString()))).toEqual([
    D(rep.totals.incomeExact), D(rep.totals.cogsExact), D(rep.totals.expensesExact), D(rep.totals.netExact)]);
  expect(D(rep.totals.incomeExact), `${basis} income`).toBe(D(new Decimal(pl.totalRevenueExact!).plus(pl.totalOtherRevenueExact!).toString()));
  expect(D(rep.totals.cogsExact)).toBe(D(pl.totalCogsExact));
  expect(D(rep.totals.expensesExact)).toBe(D(new Decimal(pl.totalExpensesExact!).plus(pl.totalOtherExpensesExact!).toString()));
  expect(D(rep.totals.netExact), `${basis} net`).toBe(D(pl.netIncomeExact));
  const by = Object.fromEntries(rep.projects.map((r) => [r.projectId, fig(r)]));
  return { rep, by, none: fig(rep.noProject) };
}

it('advertises project-reports-v1 and wires both reports (areas, pack catalog and renderers)', () => {
  expect(DESKTOP_CAPABILITIES).toContain('project-reports-v1');
  expect([REPORT_AREAS['project-profitability'], REPORT_AREAS['unbilled-costs']]).toEqual(['financial_reports', 'invoices']);
  for (const id of ['project-profitability', 'unbilled-costs']) {
    expect(REPORT_CATALOG.some((d) => d.id === id), id).toBe(true);
    expect(id in REPORT_PACK_RENDERERS, id).toBe(true);
  }
});

describe('Project Profitability', () => {
  it('accrual: ties to the P&L; the discount and the write-off are under "No project"; the memo stays with its project', async () => {
    const { rep, by, none } = await tie('accrual', '2026-01-01', '2026-12-31');
    // P: 1,000.00 + the billed cost (40.00); bill 100.00 + JE 25.00 + the billable cost 40.00.
    expect(by[P]).toEqual({ income: '1040.00', cogs: '0.00', expenses: '165.00', net: '875.00' });
    // Q: 500.00 less its own credit memo (100.00); bill 50.00.
    expect(by[Q]).toEqual({ income: '400.00', cogs: '0.00', expenses: '50.00', net: '350.00' });
    expect(by[R]).toEqual({ income: '200.00', cogs: '0.00', expenses: '0.00', net: '200.00' });
    // No project: the discount (-10.00 income); the bill's 30.00, the 0.50 write-off and the 15.00 cost.
    expect(none).toEqual({ income: '-10.00', cogs: '0.00', expenses: '45.50', net: '-55.50' });
    expect(rep.footnote).toBe(PROJECT_PROFITABILITY_FOOTNOTE);
    expect(rep.footnote).toMatch(/discounts, write-offs and bad debt are under "No project"/);
    const kitchen = rep.projects.find((r) => r.projectId === P)!;
    expect([kitchen.projectName, kitchen.customerName, kitchen.status]).toEqual(['Kitchen', 'Bluestem Veterinary Clinic', 'in_progress']);
  });

  it('cash: ties to the P&L; the partly paid invoice shows its cash; the discount counts with the project, its line under "No project"; the write-off is off cash', async () => {
    const { by, none } = await tie('cash', '2026-01-01', '2026-12-31');
    // P: 400.00 received (the Q memo applied to it moves no cash); the bill paid in full over three payments, the JE.
    expect(by[P]).toEqual({ income: '400.00', cogs: '0.00', expenses: '125.00', net: '275.00' });
    // Q: cash 490.00 + discount 10.00 recognised on its invoice line; its bill share 50.00. The memo is not cash.
    expect(by[Q]).toEqual({ income: '500.00', cogs: '0.00', expenses: '50.00', net: '450.00' });
    // R: the cash 199.50; the 0.50 write-off never shows on cash (Q-SPF3).
    expect(by[R]).toEqual({ income: '199.50', cogs: '0.00', expenses: '0.00', net: '199.50' });
    // No project: the discount line (-10.00) and the bill's 30.00. The unpaid costs bill is not cash.
    expect(none).toEqual({ income: '-10.00', cogs: '0.00', expenses: '30.00', net: '-40.00' });
  });

  it('cash, one payment at a time: each share of the bill stays with its line\'s project, to the cent', async () => {
    const feb = await tie('cash', '2026-02-01', '2026-02-28');
    expect([feb.by[P]?.expenses, feb.by[Q]?.expenses, feb.none.expenses]).toEqual(['58.33', '16.67', '10.00']); // 33.33 + JE 25.00
    expect(feb.by[P]?.income).toBe('400.00');
    const mar = await tie('cash', '2026-03-01', '2026-03-31');
    expect([mar.by[P]?.expenses, mar.by[Q]?.expenses, mar.none.expenses]).toEqual(['33.34', '16.66', '10.00']);
    const apr = await tie('cash', '2026-04-01', '2026-04-30');
    expect([apr.by[P]?.expenses, apr.by[Q]?.expenses, apr.none.expenses]).toEqual(['33.33', '16.67', '10.00']);
    // Accrual on the same months still ties.
    for (const [f, t] of [['2026-02-01', '2026-02-28'], ['2026-03-01', '2026-03-31']]) await tie('accrual', f!, t!);
  });

  it('cash: the plug cent of a payment stays inside one line\'s project, and the shares add up to the payment', async () => {
    const { by, none } = await tie('cash', '2024-01-01', '2024-12-31');
    const shares = [by[P]?.expenses, by[Q]?.expenses, none.expenses];
    expect(shares.map((x) => D(x)).sort()).toEqual(['3.33', '3.33', '3.34']);
    expect(D(shares.reduce((s, x) => s.plus(x ?? 0), new Decimal(0)).toString())).toBe('10.00');
    await tie('accrual', '2024-01-01', '2024-12-31');
  });

  it('a range with no project lines shows only "No project", equal to the P&L', async () => {
    const { rep } = await tie('accrual', '2025-01-01', '2025-12-31');
    expect(rep.projects).toEqual([]);
    expect(D(rep.noProject.netExact)).toBe('0.00');
  });

  it('GET /reports/project-profitability: JSON, the CSV with the footnote, and a bad range', async () => {
    const j = ok(await call('GET', '/reports/project-profitability?start_date=2026-01-01&end_date=2026-12-31&basis=cash'), 200);
    expect([j['basis'], j['title']]).toEqual(['cash', 'Project Profitability - Cash Basis']);
    expect(D(j['totals'].netExact)).toBe(D((await buildProfitAndLoss(c.tenantId, '2026-01-01', '2026-12-31', 'cash', c.companyId, null, null, { exactAmounts: true })).netIncomeExact));
    const csv = await call('GET', '/reports/project-profitability?start_date=2026-01-01&end_date=2026-12-31&format=csv');
    expect(csv.status).toBe(200);
    const text = String(csv.json['text']);
    expect(text).toMatch(/Kitchen/);
    expect(text).toMatch(/No project/);
    expect(text).toMatch(/write-offs and bad debt/);
    expect((await call('GET', '/reports/project-profitability?start_date=2026-12-31&end_date=2026-01-01')).status).toBe(400);
    expect((await call('GET', '/reports/project-profitability?start_date=2026-13-01')).status).toBe(400);
  });
});

describe('Unbilled Costs as of a date', () => {
  it('a cost counts until an invoice dated on or before the date bills it; customer then project subtotals', async () => {
    const at = async (asOf: string) => ok(await call('GET', `/reports/unbilled-costs?as_of_date=${asOf}`), 200);
    const ids = (j: Body) => (j['customers'] as Body[]).flatMap((cu) => (cu['projects'] as Body[]).flatMap((p) => (p['rows'] as Body[]).map((r) => r['sourceLineId'])));
    expect(ids(await at('2026-02-11'))).toEqual([]);
    const feb = await at('2026-02-28');
    expect(ids(feb).sort()).toEqual([billableP, billableNone].sort());
    expect(feb['totalExact']).toBe('55.00');
    const cust = (feb['customers'] as Body[])[0]!;
    expect([cust['customerId'], cust['totalExact']]).toEqual([c.customer, '55.00']);
    expect((cust['projects'] as Body[]).map((p) => [p['projectName'], p['totalExact']])).toEqual([['Kitchen', '40.00'], [null, '15.00']]);
    const mar = await at('2026-03-01');
    expect(ids(mar)).toEqual([billableNone]);
    expect(mar['totalExact']).toBe('15.00');
    const csv = await call('GET', '/reports/unbilled-costs?as_of_date=2026-02-28&format=csv');
    expect(csv.status).toBe(200);
    expect(String(csv.json['text'])).toMatch(/Total Kitchen/);
  });
});

describe('Report Builder project dimension', () => {
  const salesByProject = (filter?: RbSectionNode['filters'][number]): BuilderDefinition => {
    const d = JSON.parse(JSON.stringify(BUILDER_STARTERS.find((s) => s.key === 'sales_by_client')!.definition)) as BuilderDefinition;
    const s = d.nodes.find((n) => n.type === 'section') as RbSectionNode;
    s.groupBy = [{ key: 'project' }];
    if (filter) s.filters = [filter];
    return d;
  };
  const run = async (definition: BuilderDefinition, basis: 'accrual' | 'cash') => {
    const j = ok(await call('POST', '/report-builder/run', { definition, fiscalYearStarts: ['2026-01-01'], dates: { from: '2026-01-01', to: '2026-12-31' }, basis }), 200);
    const col = (j['columns'] as Array<{ kind: string }>).findIndex((x) => !['field', 'percent', 'hidden'].includes(x.kind));
    return Object.fromEntries((j['rows'] as Array<{ kind: string; caption: string; cells: Array<string | null> }>)
      .filter((r) => r.kind !== 'text' && r.kind !== 'blank').map((r) => [r.caption, r.cells[col] === null ? null : D(r.cells[col])]));
  };

  for (const basis of ['accrual', 'cash'] as const) {
    it(`groups and filters by project (${basis}), with "No project"`, async () => {
      const rows = await run(salesByProject(), basis);
      const exp = basis === 'accrual'
        ? { 'Bluestem Veterinary Clinic: Kitchen': '1040.00', 'Bluestem Veterinary Clinic: Porch': '400.00', 'Prairie Fork Kennels: Kennel Run': '200.00' }
        : { 'Bluestem Veterinary Clinic: Kitchen': '400.00', 'Bluestem Veterinary Clinic: Porch': '500.00', 'Prairie Fork Kennels: Kennel Run': '199.50' };
      for (const [k, v] of Object.entries(exp)) expect(rows[k], `${basis} ${k}`).toBe(v);
      const only = await run(salesByProject({ field: 'project', op: 'in', ids: [P] }), basis);
      expect(only['Bluestem Veterinary Clinic: Kitchen']).toBe(exp['Bluestem Veterinary Clinic: Kitchen']);
      expect(Object.keys(only).some((k) => k.includes('Porch'))).toBe(false);
      const none = await run(salesByProject({ field: 'project', op: 'is_none' }), basis);
      expect(Object.keys(none).some((k) => k.includes('Kitchen') || k.includes('Porch'))).toBe(false);
    });
  }

  it('refuses a project of another tenant (NOT_IN_COMPANY)', async () => {
    const r = await call('POST', '/report-builder/run', { definition: salesByProject({ field: 'project', op: 'in', ids: [crypto.randomUUID()] }),
      fiscalYearStarts: ['2026-01-01'], dates: { from: '2026-01-01', to: '2026-12-31' } });
    expect([r.status, r.json['error']?.details?.code ?? r.json['error']?.code]).toEqual([400, 'NOT_IN_COMPANY']);
  });
});

it('the fixture posted its four bill payments (three on the split bill, one on the plug-cent bill)', async () => {
  const n = await db.select({ id: transactions.id }).from(transactions).where(and(eq(transactions.tenantId, c.tenantId), eq(transactions.txnType, 'bill_payment')));
  expect(n.length).toBe(4);
});
