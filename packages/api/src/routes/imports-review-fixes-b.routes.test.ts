// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// ClientLedger P35.1 engine review, fixes B (imports-review-fixes-v3): E-B1 bulk recategorize of imported inventory
// documents; E-S5 application dates and the vendor refund marker (cash basis as native, payment edit); E-S6 the last
// date (voids out, never after today); E-S8 the digest rules on the books side; E-S9 a return against an imported
// sale; E-M1 accountMap "create" on a system-role row; E-M2/E-M3 the fence lock and IMPORT_RETRY; E-M8 the "both"
// audit row; U-276 review M1 rest (a zero-tax sale keeps no computed tax rows); the duplicate valuation row; native
// Pay Bills with an imported vendor credit; a qbd_sdk commit into a closed period with the closing-date password.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Decimal } from 'decimal.js';
import { db } from '../db/index.js';
import { auditLog, companies, contacts, importRows, importSessions, paymentApplications, transactions } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import { transactionsRouter } from './transactions.routes.js';
import { paymentsRouter } from './payments.routes.js';
import { creditMemosRouter } from './credit-memos.routes.js';
import * as batchService from '../services/imports/import-batch.service.js';
import * as billPaymentService from '../services/bill-payment.service.js';
import * as ledger from '../services/ledger.service.js';
import * as costing from '../services/inventory-costing.service.js';
import { buildProfitAndLoss } from '../services/report.service.js';
import { importFenceKey, importFenceLimits } from '../services/imports/import-fence.js';
import { latestToday } from '../services/imports/import-historical.service.js';
import { digestComparison } from '../services/imports/import-tieout-v2.service.js';
import { hashClosingPassword } from '../services/closing-password.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports, batchRow } from './imports-batch.test-support.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const h = new Harness();
let c: Co;

async function cleanHistorical(tenantId: string): Promise<void> {
  await db.execute(sql`DELETE FROM reconciliation_lines WHERE reconciliation_id IN (SELECT id FROM reconciliations WHERE tenant_id = ${tenantId})`);
  await db.execute(sql`DELETE FROM reconciliations WHERE tenant_id = ${tenantId}`);
  for (const t of ['sales_tax_payment_lines', 'transaction_tax_lines', 'sales_tax_group_members', 'sales_tax_items', 'sales_tax_agencies',
    'sales_tax_codes', 'bill_payment_applications', 'vendor_credit_applications', 'inventory_movements', 'import_external_ids']) {
    await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE tenant_id = ${tenantId}`);
  }
}

beforeEach(async () => {
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter], ['/api/v1/transactions', transactionsRouter], ['/api/v1/payments', paymentsRouter],
    ['/api/v1/credit-memos', creditMemosRouter]], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => {
  importFenceLimits.waitMs = 30_000;
  await h.stop();
});

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});

type Row = Record<string, unknown>;
interface Pkg { lists: Row[]; txns: Row[]; links: Row[]; controls: Row[] }

// ── Package builder (as imports-historical.routes.test.ts) ─────────

const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});

function lists(withPart = false): Row[] {
  return [
    acc('A-AR', 'Accounts Receivable', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    acc('A-AR2', 'Retail Receivables', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
    acc('A-STP', 'Sales Tax Payable', 'liability', { qbType: 'OtherCurrentLiability', systemRole: 'sales_tax_payable' }),
    acc('A-UF', 'Undeposited Funds', 'asset', { qbType: 'OtherCurrentAsset', systemRole: 'payments_clearing' }),
    acc('A-CHK', 'Hist Checking', 'asset', { qbType: 'Bank', number: '1010' }),
    acc('A-SALES', 'Hist Sales', 'revenue'),
    acc('A-DISC', 'Hist Discounts Given', 'expense'),
    acc('A-EXP', 'Hist Expense', 'expense'),
    acc('A-INV', 'Hist Inventory Asset', 'asset'),
    acc('A-COGS', 'Hist COGS', 'cogs'),
    acc('A-EQ', 'Hist Equity', 'equity'),
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C1', contactType: 'customer', displayName: 'Hist Acme', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C2', contactType: 'customer', displayName: 'Hist Birch', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'Hist Vendor', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'AG1', contactType: 'vendor', displayName: 'Hist State DOR', taxAgency: true, active: true },
    { kind: 'job', sourceType: 'Customer', sourceId: 'J1', customerRef: 'C1', name: 'Hist Acme:Kitchen', active: true },
    { kind: 'name', sourceType: 'Employee', sourceId: 'EMP1', displayName: 'Hist Employee', active: true },
    { kind: 'tax_rate', sourceType: 'Item', sourceId: 'TR1', name: 'Hist State 6', ratePercent: '6', agencyRef: 'AG1', active: true },
    { kind: 'tax_code', sourceType: 'SalesTaxCode', sourceId: 'TC-TAX', code: 'HTax', name: 'HTax', taxable: true, active: true },
    ...(withPart ? [{ kind: 'item', sourceType: 'Item', sourceId: 'I-PART', name: 'Hist Widget', itemType: 'inventory_part', qbType: 'ItemInventory',
      incomeAccountRef: 'A-SALES', assetAccountRef: 'A-INV', cogsAccountRef: 'A-COGS', expenseAccountRef: 'A-COGS', purchaseCost: '10', active: true }] : []),
  ];
}

const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});
const neg = (a: string) => new Decimal(a).negated().toFixed(2);
const inv = (sourceId: string, date: string, amount = '100.00', contactRef = 'C1') =>
  txn(sourceId, 'invoice', 'Invoice', date, { contactRef, lines: [ln('A-AR', amount), ln('A-SALES', neg(amount))] });
const pay = (sourceId: string, date: string, amount: string, contactRef = 'C1') =>
  txn(sourceId, 'customer_payment', 'ReceivePayment', date, { contactRef, lines: [ln('A-UF', amount), ln('A-AR', neg(amount))] });
const bill = (sourceId: string, date: string, amount: string, extra: Row = {}) =>
  txn(sourceId, 'bill', 'Bill', date, { contactRef: 'V1', lines: [ln('A-EXP', amount), ln('A-AP', neg(amount))], ...extra });
const vcredit = (sourceId: string, date: string, amount: string) =>
  txn(sourceId, 'vendor_credit', 'VendorCredit', date, { contactRef: 'V1', lines: [ln('A-AP', amount), ln('A-EXP', neg(amount))] });
const je = (sourceId: string, lines: Row[], date = '2024-01-10', origType = 'GeneralJournal') => txn(sourceId, 'journal_entry', origType, date, { lines });
const pkg = (txns: Row[], links: Row[] = [], extra: Partial<Pkg> = {}): Pkg => ({ lists: lists(), txns, links, controls: [], ...extra });

/** A small inventory history: bought 10 on 2024-01-10, sold 3 on 2024-02-15 (L), 7 left at 70.00. */
function stockPackage(): Pkg {
  return {
    lists: lists(true),
    txns: [
      txn('B-STK', 'bill', 'Bill', '2024-01-10', { contactRef: 'V1', lines: [ln('A-INV', '100.00', { itemRef: 'I-PART', qty: '10', rate: '10' }), ln('A-AP', '-100.00')] }),
      txn('I-STK', 'invoice', 'Invoice', '2024-02-15', {
        contactRef: 'C2', number: '1004',
        lines: [ln('A-AR', '60.00'), ln('A-SALES', '-60.00', { itemRef: 'I-PART', qty: '3', rate: '20' }), ln('A-COGS', '30.00', { itemRef: 'I-PART' }),
          ln('A-INV', '-30.00', { itemRef: 'I-PART' })],
      }),
    ],
    links: [],
    controls: [{ kind: 'inventory_valuation', asOf: '2024-02-15', key: 'I-PART', keyName: 'Hist Widget', quantity: '7', amount: '70.00' }],
  };
}

const sha = (part: unknown) => crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');

async function createSdk(options: Row = {}): Promise<string> {
  const r = await post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}`, ...options },
  }, null);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json['batch']['id'] as string;
}

async function stage(batchId: string, p: Pkg): Promise<void> {
  let seq = 0;
  for (const type of ['lists', 'txns', 'links', 'controls'] as const) {
    if (p[type].length === 0) continue;
    const part = { type, rows: p[type] };
    const r = await post(`/batches/${batchId}/stage`, { seq: seq++, sha256: sha(part), part });
    expect(r.status, JSON.stringify(r.json).slice(0, 2000)).toBe(200);
  }
}

const commitReq = (batchId: string, body: Row = {}) => post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb', ...body });

async function commit(batchId: string) {
  const r = await commitReq(batchId);
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  await batchService.__batchJobs.last;
  return batchRow(batchId);
}

async function importPackage(p: Pkg, opts: { inventory?: boolean; options?: Row } = {}) {
  if (opts.inventory) await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  const b = await createSdk(opts.options);
  await stage(b, p);
  return { batchId: b, row: await commit(b) };
}

async function committed(p: Pkg, opts: { inventory?: boolean; options?: Row } = {}) {
  const out = await importPackage(p, opts);
  expect([out.row.status, out.row.error], JSON.stringify(out.row.error)).toEqual(['committed', null]);
  return { ...out, ids: await extIds() };
}

async function refusedAtCommit(p: Pkg, opts: { inventory?: boolean; options?: Row } = {}) {
  if (opts.inventory) await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  const b = await createSdk(opts.options);
  await stage(b, p);
  const r = await commitReq(b);
  expect((await batchRow(b)).status).toBe('draft');
  return { batchId: b, status: r.status, error: r.json['error'] as { code: string; details: Record<string, unknown> } };
}

async function extIds(): Promise<Map<string, string>> {
  const r = await db.execute(sql`SELECT source_id, entity_id::text AS id FROM import_external_ids WHERE tenant_id = ${c.tenantId} AND company_id = ${c.companyId}`);
  return new Map((r.rows as Array<{ source_id: string; id: string }>).map((x) => [x.source_id, x.id]));
}

const docOf = async (id: string) => (await db.select().from(transactions).where(eq(transactions.id, id)))[0]!;

/** Every P&L entry with an amount, accountId -> amount (2 places). */
async function plMap(from: string, to: string, basis: 'cash' | 'accrual'): Promise<Record<string, string>> {
  const pl = await buildProfitAndLoss(c.tenantId, from, to, basis, c.companyId, null, null, { exactAmounts: true } as never) as unknown as Record<string, Array<{ accountId: string; amount: number; amountExact?: string }>>;
  const out: Record<string, string> = {};
  for (const s of ['revenue', 'cogs', 'expenses', 'otherRevenue', 'otherExpenses']) {
    for (const e of pl[s] ?? []) {
      const v = new Decimal(e.amountExact ?? e.amount);
      if (!v.isZero()) out[e.accountId] = v.toFixed(2);
    }
  }
  return out;
}

/** Holds an advisory lock on the company's fence key in its own transaction until release() (a posting or job stand-in). */
function holdFence(mode: 'shared' | 'exclusive') {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const ready = new Promise<void>((r) => { held = r; });
  const fn = mode === 'shared' ? sql.raw('pg_advisory_xact_lock_shared') : sql.raw('pg_advisory_xact_lock');
  const done = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT ${fn}(hashtextextended(${importFenceKey(c.companyId)}, 0))`);
    held();
    await gate;
  });
  return { ready, release: async () => { release(); await done; } };
}

describe('imports review fixes B (imports-review-fixes-v3)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-review-fixes-v3');
  });

  it('E-S5: an application in its own payment on its date is the payment\'s own; cash basis takes the discount with it, as accrual does', async () => {
    const p = pkg([inv('I1', '2024-01-05'), txn('P1', 'customer_payment', 'ReceivePayment', '2024-01-20', {
      contactRef: 'C1', lines: [ln('A-UF', '95.00'), ln('A-DISC', '5.00'), ln('A-AR', '-100.00')] })],
    [{ kind: 'ar', fromRef: 'P1', toRef: 'I1', amount: '95.00', discount: '5.00', discountAccountRef: 'A-DISC', date: '2024-01-20' }]);
    const { ids } = await committed(p);
    const [app] = await db.select().from(paymentApplications).where(eq(paymentApplications.paymentId, ids.get('P1')!));
    expect([app!.appliedDate, app!.appliedInTxnId, app!.discountAmount]).toEqual([null, null, '5.0000']);
    // Cash basis books the invoice's income and the discount on the payment, as native: the same as accrual for the year,
    // nothing on Unapplied receipts.
    const cash = await plMap('2024-01-01', '2024-12-31', 'cash');
    expect(cash).toEqual(await plMap('2024-01-01', '2024-12-31', 'accrual'));
    expect(cash).toEqual({ [ids.get('A-SALES')!]: '100.00', [ids.get('A-DISC')!]: '5.00' });
    const i1 = await docOf(ids.get('I1')!);
    expect([i1.invoiceStatus, i1.paidAt?.toISOString().slice(0, 10)]).toEqual(['paid', '2024-01-20']);
  });

  it('E-S5: editing an imported payment is not CREDIT_IN_USE; a credit applied later is dated on or after both documents', async () => {
    // The discounted payment (the case that tripped CREDIT_IN_USE), sent back with the same applications and discount.
    const { ids } = await committed(pkg([inv('I1', '2024-01-05'), txn('P1', 'customer_payment', 'ReceivePayment', '2024-01-20', {
      contactRef: 'C1', lines: [ln('A-UF', '95.00'), ln('A-DISC', '5.00'), ln('A-AR', '-100.00')] })],
    [{ kind: 'ar', fromRef: 'P1', toRef: 'I1', amount: '95.00', discount: '5.00', discountAccountRef: 'A-DISC', date: '2024-01-20' }]));
    const body = {
      customerId: ids.get('C1'), date: '2024-01-20', amount: '95.00', depositTo: ids.get('A-UF'), refNo: 'EDIT-1',
      discountAccountId: ids.get('A-DISC'), applications: [{ invoiceId: ids.get('I1'), amount: '95.00', discountAmount: '5.00' }],
    };
    // imports-historical-edit-v1: a date change of imported history is refused (not CREDIT_IN_USE); the reference edit goes through.
    const moved = await h.request('PUT', `/api/v1/payments/${ids.get('P1')}`, c.token, { ...body, date: '2024-01-21' }, { 'Idempotency-Key': key() });
    expect([moved.status, moved.json['error']?.['code'], moved.json['error']?.['details']?.['changed']]).toEqual([409, 'IMPORT_HISTORICAL_LOCKED', ['date']]);
    const r = await h.request('PUT', `/api/v1/payments/${ids.get('P1')}`, c.token, body, { 'Idempotency-Key': key() });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await docOf(ids.get('P1')!)).txnDate).toBe('2024-01-20');
    expect((await docOf(ids.get('I1')!)).balanceDue).toBe('0.0000');
    const [app] = await db.select().from(paymentApplications).where(eq(paymentApplications.paymentId, ids.get('P1')!));
    expect([app!.appliedDate, app!.discountAmount]).toEqual([null, '5.0000']);
  });

  it('E-S5: a credit memo applied later in a $0 payment keeps its date and payment; dated before the memo it is refused', async () => {
    const cm = txn('CM1', 'credit_memo', 'CreditMemo', '2024-02-01', { contactRef: 'C1', lines: [ln('A-AR', '-30.00'), ln('A-SALES', '30.00')] });
    const before = pkg([inv('I1', '2024-01-05'), cm, txn('P0', 'customer_payment', 'ReceivePayment', '2024-01-25', { contactRef: 'C1' })],
      [{ kind: 'ar', fromRef: 'CM1', toRef: 'I1', inRef: 'P0', amount: '30.00', date: '2024-01-25' }]);
    const bad = await importPackage(before);
    expect(bad.row.error).toMatchObject({ code: 'IMPORT_LINK_DATE', rowNumber: 1, details: expect.objectContaining({ part: 'links', field: 'date' }) });
    const { ids } = await committed(pkg([inv('I1', '2024-01-05'), cm, txn('P0', 'customer_payment', 'ReceivePayment', '2024-02-10', { contactRef: 'C1' })],
      [{ kind: 'ar', fromRef: 'CM1', toRef: 'I1', inRef: 'P0', amount: '30.00', date: '2024-02-10' }]));
    const [app] = await db.select().from(paymentApplications).where(eq(paymentApplications.paymentId, ids.get('CM1')!));
    expect([app!.appliedDate, app!.appliedInTxnId]).toEqual(['2024-02-10', ids.get('P0')]);
  });

  it('E-S5: a vendor refund\'s deposit A/P line carries the credit; cash basis books the refund as native (the credit\'s expense back)', async () => {
    const refund = txn('D1', 'deposit', 'Deposit', '2024-02-01', { lines: [ln('A-CHK', '15.00'), ln('A-AP', '-15.00', { contactRef: 'V1' })] });
    const { ids } = await committed(pkg([vcredit('VC1', '2024-01-05', '40.00'), refund],
      [{ kind: 'deposit', fromRef: 'VC1', toRef: 'D1', amount: '15.00', date: '2024-02-01' }]));
    const lines = await db.execute(sql`SELECT account_id::text AS a, source_transaction_id::text AS s FROM journal_lines
      WHERE tenant_id = ${c.tenantId} AND transaction_id = ${ids.get('D1')}::uuid ORDER BY line_order`);
    expect(lines.rows).toEqual(expect.arrayContaining([{ a: ids.get('A-AP'), s: ids.get('VC1') }]));
    expect(await plMap('2024-02-01', '2024-02-29', 'cash')).toEqual({ [ids.get('A-EXP')!]: '-15.00' });
  });

  it('E-S6: a non-void transaction after today is refused at stage naming the row; a later void does not move the last date', async () => {
    const today = latestToday();
    const ahead = new Date(Date.parse(`${today}T00:00:00Z`) + 10 * 86_400_000).toISOString().slice(0, 10);
    const b = await createSdk();
    const part = { type: 'txns', rows: [je('E1', [ln('A-EXP', '1.00'), ln('A-EQ', '-1.00')]), je('E-LATE', [ln('A-EXP', '1.00'), ln('A-EQ', '-1.00')], ahead)] };
    const r = await post(`/batches/${b}/stage`, { seq: 0, sha256: sha(part), part });
    expect([r.status, r.json['error']]).toEqual([422, expect.objectContaining({
      code: 'IMPORT_DATE_IN_FUTURE', details: { seq: 0, partType: 'txns', index: 1, field: 'date', date: ahead, today, sourceId: 'E-LATE' },
    })]);
    // A void after today is no last date (and stages).
    const voidPart = { type: 'txns', rows: [{ ...inv('I9', ahead, '0.00'), voided: true }] };
    expect((await post(`/batches/${b}/stage`, { seq: 0, sha256: sha(voidPart), part: voidPart })).status).toBe(200);

    // The freeze date and the opening stock date are the last non-void date (2024-02-15), not the void's.
    const p = stockPackage();
    p.txns.push({ ...inv('I-VOID', '2024-03-01', '0.00'), voided: true });
    const { row, batchId } = await committed(p, { inventory: true });
    const [s] = await db.select().from(importSessions).where(eq(importSessions.batchId, batchId));
    expect(s!.dateTo).toBe('2024-02-15');
    const [co] = await db.select({ f: companies.inventoryFrozenThrough }).from(companies).where(eq(companies.id, c.companyId));
    expect(String(co!.f).slice(0, 10)).toBe('2024-02-15');
    const hist = Object.values((row.result as { sessions: Record<string, { historical: Record<string, Record<string, unknown>> }> }).sessions)[0]!.historical;
    expect(hist['openingStock']).toMatchObject({ date: '2024-02-15', value: '70.00' });
  });

  it('E-S6: the commit\'s precheck refuses a last date after today, naming the row (a package staged before the stage check)', async () => {
    const b = await createSdk();
    await stage(b, pkg([je('E1', [ln('A-EXP', '1.00'), ln('A-EQ', '-1.00')]), je('E2', [ln('A-EXP', '2.00'), ln('A-EQ', '-2.00')], '2024-01-11')]));
    const ahead = new Date(Date.parse(`${latestToday()}T00:00:00Z`) + 5 * 86_400_000).toISOString().slice(0, 10);
    const [s] = await db.select().from(importSessions).where(eq(importSessions.batchId, b));
    await db.execute(sql`UPDATE import_rows SET data = jsonb_set(data, '{rows,1,date}', to_jsonb(${ahead}::text))
      WHERE session_id = ${s!.id}::uuid AND data->>'type' = 'txns'`);
    await db.update(importSessions).set({ dateTo: ahead }).where(eq(importSessions.id, s!.id));
    const r = await commitReq(b);
    expect([r.status, r.json['error']]).toEqual([422, expect.objectContaining({
      code: 'IMPORT_DATE_IN_FUTURE', details: expect.objectContaining({ rowNumber: 2, part: 'txns', sourceId: 'E2', date: ahead }),
    })]);
    expect((await batchRow(b)).status).toBe('draft');
    void importRows;
  });

  it('E-S8: the books side follows the documented digest rules (golden "rule:" cases)', async () => {
    const golden = JSON.parse(readFileSync(fileURLToPath(new URL('../../../shared/fixtures/import-digest-golden.json', import.meta.url)), 'utf8')) as {
      cases: Array<{ name: string; txn: { sourceId: string }; canonical: string }>;
    };
    const rule = new Map(golden.cases.filter((x) => x.name.startsWith('rule: ')).map((x) => [x.txn.sourceId, x.canonical]));
    const p = pkg([
      inv('I1', '2024-01-05'),
      bill('B1', '2024-01-05', '40.00', { number: 'V-1' }),
      // A line on an expense account the source marked reconciled: not a bank or card line, so 0.
      je('E1', [ln('A-EXP', '5.00', { reconciled: true }), ln('A-EQ', '-5.00')]),
      // An Other Name on the expense line: no name; the bank line reconciled: 1.
      je('E2', [ln('A-EXP', '5.00', { contactRef: 'EMP1' }), ln('A-CHK', '-5.00', { reconciled: true })], '2024-02-05', 'Paycheck'),
    ], [], { controls: [{ kind: 'reconciled', asOf: '2024-02-05', key: 'A-CHK', amount: '-5.00' }] });
    const { batchId } = await committed(p);
    const [s] = await db.select().from(importSessions).where(eq(importSessions.batchId, batchId));
    const b = await batchRow(batchId);
    const scope = { tenantId: c.tenantId, companyId: c.companyId, sourceSystem: 'quickbooks_desktop', sourceScope: (b.options as { sourceScope: string }).sourceScope };
    // No digest controls staged: every transaction comes back with its books canonical.
    const out = await digestComparison(scope, batchId, s!.id, null, [], null);
    const books = new Map(out.rows.map((x) => [x.sourceId, x.canonical]));
    for (const id of ['I1', 'B1', 'E1', 'E2']) expect(books.get(id), id).toBe(rule.get(id));
  });

  it('E-S9 and E-B1: a return against an imported sale is 409 INVENTORY_RETURN_IMPORTED; it still counts as inventory', async () => {
    const { ids } = await committed(stockPackage(), { inventory: true });
    const memo = await h.request('POST', '/api/v1/credit-memos', c.token, {
      contactId: ids.get('C2'), txnDate: '2025-01-10',
      lines: [{ itemId: ids.get('I-PART'), quantity: '1', unitPrice: '20', isTaxable: false, returnOf: { transactionId: ids.get('I-STK') } }],
    }, { 'Idempotency-Key': key() });
    expect([memo.status, memo.json['error']?.code], JSON.stringify(memo.json)).toEqual([409, 'INVENTORY_RETURN_IMPORTED']);
    // lineIndex as RETURN_BEFORE_SALE and VALIDATION_ERROR give it: the posted line (the memo's A/R head line is line 0).
    expect(memo.json['error'].details).toEqual({ lineIndex: 1, transactionId: ids.get('I-STK') });
    // Without returnOf it posts at the current average.
    const plain = await h.request('POST', '/api/v1/credit-memos', c.token, {
      contactId: ids.get('C2'), txnDate: '2025-01-10', lines: [{ itemId: ids.get('I-PART'), quantity: '1', unitPrice: '20', isTaxable: false }],
    }, { 'Idempotency-Key': key() });
    expect(plain.status, JSON.stringify(plain.json)).toBe(201);
    // E-B1: the imported sale has a part line and QuickBooks' cost pair but no movement: still inventory.
    await db.transaction(async (tx) => {
      expect(await costing.touchesInventory(tx, c.tenantId, ids.get('I-STK')!, [ids.get('A-EXP')])).toBe(true);
    });
    // Bulk recategorize skips it before that, as imported history (imports-historical-edit-v1).
    const bulk = await ledger.bulkUpdateTransactions(c.tenantId, { txnIds: [ids.get('I-STK')!], setCategoryAccountId: ids.get('A-EXP') } as never,
      undefined, c.companyId);
    expect(bulk).toEqual({ updated: 0, skipped: [{ id: ids.get('I-STK'), reason: 'import_historical' }] });
  });

  it('E-M1: accountMap "create" on a system-role row is refused before the 202, naming the row', async () => {
    const r = await refusedAtCommit(pkg([je('E1', [ln('A-EXP', '1.00'), ln('A-EQ', '-1.00')])]), { options: { accountMap: { 'A-AP': 'create' } } });
    expect([r.status, r.error]).toEqual([422, expect.objectContaining({
      code: 'IMPORT_ACCOUNT_MAP_SYSTEM_ROLE', details: expect.objectContaining({ part: 'lists', rowNumber: 3, sourceId: 'A-AP', field: 'accountMap' }),
    })]);
  });

  it('E-M8: a contact the company had, made "both" by the package, leaves an audit row', async () => {
    const [had] = await db.insert(contacts).values({ tenantId: c.tenantId, companyId: c.companyId, contactType: 'customer', displayName: 'Hist Vendor' }).returning();
    await committed(pkg([je('E1', [ln('A-EXP', '1.00'), ln('A-EQ', '-1.00')])]));
    expect((await db.select().from(contacts).where(eq(contacts.id, had!.id)))[0]!.contactType).toBe('both');
    const rows = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityType, 'contact'), eq(auditLog.entityId, had!.id)));
    expect(rows.map((x) => [x.action, (x.beforeData as { contactType: string }).contactType, (x.afterData as { contactType: string }).contactType]))
      .toEqual([['update', 'customer', 'both']]);
  });

  it('E-M3: a posting is refused while the fence key is held, though no batch is marked running', async () => {
    const lock = holdFence('exclusive');
    await lock.ready;
    try {
      const posting = db.transaction((tx) => ledger.postTransaction(c.tenantId, {
        txnType: 'journal_entry', txnDate: '2026-11-01',
        lines: [{ accountId: c.roles['checking'], debit: '1.00', credit: '0' }, { accountId: c.roles['income'], debit: '0', credit: '1.00' }],
      } as never, c.userId, c.companyId, tx));
      await expect(posting).rejects.toMatchObject({ code: 'IMPORT_RUNNING', statusCode: 409 });
    } finally { await lock.release(); }
    // Free again: it posts.
    await db.transaction((tx) => ledger.postTransaction(c.tenantId, {
      txnType: 'journal_entry', txnDate: '2026-11-01',
      lines: [{ accountId: c.roles['checking'], debit: '1.00', credit: '0' }, { accountId: c.roles['income'], debit: '0', credit: '1.00' }],
    } as never, c.userId, c.companyId, tx));
  });

  it('E-M3 and E-M2: the commit job waits for a posting under way; past the wait it is IMPORT_RETRY (retryable) and commits on the next try', async () => {
    const p = pkg([je('E1', [ln('A-EXP', '1.00'), ln('A-EQ', '-1.00')])]);
    const b = await createSdk();
    await stage(b, p);
    // A posting under way holds the key shared longer than the job waits.
    importFenceLimits.waitMs = 300;
    let posting = holdFence('shared');
    await posting.ready;
    try {
      expect((await commitReq(b)).status).toBe(202);
      await batchService.__batchJobs.last;
    } finally { await posting.release(); }
    const failed = await batchRow(b);
    expect([failed.status, failed.error]).toEqual(['failed', expect.objectContaining({ code: 'IMPORT_RETRY', status: 409, details: { retryable: true } })]);
    // A posting that ends while the job waits: the job goes on once it is done.
    importFenceLimits.waitMs = 10_000;
    posting = holdFence('shared');
    await posting.ready;
    expect((await commitReq(b)).status).toBe(202);
    await new Promise((r) => setTimeout(r, 200));
    expect((await batchRow(b)).status).toBe('committing');
    await posting.release();
    await batchService.__batchJobs.last;
    expect([(await batchRow(b)).status, (await batchRow(b)).error]).toEqual(['committed', null]);
  });

  it('U-276 review M1: a sale with its sales tax and no tax rows keeps no computed tax rows', async () => {
    const { ids } = await committed(pkg([txn('I0', 'invoice', 'Invoice', '2024-01-05', {
      contactRef: 'C1', header: { salesTaxRef: 'TR1' }, lines: [ln('A-AR', '100.00'), ln('A-SALES', '-100.00', { taxable: true, taxCodeRef: 'TC-TAX' })],
    })]));
    const doc = await docOf(ids.get('I0')!);
    expect(doc.salesTaxId).toBeTruthy();
    const rows = await db.execute(sql`SELECT count(*)::int AS n FROM transaction_tax_lines WHERE tenant_id = ${c.tenantId} AND transaction_id = ${doc.id}::uuid`);
    expect((rows.rows[0] as { n: number }).n).toBe(0);
  });

  it('two valuation rows of one item at the last date are refused before the 202 (stock would post twice)', async () => {
    const p = stockPackage();
    p.controls.push({ kind: 'inventory_valuation', asOf: '2024-02-15', key: 'I-PART', quantity: '7', amount: '70.00' });
    const r = await refusedAtCommit(p, { inventory: true });
    expect([r.status, r.error]).toEqual([422, expect.objectContaining({
      code: 'IMPORT_DUPLICATE_SOURCE_ID', details: expect.objectContaining({ part: 'controls', rowNumber: 2, sourceId: 'I-PART', field: 'key' }),
    })]);
  });

  it('native Pay Bills takes an imported bill and an imported vendor credit', async () => {
    const { ids } = await committed(pkg([bill('B1', '2024-01-05', '100.00'), vcredit('VC1', '2024-01-06', '40.00')]));
    await billPaymentService.payBills(c.tenantId, {
      bankAccountId: ids.get('A-CHK'), txnDate: '2025-01-10', method: 'ach',
      bills: [{ billId: ids.get('B1'), amount: '100.00' }], credits: [{ creditId: ids.get('VC1'), billId: ids.get('B1'), amount: '40.00' }],
    } as never, c.userId, c.companyId);
    const b1 = await docOf(ids.get('B1')!);
    expect([b1.balanceDue, b1.billStatus, b1.creditsApplied]).toEqual(['0.0000', 'paid', '40.0000']);
    const vc = await docOf(ids.get('VC1')!);
    expect([vc.balanceDue, vc.billStatus]).toEqual(['0.0000', 'paid']);
  });

  it('a qbd_sdk commit into a closed period: 423 without the closing-date password, committed with it, one override row', async () => {
    await db.update(companies).set({ lockDate: '2024-06-30', lockDateSetAt: new Date(), lockDateSetBy: c.userId, closingPasswordHash: await hashClosingPassword('Closing-Pass-1') })
      .where(eq(companies.id, c.companyId));
    const b = await createSdk();
    await stage(b, pkg([je('E1', [ln('A-EXP', '1.00'), ln('A-EQ', '-1.00')])]));
    const none = await commitReq(b);
    expect([none.status, none.json['error']?.code, none.json['error']?.details?.closingPasswordRequired]).toEqual([423, 'TB_PERIOD_LOCKED', true]);
    expect((await batchRow(b)).status).toBe('draft');
    const ok = await commitReq(b, { closingPassword: 'Closing-Pass-1' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(202);
    await batchService.__batchJobs.last;
    expect([(await batchRow(b)).status, (await batchRow(b)).error]).toEqual(['committed', null]);
    const overrides = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityType, 'closing_date_override')));
    expect(overrides.length).toBe(1);
  });
});
