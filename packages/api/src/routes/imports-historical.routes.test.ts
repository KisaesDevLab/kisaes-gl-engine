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
import {
  companies, importBatches, importRows, importSessions, transactions, journalLines, accounts, contacts, items, tags, salesTaxCodes,
} from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { paymentsRouter } from './payments.routes.js';
import * as billPaymentService from '../services/bill-payment.service.js';
import { assertTxnCap } from '../services/imports/import-historical.service.js';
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
  await db.execute(sql`DELETE FROM reconciliation_lines WHERE reconciliation_id IN (SELECT id FROM reconciliations WHERE tenant_id = ${tenantId})`);
  await db.execute(sql`DELETE FROM reconciliations WHERE tenant_id = ${tenantId}`);
  for (const t of ['sales_tax_payment_lines', 'transaction_tax_lines', 'sales_tax_group_members', 'sales_tax_items', 'sales_tax_agencies',
    'sales_tax_codes', 'bill_payment_applications', 'vendor_credit_applications', 'inventory_movements', 'import_external_ids']) {
    await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE tenant_id = ${tenantId}`);
  }
}

beforeEach(async () => {
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter], ['/api/v1/transactions', transactionsRouter], ['/api/v1/payments', paymentsRouter]]);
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
    // Inactive in the source, used by history: posted, then made inactive.
    acc('A-PDISC', 'Hist Discounts Taken', 'other_revenue', { active: false }),
    // Two sub-accounts with the same own name under different parents: two accounts, never merged.
    acc('A-FA1', 'Hist Truck', 'asset'),
    acc('A-AD1', 'Accumulated Depreciation', 'asset', { parentRef: 'A-FA1', fullName: 'Hist Truck:Accumulated Depreciation' }),
    acc('A-FA2', 'Hist Building', 'asset'),
    acc('A-AD2', 'Accumulated Depreciation', 'asset', { parentRef: 'A-FA2', fullName: 'Hist Building:Accumulated Depreciation' }),
    acc('A-EXP', 'Hist Expense', 'expense'),
    acc('A-INV', 'Hist Inventory Asset', 'asset'),
    acc('A-COGS', 'Hist COGS', 'cogs'),
    acc('A-EQ', 'Hist Equity', 'equity'),
    { kind: 'tag_group', sourceType: 'ClassGroup', sourceId: 'Class', name: 'Class', active: true },
    { kind: 'tag', sourceType: 'Class', sourceId: 'T-EAST', name: 'East', groupRef: 'Class', active: false },
    { kind: 'terms', sourceType: 'Terms', sourceId: 'TM-N30', name: 'Net 30', dateDriven: false, dueDays: 30, active: true },
    { kind: 'payment_method', sourceType: 'PaymentMethod', sourceId: 'PM-CASH', name: 'Cash', active: true },
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C1', contactType: 'customer', displayName: 'Hist Acme', taxAgency: false, termsRef: 'TM-N30', active: true },
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C2', contactType: 'customer', displayName: 'Hist Birch', taxAgency: false, active: false },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'Hist Vendor', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'AG1', contactType: 'vendor', displayName: 'Hist State DOR', taxAgency: true, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'AG2', contactType: 'vendor', displayName: 'Hist County', taxAgency: true, active: true },
    { kind: 'job', sourceType: 'Customer', sourceId: 'J1', customerRef: 'C1', name: 'Hist Acme:Kitchen', active: true },
    { kind: 'name', sourceType: 'Employee', sourceId: 'EMP1', displayName: 'Hist Employee', active: true },
    { kind: 'tax_rate', sourceType: 'Item', sourceId: 'TR1', name: 'Hist State 6', ratePercent: '6', agencyRef: 'AG1', active: true },
    { kind: 'tax_rate', sourceType: 'Item', sourceId: 'TR2', name: 'Hist County 1.5', ratePercent: '1.5', agencyRef: 'AG2', active: true },
    { kind: 'tax_group', sourceType: 'Item', sourceId: 'TG1', name: 'Hist Combined', memberRefs: ['TR1', 'TR2'], active: true },
    { kind: 'tax_code', sourceType: 'SalesTaxCode', sourceId: 'TC-TAX', code: 'HTax', name: 'HTax', taxable: true, active: false },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-SVC', name: 'Hist Service', itemType: 'service', qbType: 'ItemService',
      incomeAccountRef: 'A-SALES', taxCodeRef: 'TC-TAX', salesPrice: '100', active: false },
    // A purchase-only non-inventory item (no income account) and a percent discount item.
    { kind: 'item', sourceType: 'Item', sourceId: 'I-NI', name: 'Hist Supplies', itemType: 'non_inventory', qbType: 'ItemNonInventory',
      expenseAccountRef: 'A-EXP', purchaseCost: '2.5', active: true },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-DISC', name: 'Hist Promo', itemType: 'discount', qbType: 'ItemDiscount',
      incomeAccountRef: 'A-SALES', pricePercent: '10', active: true },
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
      lines: [ln('A-EXP', '300.00', { tagRef: 'T-EAST', itemRef: 'I-NI', qty: '120', rate: '2.5' }), ln('A-AP', '-300.00')],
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
    // A credit memo with tax: its sale row is negative (liability effect).
    txn('CM2', 'credit_memo', 'CreditMemo', '2024-05-01', {
      contactRef: 'C2', number: 'CM-2', lines: [ln('A-AR', '-53.00'), ln('A-SALES', '50.00', { itemRef: 'I-SVC' }), ln('A-STP', '3.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '-3.00', base: '-50.00' }],
    }),
    // Depreciation on the two same-named sub-accounts.
    txn('JE5', 'journal_entry', 'GeneralJournal', '2024-06-30', {
      lines: [ln('A-EXP', '30.00'), ln('A-AD1', '-10.00'), ln('A-AD2', '-20.00')],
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
    { kind: 'open_doc', asOf: '2024-12-31', key: 'CM2', amount: '-53.00' },
    // QuickBooks' trial balance per account at both fiscal year-ends (cumulative, debit − credit).
    ...['2023-12-31', '2024-12-31'].flatMap((asOf) => [...sourceTb(txns, asOf)].map(([key, amount]) => ({ kind: 'trial_balance', asOf, key, amount }))),
  ];
  return { lists: baseLists(), txns, links, controls };
}

/** The trial balance the source reports on a date, per source account (as the desktop stages it from QuickBooks). */
function sourceTb(txns: Row[], asOf: string): Map<string, string> {
  const by = new Map<string, Decimal>();
  for (const t of txns) {
    if ((t['date'] as string) > asOf || t['voided']) continue;
    for (const l of t['lines'] as Row[]) by.set(l['accountRef'] as string, (by.get(l['accountRef'] as string) ?? new Decimal(0)).plus(l['amount'] as string));
  }
  return new Map([...by].filter(([, v]) => !v.isZero()).map(([k, v]) => [k, v.toFixed(2)]));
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

/** The staged trial_balance controls on a date, per engine account (several source accounts can be one). */
function controlTb(p: Pkg, ids: Map<string, string>, asOf: string, group: Map<string, string>): Map<string, Decimal> {
  const out = new Map<string, Decimal>();
  for (const r of p.controls.filter((x) => x['kind'] === 'trial_balance' && x['asOf'] === asOf)) {
    const id = group.get(r['key'] as string) ?? ids.get(r['key'] as string)!;
    out.set(id, (out.get(id) ?? new Decimal(0)).plus(r['amount'] as string));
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
      expect(fix(books), asOf).toEqual(fix(controlTb(p, ids, asOf, new Map([['A-INV', 'inventory']]))));
    }
    // A/R per customer (jobs roll up), at both dates.
    const c1 = id('C1');
    const c2 = id('C2');
    expect(id('J1')).toBe(c1);
    const ar23 = await arByCustomer('2023-12-31');
    expect([ar23.by.get(c1)?.toFixed(2), ar23.by.get(c2)?.toFixed(2) ?? '0.00']).toEqual(['15.00', '0.00']);
    const ar24 = await arByCustomer('2024-12-31');
    expect([ar24.by.get(c1)?.toFixed(2), ar24.by.get(c2)?.toFixed(2)]).toEqual(['30.00', '133.00']);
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

    // Sales tax per agency (finding 2): owed AG1 = 27 collected - 3 credited - 21 paid + 1 adjusted = 4.00, AG2 = 3 - 3 = 0, nothing unassigned.
    const agencies = await db.execute(sql`SELECT a.id::text AS id, a.vendor_id::text AS v FROM sales_tax_agencies a WHERE a.tenant_id = ${c.tenantId}`);
    const agencyOf = new Map((agencies.rows as Array<{ id: string; v: string }>).map((x) => [x.v, x.id]));
    const owed = await salesTaxOwed(c.tenantId, c.companyId, '2024-12-31');
    expect(owed.unassigned).toBe('0.00');
    const total = (a: string) => owed.agencies.find((x) => x.agencyId === agencyOf.get(id(a)))?.total;
    expect([total('AG1'), total('AG2') ?? '0.00']).toEqual(['4.00', '0.00']);
    const preview = await previewPayment(c.tenantId, c.companyId, {
      agencyId: agencyOf.get(id('AG1'))!, throughDate: '2024-12-31', date: '2024-12-31', bankAccountId: id('A-CHK'), method: 'electronic',
    });
    expect(preview.owed).toBe('4.00');
    // Owed plus unassigned equals the Sales Tax Payable balance: 30 collected - 3 credited - 24 paid + 1 adjusted = 4.00.
    expect((await booksTb('2024-12-31')).get(id('A-STP'))?.toFixed(2)).toBe('-4.00');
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

    // Same-named sub-accounts stay two accounts with their own balances.
    expect(id('A-AD1')).not.toBe(id('A-AD2'));
    expect([tbL.get(id('A-AD1'))?.toFixed(2), tbL.get(id('A-AD2'))?.toFixed(2)]).toEqual(['-10.00', '-20.00']);
    // Records inactive in the source took their history, then went inactive.
    const active = async (t: typeof accounts | typeof contacts | typeof items | typeof tags | typeof salesTaxCodes, rowId: string) =>
      (await db.select({ a: t.isActive }).from(t).where(eq(t.id, rowId)))[0]?.a;
    const [codeTax] = await db.select({ id: salesTaxCodes.id }).from(salesTaxCodes).where(and(eq(salesTaxCodes.companyId, c.companyId), eq(salesTaxCodes.code, 'HTax')));
    expect([await active(accounts, id('A-PDISC')), await active(contacts, c2), await active(items, id('I-SVC')), await active(tags, id('T-EAST')),
      await active(salesTaxCodes, codeTax!.id), await active(items, id('I-NI'))]).toEqual([false, false, false, false, false, true]);
    // A purchase-only item keeps its place on the line.
    expect((await lines('BILL1'))[0]!.itemId).toBe(id('I-NI'));

    // The engine's own operations on imported documents: receive the rest of INV2, pay BILL2.
    const rcv = await h.receive(c, {
      customerId: c1, depositTo: id('A-UF'), date: '2025-01-10', amount: '15.00', applications: [{ invoiceId: id('INV2'), amount: '15.00' }],
    }, { 'Idempotency-Key': key() });
    expect(rcv.status, JSON.stringify(rcv.json)).toBe(201);
    await billPaymentService.payBills(c.tenantId, {
      bankAccountId: id('A-CHK'), txnDate: '2025-01-10', method: 'ach', bills: [{ billId: id('BILL2'), amount: '100.00' }],
    } as never, c.userId, c.companyId);
    expect([(await doc('INV2')).balanceDue, (await doc('INV2')).invoiceStatus]).toEqual(['0.0000', 'paid']);
    expect([(await doc('BILL2')).balanceDue, (await doc('BILL2')).billStatus]).toEqual(['0.0000', 'paid']);
    const ar25 = await arByCustomer('2025-01-31');
    expect(ar25.by.get(c1)?.toFixed(2)).toBe('15.00'); // JE2's two lines for the customer
    expect(await apOpenItemsAsOf(db, { tenantId: c.tenantId, companyId: c.companyId, asOf: '2025-01-31' })).toEqual([]);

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

  it('a payment linked to the wrong invoice of the same customer ties per customer but not per document (finding 7)', async () => {
    const inv = (sourceId: string, date: string) => txn(sourceId, 'invoice', 'Invoice', date, { contactRef: 'C1', lines: [ln('A-AR', '100.00'), ln('A-SALES', '-100.00')] });
    const p: Pkg = {
      lists: tiny([]).lists,
      txns: [inv('X1', '2024-01-05'), inv('X2', '2024-01-06'),
        txn('P1', 'customer_payment', 'ReceivePayment', '2024-01-10', { contactRef: 'C1', lines: [ln('A-UF', '100.00'), ln('A-AR', '-100.00')] })],
      // QuickBooks applied P1 to X1; this package links it to X2.
      links: [{ kind: 'ar', fromRef: 'P1', toRef: 'X2', amount: '100.00', date: '2024-01-10' }],
      controls: [
        { kind: 'ar_aging', asOf: '2024-01-10', key: 'C1', amount: '100.00' },
        { kind: 'open_doc', asOf: '2024-01-10', key: 'X2', amount: '100.00' },
      ],
    };
    const { batchId, row } = await importPackage(p);
    expect(row.status).toBe('committed');
    const ids = await extIds(batchId);
    const ar = await arByCustomer('2024-01-10');
    expect(ar.by.get(ids.get('C1')!)?.toFixed(2)).toBe('100.00'); // the customer total ties
    const open = new Map(ar.items.map((i) => [i.txnId, i.openExact]));
    // The open_doc control says X2 is open; the books say X1 is: the per-document check shows the mis-link.
    expect([open.get(ids.get('X1')!), open.get(ids.get('X2')!)]).toEqual(['100.0000', undefined]);
  });

  it('the transaction cap: 100,000 pass, one more is refused', () => {
    expect(() => assertTxnCap(100_000)).not.toThrow();
    expect(() => assertTxnCap(100_001)).toThrow(expect.objectContaining({ code: 'IMPORT_TOO_MANY_TRANSACTIONS', details: { count: 100_001, max: 100_000 } }));
  });

  it('sale tax rows that do not explain Sales Tax Payable are refused', async () => {
    const bad = txn('S1', 'invoice', 'Invoice', '2024-01-10', {
      contactRef: 'C1', lines: [ln('A-AR', '106.00'), ln('A-SALES', '-100.00'), ln('A-STP', '-6.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '5.00', base: '100.00' }],
    });
    const { row } = await importPackage(tiny([bad]));
    expect(row.error).toMatchObject({ code: 'IMPORT_TAX_ROWS_MISMATCH', rowNumber: 1 });
  });

  it('a failed commit leaves no inventory freeze date (U-311)', async () => {
    const p: Pkg = {
      lists: baseLists(), txns: [je('E1', '1.00')], links: [{ kind: 'ar', fromRef: 'NOPE', toRef: 'E1', amount: '1.00', date: '2024-01-10' }],
      controls: [{ kind: 'inventory_valuation', asOf: '2024-01-10', key: 'I-PART', quantity: '1', amount: '10.00' }],
    };
    const { batchId, row } = await importPackage(p, { inventory: true });
    expect(row.status).toBe('failed');
    await expectNothingPosted(batchId);
    const [co] = await db.select({ f: companies.inventoryFrozenThrough }).from(companies).where(eq(companies.id, c.companyId));
    expect(co!.f).toBeNull();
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

describe('inventory freeze date and opening stock as given (U-311, imports-inventory-freeze-v1)', () => {
  const L = '2024-06-30';
  const part = (sourceId: string, name: string): Row => ({
    kind: 'item', sourceType: 'Item', sourceId, name, itemType: 'inventory_part', qbType: 'ItemInventory',
    incomeAccountRef: 'A-SALES', assetAccountRef: 'A-INV', cogsAccountRef: 'A-COGS', expenseAccountRef: 'A-COGS', purchaseCost: '5', active: true,
  });
  const val = (key: string, quantity: string, amount: string): Row => ({ kind: 'inventory_valuation', asOf: L, key, quantity, amount });
  /** History ending on L; opening stock: normal, value at quantity 0, sold short, quantity and value of opposite signs. */
  const stockPackage = (): Pkg => ({
    lists: [...baseLists(), part('I-P0', 'Hist Dust'), part('I-NEG', 'Hist Short'), part('I-OPP', 'Hist Odd')],
    txns: [
      txn('E0', 'journal_entry', 'GeneralJournal', '2024-01-10', { lines: [ln('A-INV', '50.00'), ln('A-EQ', '-50.00')] }),
      txn('E1', 'journal_entry', 'GeneralJournal', L, { lines: [ln('A-CHK', '1.00'), ln('A-SALES', '-1.00')] }),
    ],
    links: [],
    controls: [val('I-PART', '10', '100.00'), val('I-P0', '0', '0.03'), val('I-NEG', '-2', '-20.00'), val('I-OPP', '3', '-1.50')],
  });

  let ids = new Map<string, string>();
  const id = (s: string) => ids.get(s)!;
  const bill = (item: string, date: string, qty: string, amount: string) => ledger.postTransaction(c.tenantId, {
    txnType: 'bill', txnDate: date, contactId: id('V1'), total: amount, balanceDue: amount, amountPaid: '0', billStatus: 'unpaid',
    lines: [{ accountId: id('A-INV'), itemId: id(item), quantity: qty, debit: amount, credit: '0' }, { accountId: id('A-AP'), contactId: id('V1'), debit: '0', credit: amount }],
  } as never, c.userId, c.companyId);
  const sell = (item: string, date: string, qty: string, amount: string) => ledger.postTransaction(c.tenantId, {
    txnType: 'invoice', txnDate: date, contactId: id('C1'), total: amount, balanceDue: amount, amountPaid: '0',
    lines: [{ accountId: id('A-AR'), contactId: id('C1'), debit: amount, credit: '0' }, { accountId: id('A-SALES'), itemId: id(item), quantity: qty, debit: '0', credit: amount }],
  } as never, c.userId, c.companyId);
  /** Per item: the latest running quantity and value (what the item list shows). */
  const stock = async () => {
    const r = await db.execute(sql`SELECT DISTINCT ON (m.item_id) m.item_id::text AS item, m.running_qty::text AS q, m.running_value::text AS v, m.last_cost::text AS l
      FROM inventory_movements m WHERE m.tenant_id = ${c.tenantId} AND m.voided = false
      ORDER BY m.item_id, m.movement_date DESC, m.txn_created_at DESC, m.transaction_id DESC, m.id DESC`);
    return new Map((r.rows as Array<{ item: string; q: string; v: string; l: string }>).map((x) => [x.item, x]));
  };
  /** Per-item value summed against the inventory asset account's posted lines (the tie). */
  const expectTie = async (when: string) => {
    const s = await stock();
    const items = [...s.values()].reduce((a, x) => a.plus(x.v), new Decimal(0));
    const gl = await db.execute(sql`SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS gl FROM journal_lines jl
      JOIN transactions t ON t.id = jl.transaction_id WHERE jl.tenant_id = ${c.tenantId} AND jl.account_id = ${id('A-INV')}::uuid AND t.status = 'posted'`);
    expect(items.toFixed(2), when).toBe(new Decimal((gl.rows[0] as { gl: string }).gl).toFixed(2));
    // And per item: each movement's running value is the sum of its own and earlier figures (I1).
    const i1 = await db.execute(sql`SELECT count(*)::int AS n FROM (SELECT m.running_value, SUM(m.value + m.correction + m.residual) OVER (PARTITION BY m.item_id
      ORDER BY m.movement_date, m.txn_created_at, m.transaction_id, m.id) AS s FROM inventory_movements m WHERE m.tenant_id = ${c.tenantId} AND m.voided = false) x
      WHERE x.running_value <> x.s`);
    expect((i1.rows[0] as { n: number }).n, when).toBe(0);
  };
  /** The opening stock: its movements and journal lines, to compare before and after later postings. */
  const opening = async () => {
    const mv = await db.execute(sql`SELECT m.item_id::text AS item, m.kind, m.quantity::text AS q, m.value::text AS v, m.correction::text AS c, m.residual::text AS r,
        m.running_qty::text AS rq, m.running_value::text AS rv, m.correction_share::text AS cs, m.movement_date::text AS d, t.id::text AS t
      FROM inventory_movements m JOIN transactions t ON t.id = m.transaction_id
      WHERE m.tenant_id = ${c.tenantId} AND t.txn_type = 'inventory_adjustment' ORDER BY m.item_id`);
    const lines = await db.execute(sql`SELECT jl.account_id::text AS a, jl.item_id::text AS i, jl.debit::text AS dr, jl.credit::text AS cr, jl.line_role AS role
      FROM journal_lines jl JOIN transactions t ON t.id = jl.transaction_id
      WHERE jl.tenant_id = ${c.tenantId} AND t.txn_type = 'inventory_adjustment' ORDER BY jl.line_order`);
    return { mv: mv.rows as Array<Record<string, string>>, lines: lines.rows };
  };

  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-inventory-freeze-v1');
  });

  it('the commit sets the freeze date; opening stock posts exactly as given; later postings cost from it; history never changes; value ties', async () => {
    const { batchId, row } = await importPackage(stockPackage(), { inventory: true });
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    ids = await extIds(batchId);
    const [co] = await db.select({ f: companies.inventoryFrozenThrough }).from(companies).where(eq(companies.id, c.companyId));
    expect(co!.f).toBe(L);
    const sessionResult = Object.values((row.result as { sessions: Record<string, { historical: unknown }> }).sessions)[0]!;
    expect(sessionResult.historical).toMatchObject({ inventoryFrozenThrough: L, openingStock: { items: 4, value: '78.53', date: L } });
    const { getSettings } = await import('../services/company.service.js');
    expect((await getSettings(c.tenantId, c.companyId) as { inventoryFrozenThrough: string | null }).inventoryFrozenThrough).toBe(L);

    // Opening stock as given: value at quantity 0 stays (no residual), opposite signs, sold short; no correction anywhere.
    const before = await opening();
    const byItem = new Map(before.mv.map((m) => [m['item'], m]));
    expect(['I-PART', 'I-P0', 'I-NEG', 'I-OPP'].map((s) => { const m = byItem.get(id(s))!; return [s, m['q'], m['v'], m['c'], m['r'], m['rq'], m['rv']]; })).toEqual([
      ['I-PART', '10.0000', '100.0000', '0.0000', '0.0000', '10.0000', '100.0000'],
      ['I-P0', '0.0000', '0.0300', '0.0000', '0.0000', '0.0000', '0.0300'],
      ['I-NEG', '-2.0000', '-20.0000', '0.0000', '0.0000', '-2.0000', '-20.0000'],
      ['I-OPP', '3.0000', '-1.5000', '0.0000', '0.0000', '3.0000', '-1.5000'],
    ]);
    expect(before.lines.some((l) => (l as { role: string | null }).role !== null)).toBe(false); // no derived lines on the opening stock
    await expectTie('after the import');

    // A backdated bill for an imported item dated inside history (or on the last date) is refused; nothing posts.
    for (const date of ['2024-06-15', L]) {
      await expect(bill('I-PART', date, '1', '10.00')).rejects.toMatchObject({ statusCode: 409, code: 'INVENTORY_FROZEN_BEFORE', details: { date: L } });
    }
    // A posting with no inventory part inside history is not affected (the closing date's rules are unchanged; none is set).
    await expect(ledger.postTransaction(c.tenantId, {
      txnType: 'journal_entry', txnDate: '2024-06-15', lines: [{ accountId: id('A-CHK'), debit: '2.00', credit: '0' }, { accountId: id('A-SALES'), debit: '0', credit: '2.00' }],
    } as never, c.userId, c.companyId)).resolves.toBeTruthy();
    // The opening stock itself can't be voided or deleted (it is dated the last date).
    const openingTxn = before.mv[0]!['t']!;
    await expect(ledger.voidTransaction(c.tenantId, openingTxn, 'test', c.userId)).rejects.toMatchObject({ code: 'INVENTORY_FROZEN_BEFORE' });
    await expect(ledger.deleteTransaction(c.tenantId, openingTxn, { userId: c.userId } as never)).rejects.toMatchObject({ code: 'INVENTORY_FROZEN_BEFORE' });

    // After the freeze date, average cost continues from QuickBooks' quantity and value.
    await bill('I-PART', '2024-07-05', '5', '60.00');
    let s = await stock();
    expect([s.get(id('I-PART'))!.q, s.get(id('I-PART'))!.v, s.get(id('I-PART'))!.l]).toEqual(['15.0000', '160.0000', '10.666667']);
    await sell('I-PART', '2024-07-10', '1', '20.00');
    s = await stock();
    expect([s.get(id('I-PART'))!.q, s.get(id('I-PART'))!.v]).toEqual(['14.0000', '149.3300']); // relief round2(160 / 15) = 10.67
    // Sold short in QuickBooks: the receipt that cures it carries the correction (24.00 - 20.00), dated after the freeze.
    const cure = await bill('I-NEG', '2024-07-05', '5', '60.00');
    const cureMv = await db.execute(sql`SELECT correction::text AS c, running_qty::text AS rq, running_value::text AS rv FROM inventory_movements
      WHERE tenant_id = ${c.tenantId} AND transaction_id = ${cure.id}::uuid`);
    expect(cureMv.rows).toEqual([{ c: '-4.0000', rq: '3.0000', rv: '36.0000' }]);
    // Value at quantity 0: a receipt adds to it, a sale of everything takes it all.
    await bill('I-P0', '2024-07-05', '1', '5.00');
    await sell('I-P0', '2024-07-06', '1', '9.00');
    s = await stock();
    expect([s.get(id('I-P0'))!.q, s.get(id('I-P0'))!.v]).toEqual(['0.0000', '0.0000']);
    // Opposite signs: selling the 3 units brings the -1.50 back to 0.
    await sell('I-OPP', '2024-07-06', '3', '9.00');
    s = await stock();
    expect([s.get(id('I-OPP'))!.q, s.get(id('I-OPP'))!.v]).toEqual(['0.0000', '0.0000']);
    // An edit that would move a later document into history is refused too (the new date counts).
    const late = await bill('I-PART', '2024-07-20', '1', '11.00');
    const { updateBill } = await import('../services/bill.service.js');
    await expect(updateBill(c.tenantId, late.id, {
      contactId: id('V1'), txnDate: '2024-06-20', lines: [{ accountId: id('A-INV'), amount: '11.00', itemId: id('I-PART'), quantity: '1', unitPrice: '11.00' }],
    } as never, c.userId, c.companyId)).rejects.toMatchObject({ code: 'INVENTORY_FROZEN_BEFORE' });
    await expectTie('after the later postings');

    // History is untouched: the opening stock's movements and lines are exactly as imported, also after a full re-walk.
    expect(await opening()).toEqual(before);
    const { rewalkCompany } = await import('../services/inventory-costing.service.js');
    await db.transaction(async (tx) => { await rewalkCompany(tx, c.tenantId, c.companyId, 'test'); });
    expect(await opening()).toEqual(before);
    await expectTie('after a re-walk');
  }, 120_000);
});

describe('opening reconciliation from reconciled lines (U-277, imports-cleared-v1)', () => {
  const recPackage = (controls: Row[]): Pkg => ({
    lists: [...baseLists(),
      acc('A-BNK', 'Hist Recon Bank', 'asset', { qbType: 'Bank' }),
      acc('A-SAV', 'Hist Recon Savings', 'asset', { qbType: 'Bank' }),
      acc('A-CC', 'Hist Recon Card', 'liability', { qbType: 'CreditCard' })],
    txns: [
      txn('R1', 'journal_entry', 'Deposit', '2024-01-05', { lines: [ln('A-BNK', '100.00', { reconciled: true }), ln('A-SALES', '-100.00')] }),
      txn('R2', 'journal_entry', 'Check', '2024-01-20', { lines: [ln('A-EXP', '30.00'), ln('A-BNK', '-30.00', { reconciled: true })] }),
      txn('R3', 'journal_entry', 'CreditCardCharge', '2024-01-25', { lines: [ln('A-EXP', '40.00'), ln('A-CC', '-40.00', { reconciled: true })] }),
      txn('R4', 'journal_entry', 'Check', '2024-02-01', { lines: [ln('A-CC', '25.00', { reconciled: true }), ln('A-BNK', '-25.00', { reconciled: true })] }),
      // Cleared, not reconciled: arrives uncleared, counted.
      txn('R5', 'journal_entry', 'Check', '2024-02-10', { lines: [ln('A-EXP', '10.00'), ln('A-BNK', '-10.00', { cleared: true })] }),
      // Nothing; and a reconciled flag on an expense line (not a bank or card account): counted, left uncleared.
      txn('R6', 'journal_entry', 'Check', '2024-02-15', { lines: [ln('A-EXP', '5.00', { reconciled: true }), ln('A-BNK', '-5.00')] }),
      txn('R7', 'journal_entry', 'Deposit', '2024-02-16', { lines: [ln('A-SAV', '7.00'), ln('A-SALES', '-7.00')] }),
    ],
    links: [],
    controls,
  });
  const goodControls = (): Row[] => [
    { kind: 'reconciled', asOf: '2023-12-31', key: 'A-BNK', amount: '0.00' },
    { kind: 'reconciled', asOf: '2024-02-01', key: 'A-BNK', amount: '45.00' },
    { kind: 'reconciled', asOf: '2024-02-01', key: 'A-CC', amount: '-15.00' },
  ];
  const recons = async () => (await db.execute(sql`SELECT r.account_id::text AS a, r.company_id::text AS co, r.statement_date::text AS d,
      r.statement_ending_balance::text AS e, r.beginning_balance::text AS b, r.cleared_balance::text AS cb, r.difference::text AS diff, r.status,
      (SELECT count(*)::int FROM reconciliation_lines rl WHERE rl.reconciliation_id = r.id AND rl.is_cleared) AS n
    FROM reconciliations r WHERE r.tenant_id = ${c.tenantId} ORDER BY r.statement_ending_balance DESC`)).rows;

  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-cleared-v1');
  });

  it('one completed reconciliation per bank and card account; the next one begins from the control; the register shows R; undo is refused', async () => {
    const { batchId, row } = await importPackage(recPackage(goodControls()), { inventory: true });
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const ids = await extIds(batchId);
    const id = (s: string) => ids.get(s)!;
    // The savings account has no reconciled lines: no reconciliation.
    expect(await recons()).toEqual([
      { a: id('A-BNK'), co: c.companyId, d: '2024-02-01', e: '45.0000', b: '0.0000', cb: '45.0000', diff: '0.0000', status: 'complete', n: 3 },
      { a: id('A-CC'), co: c.companyId, d: '2024-02-01', e: '-15.0000', b: '0.0000', cb: '-15.0000', diff: '0.0000', status: 'complete', n: 2 },
    ]);
    const sessionResult = Object.values((row.result as { sessions: Record<string, { historical: unknown }> }).sessions)[0]!;
    expect(sessionResult.historical).toMatchObject({ reconciled: { accounts: 2, lines: 5, otherAccountLines: 1, clearedNotReconciled: 1 } });

    // The first real reconciliation begins from the control (bank as is; a card statement typed as printed, flipped).
    const reconciliation = await import('../services/reconciliation.service.js');
    const bank = await reconciliation.start(c.tenantId, id('A-BNK'), '2024-03-31', '30.00', { companyId: c.companyId, userId: c.userId });
    expect(bank.beginningBalance).toBe('45.0000');
    const worksheet = await db.execute(sql`SELECT jl.debit::text AS dr, jl.credit::text AS cr FROM reconciliation_lines rl
      JOIN journal_lines jl ON jl.id = rl.journal_line_id WHERE rl.reconciliation_id = ${bank.id}::uuid ORDER BY jl.credit`);
    // Only the lines not reconciled in the source are on it (the cleared-only one arrives uncleared).
    expect(worksheet.rows).toEqual([{ dr: '0.0000', cr: '5.0000' }, { dr: '0.0000', cr: '10.0000' }]);
    const card = await reconciliation.start(c.tenantId, id('A-CC'), '2024-03-31', '15.00', { companyId: c.companyId, userId: c.userId });
    expect(card.beginningBalance).toBe('-15.0000');

    // The register: reconciled lines show reconciled, the rest uncleared.
    const status = await db.execute(sql`SELECT t.source_id AS s,
        COALESCE(BOOL_OR(rl.is_cleared AND r.status = 'complete'), false) AS rec, COALESCE(BOOL_OR(rl.is_cleared), false) AS clr
      FROM journal_lines jl JOIN transactions t ON t.id = jl.transaction_id
      LEFT JOIN reconciliation_lines rl ON rl.journal_line_id = jl.id LEFT JOIN reconciliations r ON r.id = rl.reconciliation_id
      WHERE jl.tenant_id = ${c.tenantId} AND jl.account_id = ${id('A-BNK')}::uuid GROUP BY t.source_id ORDER BY t.source_id`);
    expect(status.rows).toEqual([
      { s: 'R1', rec: true, clr: true }, { s: 'R2', rec: true, clr: true }, { s: 'R4', rec: true, clr: true },
      { s: 'R5', rec: false, clr: false }, { s: 'R6', rec: false, clr: false },
    ]);

    // A qbd_sdk batch is never undone: restore the backup.
    const undo = await post(`/batches/${batchId}/undo`, { backupRef: 'x.clb' });
    expect([undo.status, undo.json['error']?.code]).toEqual([409, 'IMPORT_UNDO_USE_RESTORE']);
  });

  it('a control that does not equal the reconciled lines fails the commit naming its row; nothing posts, no reconciliation', async () => {
    const controls = goodControls();
    controls[1] = { ...controls[1]!, amount: '44.00' };
    const { row } = await importPackage(recPackage(controls), { inventory: true });
    expect(row.status).toBe('failed');
    expect(row.error).toMatchObject({ code: 'IMPORT_RECONCILED_MISMATCH', rowNumber: 2, details: expect.objectContaining({ part: 'controls', field: 'amount' }) });
    expect(await recons()).toEqual([]);
    const n = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.companyId, c.companyId));
    expect(n).toEqual([]);
  });

  it('reconciled lines with no control fail the commit naming the account', async () => {
    const { row } = await importPackage(recPackage(goodControls().filter((x) => x['key'] !== 'A-CC')), { inventory: true });
    expect(row.error).toMatchObject({ code: 'IMPORT_RECONCILED_MISMATCH', details: expect.objectContaining({ part: 'controls', sourceId: 'A-CC' }) });
    expect(await recons()).toEqual([]);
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
