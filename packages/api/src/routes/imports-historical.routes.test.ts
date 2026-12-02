// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-276 (imports-historical-v1; ClientLedger P35.1): a staged qbd_sdk package
// posts as history in one transaction. Each case stages a small hand-built
// package, commits it and compares the books with what the package says:
// trial balance at two fiscal year-ends, A/R per customer and A/P per vendor,
// each open document, applications with discounts and credits used (a $0
// payment applying a credit memo), a void, inventory slice A, sales tax per
// agency, a journal entry with several A/R lines. Failures roll everything
// back and release the fence. Plus the U-310 leftovers: DELETE of a draft
// package and the undo refusal.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Decimal } from 'decimal.js';
import { db } from '../db/index.js';
import { companies, importBatches, importRows, importSessions, transactions, journalLines, accounts } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import * as batchService from '../services/imports/import-batch.service.js';
import * as ledger from '../services/ledger.service.js';
import { arOpenItemsAsOf } from '../services/ar-open-items.js';
import { apOpenItemsAsOf } from '../services/ap-open-items.js';
import { previewPayment } from '../services/sales-tax-pay.service.js';
import { salesTaxOwed } from '../services/sales-tax-report.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports, batchRow, stamped } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;

/** Rows the standard harness clean does not reach (sales tax, A/P applications, stock, external ids). */
async function cleanHistorical(tenantId: string): Promise<void> {
  for (const t of ['sales_tax_payment_lines', 'transaction_tax_lines', 'sales_tax_group_members', 'sales_tax_items', 'sales_tax_agencies',
    'sales_tax_codes', 'bill_payment_applications', 'vendor_credit_applications', 'inventory_movements', 'import_external_ids']) {
    await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE tenant_id = ${tenantId}`);
  }
}

beforeEach(async () => {
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter], ['/api/v1/transactions', transactionsRouter]]);
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});

type Row = Record<string, unknown>;
interface Pkg { lists: Row[]; txns: Row[]; links: Row[]; controls: Row[] }

// ── Package builder ──────────────────────────────────────────────

const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});

function baseLists(): Row[] {
  return [
    acc('A-AR', 'Accounts Receivable', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    acc('A-AR2', 'Retail Receivables', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
    acc('A-STP', 'Sales Tax Payable', 'liability', { qbType: 'OtherCurrentLiability', systemRole: 'sales_tax_payable' }),
    acc('A-UF', 'Undeposited Funds', 'asset', { qbType: 'OtherCurrentAsset', systemRole: 'payments_clearing' }),
    acc('A-CHK', 'Hist Checking', 'asset', { qbType: 'Bank', number: '1010' }),
    acc('A-SALES', 'Hist Sales', 'revenue'),
    acc('A-DISC', 'Hist Discounts Given', 'expense'),
    acc('A-PDISC', 'Hist Discounts Taken', 'other_revenue'),
    acc('A-EXP', 'Hist Expense', 'expense'),
    acc('A-INV', 'Hist Inventory Asset', 'asset'),
    acc('A-COGS', 'Hist COGS', 'cogs'),
    acc('A-EQ', 'Hist Equity', 'equity'),
    { kind: 'tag_group', sourceType: 'ClassGroup', sourceId: 'Class', name: 'Class', active: true },
    { kind: 'tag', sourceType: 'Class', sourceId: 'T-EAST', name: 'East', groupRef: 'Class', active: true },
    { kind: 'terms', sourceType: 'Terms', sourceId: 'TM-N30', name: 'Net 30', dateDriven: false, dueDays: 30, active: true },
    { kind: 'payment_method', sourceType: 'PaymentMethod', sourceId: 'PM-CASH', name: 'Cash', active: true },
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C1', contactType: 'customer', displayName: 'Hist Acme', taxAgency: false, termsRef: 'TM-N30', active: true },
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C2', contactType: 'customer', displayName: 'Hist Birch', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'Hist Vendor', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'AG1', contactType: 'vendor', displayName: 'Hist State DOR', taxAgency: true, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'AG2', contactType: 'vendor', displayName: 'Hist County', taxAgency: true, active: true },
    { kind: 'job', sourceType: 'Customer', sourceId: 'J1', customerRef: 'C1', name: 'Hist Acme:Kitchen', active: true },
    { kind: 'name', sourceType: 'Employee', sourceId: 'EMP1', displayName: 'Hist Employee', active: true },
    { kind: 'tax_rate', sourceType: 'Item', sourceId: 'TR1', name: 'Hist State 6', ratePercent: '6', agencyRef: 'AG1', active: true },
    { kind: 'tax_rate', sourceType: 'Item', sourceId: 'TR2', name: 'Hist County 1.5', ratePercent: '1.5', agencyRef: 'AG2', active: true },
    { kind: 'tax_group', sourceType: 'Item', sourceId: 'TG1', name: 'Hist Combined', memberRefs: ['TR1', 'TR2'], active: true },
    { kind: 'tax_code', sourceType: 'SalesTaxCode', sourceId: 'TC-TAX', code: 'HTax', name: 'HTax', taxable: true, active: true },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-SVC', name: 'Hist Service', itemType: 'service', qbType: 'ItemService',
      incomeAccountRef: 'A-SALES', taxCodeRef: 'TC-TAX', salesPrice: '100', active: true },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-PART', name: 'Hist Widget', itemType: 'inventory_part', qbType: 'ItemInventory',
      incomeAccountRef: 'A-SALES', assetAccountRef: 'A-INV', cogsAccountRef: 'A-COGS', expenseAccountRef: 'A-COGS', purchaseCost: '10', active: true },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-SUB', name: 'Hist Subtotal', itemType: 'subtotal', qbType: 'ItemSubtotal', active: true },
  ];
}

const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});

/** The full history (L = 2024-12-31); its expected figures are spelled out in the tests. */
function fullPackage(): Pkg {
  const txns = [
    txn('INV1', 'invoice', 'Invoice', '2023-03-01', {
      contactRef: 'C1', number: '1001', header: { dueDate: '2023-03-31', termsRef: 'TM-N30' },
      lines: [ln('A-AR', '106.00'), ln('A-SALES', '-100.00', { itemRef: 'I-SVC', qty: '1', rate: '100', tagRef: 'T-EAST', taxable: true, taxCodeRef: 'TC-TAX' }), ln('A-STP', '-6.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '6.00', base: '100.00' }],
    }),
    txn('INV2', 'invoice', 'Invoice', '2023-04-01', {
      contactRef: 'J1', number: '1002', header: { salesTaxRef: 'TG1', poNumber: 'PO-9' },
      lines: [ln('A-AR', '215.00'), ln('A-SALES', '-200.00'), ln('A-STP', '-15.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '12.00', base: '200.00' }, { kind: 'sale', taxItemRef: 'TR2', amount: '3.00', base: '200.00' }],
    }),
    txn('CM1', 'credit_memo', 'CreditMemo', '2023-04-10', { contactRef: 'C1', number: 'CM-1', lines: [ln('A-AR', '-50.00'), ln('A-SALES', '50.00')] }),
    txn('PAY1', 'customer_payment', 'ReceivePayment', '2023-05-01', {
      contactRef: 'C1', lines: [ln('A-UF', '250.00'), ln('A-DISC', '6.00'), ln('A-AR', '-256.00')],
    }),
    txn('DEP1', 'deposit', 'Deposit', '2023-05-02', { lines: [ln('A-CHK', '250.00'), ln('A-UF', '-250.00')] }),
    // A payment of 0.00 that only applies the credit memo (plan-review finding 6).
    txn('PAY0', 'customer_payment', 'ReceivePayment', '2023-05-15', { contactRef: 'C1' }),
    txn('INV3', 'invoice', 'Invoice', '2023-06-01', { contactRef: 'C2', number: '1003', voided: true, lines: [ln('A-AR', '0.00'), ln('A-SALES', '0')] }),
    txn('SR1', 'cash_sale', 'SalesReceipt', '2023-07-01', {
      contactRef: 'C2', number: 'S-1', lines: [ln('A-CHK', '53.00'), ln('A-SALES', '-50.00'), ln('A-STP', '-3.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '3.00', base: '50.00' }],
    }),
    txn('BILL1', 'bill', 'Bill', '2023-08-01', {
      contactRef: 'V1', number: 'V-77', header: { vendorInvoiceNumber: 'V-77', dueDate: '2023-08-31' },
      lines: [ln('A-EXP', '300.00', { tagRef: 'T-EAST' }), ln('A-AP', '-300.00')],
    }),
    txn('VC1', 'vendor_credit', 'VendorCredit', '2023-08-15', { contactRef: 'V1', lines: [ln('A-AP', '40.00'), ln('A-EXP', '-40.00')] }),
    txn('BP1', 'bill_payment', 'BillPaymentCheck', '2023-09-01', {
      contactRef: 'V1', number: '5001', lines: [ln('A-AP', '260.00'), ln('A-CHK', '-255.00'), ln('A-PDISC', '-5.00')],
    }),
    // Quarterly sales tax payments, posted as journal entries with paid rows (plan-review finding 2).
    txn('STP1', 'journal_entry', 'SalesTaxPaymentCheck', '2023-10-01', {
      contactRef: 'AG1', lines: [ln('A-STP', '18.00'), ln('A-CHK', '-18.00')], tax: [{ kind: 'paid', taxItemRef: 'TR1', agencyRef: 'AG1', amount: '18.00' }],
    }),
    txn('STP2', 'journal_entry', 'SalesTaxPaymentCheck', '2024-01-15', {
      contactRef: 'AG2', lines: [ln('A-STP', '3.00'), ln('A-CHK', '-3.00')], tax: [{ kind: 'paid', taxItemRef: 'TR2', agencyRef: 'AG2', amount: '3.00' }],
    }),
    txn('STP3', 'journal_entry', 'SalesTaxPaymentCheck', '2024-01-15', {
      contactRef: 'AG1', lines: [ln('A-STP', '3.00'), ln('A-CHK', '-3.00')], tax: [{ kind: 'paid', taxItemRef: 'TR1', agencyRef: 'AG1', amount: '3.00' }],
    }),
    // A journal entry with three A/R lines: two customers, one of them twice (once through a job), and a merged A/R account.
    txn('JE2', 'journal_entry', 'GeneralJournal', '2024-02-01', {
      number: 'J-2', lines: [ln('A-AR', '10.00', { contactRef: 'C1' }), ln('A-AR2', '20.00', { contactRef: 'C2' }), ln('A-AR', '5.00', { contactRef: 'J1' }), ln('A-SALES', '-35.00')],
    }),
    txn('JE3', 'journal_entry', 'Paycheck', '2024-02-05', { lines: [ln('A-EXP', '5.00', { contactRef: 'EMP1' }), ln('A-CHK', '-5.00')] }),
    // Sold short, then received (plan-review finding 4).
    txn('INV4', 'invoice', 'Invoice', '2024-02-15', {
      contactRef: 'C2', number: '1004',
      lines: [ln('A-AR', '60.00'), ln('A-SALES', '-60.00', { itemRef: 'I-PART', qty: '3', rate: '20' }), ln('A-COGS', '30.00', { itemRef: 'I-PART' }), ln('A-INV', '-30.00', { itemRef: 'I-PART' })],
    }),
    txn('BILL2', 'bill', 'Bill', '2024-03-01', { contactRef: 'V1', lines: [ln('A-INV', '100.00', { itemRef: 'I-PART', qty: '10', rate: '10' }), ln('A-AP', '-100.00')] }),
    txn('INV5', 'invoice', 'Invoice', '2024-03-10', {
      contactRef: 'C2', number: '1005', lines: [ln('A-AR', '106.00'), ln('A-SALES', '-100.00'), ln('A-STP', '-6.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '6.00', base: '100.00' }],
    }),
    // "Adjust sales tax due" (a journal entry with a tax item): an adjustment line on a transaction that is not a payment.
    txn('STA1', 'journal_entry', 'SalesTaxAdjustment', '2024-06-30', {
      lines: [ln('A-EXP', '1.00'), ln('A-STP', '-1.00')], tax: [{ kind: 'adjustment', taxItemRef: 'TR1', agencyRef: 'AG1', amount: '1.00' }],
    }),
    // A quantity-only inventory adjustment: no amount, not a void.
    txn('ADJ1', 'journal_entry', 'InventoryAdjustment', '2024-04-01'),
    // A journal entry straight to the inventory asset: QuickBooks' own gap between the asset and its valuation.
    txn('JE4', 'journal_entry', 'GeneralJournal', '2024-12-31', { lines: [ln('A-INV', '5.00'), ln('A-EQ', '-5.00')] }),
  ];
  const links = [
    { kind: 'ar', fromRef: 'PAY1', toRef: 'INV1', amount: '100.00', discount: '6.00', discountAccountRef: 'A-DISC', date: '2023-05-01' },
    { kind: 'ar', fromRef: 'PAY1', toRef: 'INV2', amount: '150.00', date: '2023-05-01' },
    { kind: 'deposit', fromRef: 'PAY1', toRef: 'DEP1', amount: '250.00', date: '2023-05-02' },
    { kind: 'ar', fromRef: 'CM1', toRef: 'INV2', inRef: 'PAY0', amount: '50.00', date: '2023-05-15' },
    { kind: 'ap', fromRef: 'BP1', toRef: 'BILL1', amount: '255.00', discount: '5.00', discountAccountRef: 'A-PDISC', date: '2023-09-01' },
    { kind: 'vendor_credit', fromRef: 'VC1', toRef: 'BILL1', inRef: 'BP1', amount: '40.00', date: '2023-09-01' },
  ];
  const controls: Row[] = [
    { kind: 'inventory_valuation', asOf: '2024-12-31', key: 'I-PART', keyName: 'Hist Widget', quantity: '7', amount: '70.00' },
    { kind: 'open_doc', asOf: '2024-12-31', key: 'INV2', amount: '15.00' },
    { kind: 'open_doc', asOf: '2024-12-31', key: 'INV4', amount: '60.00' },
    { kind: 'open_doc', asOf: '2024-12-31', key: 'INV5', amount: '106.00' },
    { kind: 'open_doc', asOf: '2024-12-31', key: 'BILL2', amount: '100.00' },
  ];
  return { lists: baseLists(), txns, links, controls };
}

// ── Staging and committing ───────────────────────────────────────

async function createSdk(scope = `qbw-${crypto.randomUUID()}`): Promise<string> {
  const r = await post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: scope },
  }, null);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json['batch']['id'] as string;
}

async function stage(batchId: string, p: Pkg, size = 500): Promise<void> {
  let seq = 0;
  for (const type of ['lists', 'txns', 'links', 'controls'] as const) {
    for (let i = 0; i < p[type].length; i += size) {
      const part = { type, rows: p[type].slice(i, i + size) };
      const sha256 = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
      const r = await post(`/batches/${batchId}/stage`, { seq: seq++, sha256, part });
      expect(r.status, JSON.stringify(r.json).slice(0, 2000)).toBe(200);
    }
  }
}

async function commit(batchId: string) {
  const r = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  await batchService.__batchJobs.last;
  return batchRow(batchId);
}

async function importPackage(p: Pkg, opts: { inventory?: boolean; scope?: string } = {}) {
  if (opts.inventory) await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  const b = await createSdk(opts.scope);
  await stage(b, p);
  return { batchId: b, row: await commit(b) };
}

/** sourceId -> engine id of the batch's external ids. */
async function extIds(batchId: string): Promise<Map<string, string>> {
  const r = await db.execute(sql`SELECT source_id, entity_id::text AS id FROM import_external_ids
    WHERE tenant_id = ${c.tenantId} AND company_id = ${c.companyId}`);
  void batchId;
  return new Map((r.rows as Array<{ source_id: string; id: string }>).map((x) => [x.source_id, x.id]));
}

/** Engine balance (debit − credit) per account of posted transactions dated on or before asOf. */
async function booksTb(asOf: string): Promise<Map<string, Decimal>> {
  const r = await db.execute(sql`
    SELECT jl.account_id::text AS id, SUM(jl.debit - jl.credit)::text AS bal FROM journal_lines jl
    JOIN transactions t ON t.id = jl.transaction_id AND t.tenant_id = jl.tenant_id
    WHERE jl.tenant_id = ${c.tenantId} AND t.company_id = ${c.companyId} AND t.status = 'posted' AND t.txn_date <= ${asOf}::date
    GROUP BY jl.account_id`);
  const out = new Map<string, Decimal>();
  for (const x of r.rows as Array<{ id: string; bal: string }>) if (!new Decimal(x.bal).isZero()) out.set(x.id, new Decimal(x.bal));
  return out;
}

/** The package's own trial balance on a date, per engine account (several source accounts can be one). */
function packageTb(p: Pkg, ids: Map<string, string>, asOf: string, group: Map<string, string>): Map<string, Decimal> {
  const out = new Map<string, Decimal>();
  for (const t of p.txns) {
    if ((t['date'] as string) > asOf || t['voided']) continue;
    for (const l of t['lines'] as Row[]) {
      const id = group.get(l['accountRef'] as string) ?? ids.get(l['accountRef'] as string)!;
      out.set(id, (out.get(id) ?? new Decimal(0)).plus(l['amount'] as string));
    }
  }
  for (const [k, v] of out) if (v.isZero()) out.delete(k);
  return out;
}

const fix = (m: Map<string, Decimal>) => Object.fromEntries([...m].map(([k, v]) => [k, v.toFixed(2)]).sort());

async function arByCustomer(asOf: string) {
  const items = await arOpenItemsAsOf(db, { tenantId: c.tenantId, companyId: c.companyId, asOf });
  const by = new Map<string, Decimal>();
  for (const i of items) by.set(i.contactId ?? '-', (by.get(i.contactId ?? '-') ?? new Decimal(0)).plus(i.openExact));
  return { items, by };
}

// ── Tests ────────────────────────────────────────────────────────

describe('historical posting of a staged package (U-276)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-historical-v1');
  });

  it('posts the full history: trial balance at two year-ends, A/R and A/P by name and document, links, void, tax, inventory', async () => {
    const p = fullPackage();
    const { batchId, row } = await importPackage(p, { inventory: true });
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const ids = await extIds(batchId);
    const hist = ((row.result as { historyAccounts?: { inventory?: string } }).historyAccounts ?? {}).inventory!;
    expect(hist).toBeTruthy();
    const id = (s: string) => ids.get(s)!;

    // Trial balance at both fiscal year-ends (inventory asset compared as a group with "Inventory before conversion").
    for (const asOf of ['2023-12-31', '2024-12-31']) {
      const books = await booksTb(asOf);
      const invGroup = (books.get(id('A-INV')) ?? new Decimal(0)).plus(books.get(hist) ?? 0);
      books.delete(id('A-INV')); books.delete(hist);
      if (!invGroup.isZero()) books.set('inventory', invGroup);
      expect(fix(books), asOf).toEqual(fix(packageTb(p, ids, asOf, new Map([['A-INV', 'inventory']]))));
    }
    // A/R per customer (jobs roll up), at both dates.
    const c1 = id('C1');
    const c2 = id('C2');
    expect(id('J1')).toBe(c1);
    const ar23 = await arByCustomer('2023-12-31');
    expect([ar23.by.get(c1)?.toFixed(2), ar23.by.get(c2)?.toFixed(2) ?? '0.00']).toEqual(['15.00', '0.00']);
    const ar24 = await arByCustomer('2024-12-31');
    expect([ar24.by.get(c1)?.toFixed(2), ar24.by.get(c2)?.toFixed(2)]).toEqual(['30.00', '186.00']);
    // A/P per vendor.
    const ap24 = await apOpenItemsAsOf(db, { tenantId: c.tenantId, companyId: c.companyId, asOf: '2024-12-31' });
    expect(ap24.map((i) => [i.contactId, i.txnId, i.openExact])).toEqual([[id('V1'), id('BILL2'), '100.0000']]);
    expect(await apOpenItemsAsOf(db, { tenantId: c.tenantId, companyId: c.companyId, asOf: '2023-12-31' })).toEqual([]);

    // Each open document equals the package's open_doc control (finding 7: a mis-linked payment would show here).
    const openDocs = new Map(ar24.items.map((i) => [i.txnId, i.openExact]));
    for (const ctl of p.controls.filter((x) => x['kind'] === 'open_doc' && x['key'] !== 'BILL2')) {
      expect(openDocs.get(id(ctl['key'] as string)), ctl['key'] as string).toBe(new Decimal(ctl['amount'] as string).toFixed(4));
    }
    const doc = async (s: string) => (await db.select().from(transactions).where(eq(transactions.id, id(s))))[0]!;
    const inv2 = await doc('INV2');
    expect([inv2.balanceDue, inv2.amountPaid, inv2.invoiceStatus, inv2.txnNumber, inv2.poNumber, inv2.contactId])
      .toEqual(['15.0000', '200.0000', 'partial', '1002', 'PO-9', c1]);
    expect([(await doc('INV1')).balanceDue, (await doc('INV1')).invoiceStatus]).toEqual(['0.0000', 'paid']);
    expect((await doc('CM1')).balanceDue).toBe('0.0000');
    const bill1 = await doc('BILL1');
    expect([bill1.amountPaid, bill1.creditsApplied, bill1.balanceDue, bill1.billStatus, bill1.vendorInvoiceNumber])
      .toEqual(['260.0000', '40.0000', '0.0000', 'paid', 'V-77']);
    expect([(await doc('VC1')).balanceDue, (await doc('VC1')).billStatus]).toEqual(['0.0000', 'paid']);
    expect([(await doc('BILL2')).balanceDue, (await doc('BILL2')).billStatus]).toEqual(['100.0000', 'unpaid']);
    expect([(await doc('PAY1')).total, (await doc('BP1')).total]).toEqual(['250.0000', '255.0000']);
    // The discount and the credit used are on the applications, dated with their applying transaction.
    const apps = await db.execute(sql`SELECT payment_id::text AS p, invoice_id::text AS i, amount::text AS a, discount_amount::text AS d,
      applied_date::text AS dt, applied_in_txn_id::text AS inn FROM payment_applications WHERE tenant_id = ${c.tenantId} ORDER BY applied_date, amount`);
    expect(apps.rows).toEqual([
      { p: id('PAY1'), i: id('INV1'), a: '100.0000', d: '6.0000', dt: '2023-05-01', inn: null },
      { p: id('PAY1'), i: id('INV2'), a: '150.0000', d: '0.0000', dt: '2023-05-01', inn: null },
      { p: id('CM1'), i: id('INV2'), a: '50.0000', d: '0.0000', dt: '2023-05-15', inn: id('PAY0') },
    ]);
    // The payment of 0.00 posted (not void) with no lines (finding 6).
    const pay0 = await doc('PAY0');
    expect([pay0.status, pay0.txnType]).toEqual(['posted', 'customer_payment']);
    expect(await db.select().from(journalLines).where(eq(journalLines.transactionId, pay0.id))).toEqual([]);
    // The void: status void, number kept, no lines.
    const inv3 = await doc('INV3');
    expect([inv3.status, inv3.txnNumber]).toEqual(['void', '1003']);
    expect(await db.select().from(journalLines).where(eq(journalLines.transactionId, inv3.id))).toEqual([]);
    // The quantity-only adjustment posts as a labelled journal entry with no lines, not a void.
    const adj = await doc('ADJ1');
    expect([adj.status, adj.txnType, adj.internalNotes]).toEqual(['posted', 'journal_entry', 'Imported InventoryAdjustment (posted as a journal entry).']);
    // A deposit link.
    const dep = await db.execute(sql`SELECT source_transaction_id::text AS s, amount::text AS a FROM deposit_lines WHERE deposit_id = ${id('DEP1')}::uuid`);
    expect(dep.rows).toEqual([{ s: id('PAY1'), a: '250.0000' }]);

    // Lines as given: tags only where staged (no defaults), A/R lines named, the employee line without a contact.
    const lines = async (s: string) => db.select().from(journalLines).where(eq(journalLines.transactionId, id(s))).orderBy(journalLines.lineOrder);
    const inv1 = await lines('INV1');
    expect(inv1.map((l) => [l.accountId, l.debit, l.credit, l.tagId, l.contactId])).toEqual([
      [inv1[0]!.accountId, '106.0000', '0.0000', null, c1],
      [id('A-SALES'), '0.0000', '100.0000', id('T-EAST'), null],
      [inv1[2]!.accountId, '0.0000', '6.0000', null, null],
    ]);
    expect(inv1[1]!.itemId).toBe(id('I-SVC'));
    const je2 = await lines('JE2');
    expect(je2.map((l) => [l.contactId, l.debit])).toEqual([[c1, '10.0000'], [c2, '20.0000'], [c1, '5.0000'], [null, '0.0000']]);
    expect(je2[0]!.accountId).toBe(je2[1]!.accountId); // the second A/R account merged into the system one
    expect((await lines('JE3')).map((l) => l.contactId)).toEqual([null, null]);
    // Inventory parts never sit on a line (costing off), and inventory asset history went to the history account.
    expect((await lines('INV4')).every((l) => l.itemId === null)).toBe(true);
    expect((await lines('BILL2')).map((l) => l.accountId)).toContain(hist);

    // Inventory slice A (finding 4): per-item stock equals the valuation; the asset account equals its total.
    const mv = await db.execute(sql`SELECT SUM(quantity)::text AS q, SUM(value)::text AS v FROM inventory_movements
      WHERE tenant_id = ${c.tenantId} AND item_id = ${id('I-PART')}::uuid`);
    const stock = mv.rows[0] as { q: string; v: string };
    expect([new Decimal(stock.q).toFixed(4), new Decimal(stock.v).toFixed(2)]).toEqual(['7.0000', '70.00']);
    const tbL = await booksTb('2024-12-31');
    expect([tbL.get(id('A-INV'))?.toFixed(2), tbL.get(hist)?.toFixed(2)]).toEqual(['70.00', '5.00']);

    // Sales tax per agency (finding 2): owed AG1 = 27 collected - 21 paid + 1 adjusted = 7.00, AG2 = 3 - 3 = 0, nothing unassigned.
    const agencies = await db.execute(sql`SELECT a.id::text AS id, a.vendor_id::text AS v FROM sales_tax_agencies a WHERE a.tenant_id = ${c.tenantId}`);
    const agencyOf = new Map((agencies.rows as Array<{ id: string; v: string }>).map((x) => [x.v, x.id]));
    const owed = await salesTaxOwed(c.tenantId, c.companyId, '2024-12-31');
    expect(owed.unassigned).toBe('0.00');
    const total = (a: string) => owed.agencies.find((x) => x.agencyId === agencyOf.get(id(a)))?.total;
    expect([total('AG1'), total('AG2') ?? '0.00']).toEqual(['7.00', '0.00']);
    const preview = await previewPayment(c.tenantId, c.companyId, {
      agencyId: agencyOf.get(id('AG1'))!, throughDate: '2024-12-31', date: '2024-12-31', bankAccountId: id('A-CHK'), method: 'electronic',
    });
    expect(preview.owed).toBe('7.00');
    // Owed plus unassigned equals the Sales Tax Payable balance: 27 + 3 collected - 24 paid + 1 adjusted = 7.00.
    expect((await booksTb('2024-12-31')).get(id('A-STP'))?.toFixed(2)).toBe('-7.00');
    // The invoice's rows as given, under its group, with no unassigned row.
    const inv2Tax = await db.execute(sql`SELECT r.tax::text AS tax, i.name AS item, g.name AS doc FROM transaction_tax_lines r
      LEFT JOIN sales_tax_items i ON i.id = r.tax_item_id LEFT JOIN sales_tax_items g ON g.id = r.sales_tax_id
      WHERE r.transaction_id = ${id('INV2')}::uuid ORDER BY i.name`);
    expect(inv2Tax.rows).toEqual([
      { tax: '3.0000', item: 'Hist County 1.5', doc: 'Hist Combined' }, { tax: '12.0000', item: 'Hist State 6', doc: 'Hist Combined' },
    ]);
    const pl = await db.execute(sql`SELECT kind, amount::text AS a, transaction_id::text AS t FROM sales_tax_payment_lines
      WHERE tenant_id = ${c.tenantId} AND kind = 'adjustment'`);
    expect(pl.rows).toEqual([{ kind: 'adjustment', a: '1.0000', t: id('STA1') }]);
    expect(preview.problems.map((x) => x.code)).not.toContain('LEGACY_UNASSIGNED');

    // External ids for every created or matched record and every transaction.
    for (const s of ['A-AR', 'A-AR2', 'A-CHK', 'Class', 'T-EAST', 'C1', 'J1', 'V1', 'I-SVC', 'I-PART', 'INV1', 'PAY0', 'INV3', 'JE4']) {
      expect(ids.get(s), s).toBeTruthy();
    }
    const txnIds = await db.execute(sql`SELECT count(*)::int AS n FROM import_external_ids WHERE tenant_id = ${c.tenantId}
      AND entity_kind = 'transaction' AND import_batch_id = ${batchId}::uuid`);
    expect((txnIds.rows[0] as { n: number }).n).toBe(p.txns.length);
    // Every posted row is stamped with the batch (the opening stock adds one transaction).
    expect((await stamped(c, batchId)).transactions).toBe(p.txns.length + 1);

    // A qbd_sdk batch is never undone (U-310): restore the backup instead.
    const undo = await post(`/batches/${batchId}/undo`, { backupRef: 'x.clb' });
    expect([undo.status, undo.json['error']?.code]).toEqual([409, 'IMPORT_UNDO_USE_RESTORE']);
    // A committed batch can not be deleted, and the same source file can not come in again.
    const del = await h.request('DELETE', `/api/v1/imports/batches/${batchId}`, c.token);
    expect([del.status, del.json['error']?.code]).toEqual([409, 'IMPORT_BATCH_NOT_DRAFT']);
    const again = await post('/batches', {
      sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
      options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: (row.options as { sourceScope: string }).sourceScope },
    }, null);
    expect([again.status, again.json['error']?.code]).toEqual([409, 'IMPORT_ALREADY_COMMITTED']);
  });
});

describe('historical posting refusals (U-276)', () => {
  const tiny = (txns: Row[], links: Row[] = []): Pkg => ({ lists: baseLists().filter((r) => r['kind'] !== 'item' || r['sourceId'] !== 'I-PART'), txns, links, controls: [] });
  const je = (sourceId: string, amount: string, accountRef = 'A-CHK') =>
    txn(sourceId, 'journal_entry', 'GeneralJournal', '2024-01-10', { lines: [ln(accountRef, amount), ln('A-SALES', new Decimal(amount).negated().toFixed())] });

  async function expectNothingPosted(batchId: string) {
    expect(await stamped(c, batchId)).toEqual({ accounts: 0, contacts: 0, transactions: 0, tags: 0 });
    const n = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.companyId, c.companyId));
    expect(n).toEqual([]);
    const ext = await db.execute(sql`SELECT count(*)::int AS n FROM import_external_ids WHERE tenant_id = ${c.tenantId}`);
    expect((ext.rows[0] as { n: number }).n).toBe(0);
    // The fence is gone: an ordinary posting goes through.
    const memo = await h.request('POST', '/api/v1/transactions', c.token, {
      txnType: 'credit_memo', txnDate: '2025-06-15', contactId: c.customer,
      lines: [{ accountId: c.roles['sales'], description: 'Returned', quantity: '1', unitPrice: '10.00' }],
    });
    expect(memo.status, JSON.stringify(memo.json)).toBe(201);
  }

  it('a sub-cent amount fails the whole commit naming its row, and leaves nothing', async () => {
    const { batchId, row } = await importPackage(tiny([je('E1', '10.00'), je('E2', '10.005')]));
    expect(row.status).toBe('failed');
    expect(row.error).toMatchObject({ code: 'AMOUNT_SUBCENT', rowNumber: 2, details: expect.objectContaining({ part: 'txns', sourceId: 'E2' }) });
    expect(JSON.stringify(row.error)).not.toContain('10.005');
    await expectNothingPosted(batchId);
  });

  it('a failure at row k leaves zero rows and the fence released; the batch can be deleted', async () => {
    const { batchId, row } = await importPackage(tiny([je('E1', '1.00'), je('E2', '2.00'), je('E3', '3.00', 'A-NOPE')]));
    expect(row.status).toBe('failed');
    expect(row.error).toMatchObject({ code: 'IMPORT_REF_MISSING', rowNumber: 3, details: expect.objectContaining({ part: 'txns', field: 'lines.0.accountRef' }) });
    await expectNothingPosted(batchId);
    const del = await h.request('DELETE', `/api/v1/imports/batches/${batchId}`, c.token);
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    expect(await db.select().from(importBatches).where(eq(importBatches.id, batchId))).toEqual([]);
    expect(await db.select().from(importSessions).where(eq(importSessions.batchId, batchId))).toEqual([]);
  });

  it('a link that settles more than the document holds is refused (a mis-linked payment), and nothing posts', async () => {
    const p = fullPackage();
    p.links[0] = { kind: 'ar', fromRef: 'PAY1', toRef: 'INV1', amount: '150.00', discount: '6.00', discountAccountRef: 'A-DISC', date: '2023-05-01' };
    const { batchId, row } = await importPackage(p, { inventory: true });
    expect(row.error).toMatchObject({ code: 'IMPORT_LINK_OVERAPPLIED', rowNumber: 1, details: expect.objectContaining({ part: 'links' }) });
    await expectNothingPosted(batchId);
  });

  it('a link to another customer\'s invoice is refused', async () => {
    const p = fullPackage();
    p.links[1] = { kind: 'ar', fromRef: 'PAY1', toRef: 'INV5', amount: '150.00', date: '2023-05-01' };
    const { row } = await importPackage(p, { inventory: true });
    expect(row.error).toMatchObject({ code: 'IMPORT_LINK_CONTACT_MISMATCH', rowNumber: 2 });
  });

  it('sale tax rows that do not explain Sales Tax Payable are refused', async () => {
    const bad = txn('S1', 'invoice', 'Invoice', '2024-01-10', {
      contactRef: 'C1', lines: [ln('A-AR', '106.00'), ln('A-SALES', '-100.00'), ln('A-STP', '-6.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '5.00', base: '100.00' }],
    });
    const { row } = await importPackage(tiny([bad]));
    expect(row.error).toMatchObject({ code: 'IMPORT_TAX_ROWS_MISMATCH', rowNumber: 1 });
  });

  it('opening stock the walk can not take as given yet (quantity 0 with value) is refused naming its row (U-311 lifts it)', async () => {
    const p: Pkg = {
      lists: baseLists(), txns: [je('E1', '1.00')], links: [],
      controls: [
        { kind: 'inventory_valuation', asOf: '2023-12-31', key: 'I-PART', quantity: '0', amount: '0.03' },
        { kind: 'inventory_valuation', asOf: '2024-01-10', key: 'I-PART', quantity: '0', amount: '0.03' },
      ],
    };
    const { batchId, row } = await importPackage(p, { inventory: true });
    // The row at an earlier date is information only; the one at the last date is the opening stock.
    expect(row.error).toMatchObject({ code: 'IMPORT_VALUATION_UNSUPPORTED', rowNumber: 2, details: expect.objectContaining({ part: 'controls', field: 'quantity' }) });
    await expectNothingPosted(batchId);
  });

  it('an A/R line of a journal entry with no name is refused', async () => {
    const { row } = await importPackage(tiny([txn('E1', 'journal_entry', 'GeneralJournal', '2024-01-10', { lines: [ln('A-AR', '5.00'), ln('A-SALES', '-5.00')] })]));
    expect(row.error).toMatchObject({ code: 'IMPORT_AR_AP_NAME_REQUIRED', rowNumber: 1 });
  });

  it('staged rows are checked against their shape at stage: the row index and a code, nothing kept', async () => {
    const b = await createSdk();
    const part = { type: 'txns', rows: [je('E1', '1.00'), { ...je('E2', '1.00'), surprise: true }, { ...je('E3', '1.00'), lines: [ln('A-CHK', '1,00')] }] };
    const r = await post(`/batches/${b}/stage`, { seq: 0, sha256: crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex'), part });
    expect([r.status, r.json['error']?.code]).toEqual([422, 'IMPORT_STAGE_ROW_INVALID']);
    expect(r.json['error'].details.errors.map((e: { index: number; path: string; code: string }) => [e.index, e.path, e.code]))
      .toEqual([[1, '', 'unrecognized_keys'], [2, 'lines.0.amount', 'invalid_string']]);
    expect(JSON.stringify(r.json)).not.toContain('1,00');
    expect(await db.select().from(importSessions).where(eq(importSessions.batchId, b))).toEqual([]);
  });

  it('historical posting outside an import job is 403', async () => {
    await expect(ledger.postTransaction(c.tenantId, {
      txnType: 'journal_entry', txnDate: '2024-01-10', lines: [],
    } as never, c.userId, c.companyId, undefined, { historical: true })).rejects.toMatchObject({ code: 'IMPORT_HISTORICAL_OUTSIDE_BATCH' });
  });

  it('DELETE takes only a qbd_sdk draft: its chunks go with it', async () => {
    const b = await createSdk();
    await stage(b, tiny([je('E1', '1.00')]));
    const r = await h.request('DELETE', `/api/v1/imports/batches/${b}`, c.token);
    expect([r.status, r.json]).toEqual([200, { batchId: b, deleted: true }]);
    const left = await db.select({ n: importRows.rowNo }).from(importRows)
      .innerJoin(importSessions, eq(importSessions.id, importRows.sessionId)).where(eq(importSessions.tenantId, c.tenantId));
    expect(left).toEqual([]);
    const missing = await h.request('DELETE', `/api/v1/imports/batches/${b}`, c.token);
    expect(missing.status).toBe(404);
  });
});

describe.runIf(process.env['IMPORT_PERF'] === '1')('historical posting performance (U-276, IMPORT_PERF=1)', () => {
  it('10,000 transactions in one commit', async () => {
    const N = 10_000;
    const txns: Row[] = [];
    const links: Row[] = [];
    for (let i = 0; i < N / 2; i++) {
      const d = `2024-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`;
      txns.push(txn(`P-INV-${i}`, 'invoice', 'Invoice', d, {
        contactRef: i % 2 ? 'C1' : 'C2', number: `${i}`,
        lines: [ln('A-AR', '106.00'), ln('A-SALES', '-100.00', { itemRef: 'I-SVC', qty: '1', rate: '100', tagRef: 'T-EAST' }), ln('A-STP', '-6.00')],
        tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '6.00', base: '100.00' }],
      }));
      txns.push(txn(`P-PAY-${i}`, 'customer_payment', 'ReceivePayment', d, {
        contactRef: i % 2 ? 'C1' : 'C2', lines: [ln('A-UF', '106.00'), ln('A-AR', '-106.00')],
      }));
      links.push({ kind: 'ar', fromRef: `P-PAY-${i}`, toRef: `P-INV-${i}`, amount: '106.00', date: d });
    }
    const p: Pkg = { lists: baseLists(), txns, links, controls: [] };
    await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
    const b = await createSdk();
    const t0 = Date.now();
    await stage(b, p, 250);
    const t1 = Date.now();
    const row = await commit(b);
    const t2 = Date.now();
    expect([row.status, row.error]).toEqual(['committed', null]);
    // eslint-disable-next-line no-console
    console.log(`U-276 perf: ${N} transactions (${N / 2} invoices with tax rows, ${N / 2} payments, ${N / 2} links): stage ${((t1 - t0) / 1000).toFixed(1)} s, commit ${((t2 - t1) / 1000).toFixed(1)} s`);
    const posted = await db.select({ id: transactions.id }).from(transactions).where(and(eq(transactions.companyId, c.companyId), eq(transactions.importBatchId, b)));
    expect(posted.length).toBe(N);
    void accounts;
  }, 1_800_000);
});
