// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// cash-basis-cogs-on-sale-v1 (U-335; owner 2026-12-10 "Match QuickBooks";
// ClientLedger P35.1c S1 case 4): on cash basis the COGS and inventory lines
// of a sale stay on the sale's own date, paid or not, as QuickBooks Desktop
// keeps them; the sale's income still follows its payments. The same for an
// imported and a native invoice. Accrual is untouched; a credit memo applied
// across a year-end (S1 case 3, no inventory) is unchanged.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { creditMemosRouter } from './credit-memos.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import * as batchService from '../services/imports/import-batch.service.js';
import { cashBasisLinesWith, executeCashBasis } from '../services/report.service.js';
import { CASH_BASIS_NOTE } from '../services/inventory-report.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;

async function cleanHistorical(tenantId: string): Promise<void> {
  for (const t of ['bill_payment_applications', 'vendor_credit_applications', 'inventory_movements', 'import_external_ids']) {
    await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE tenant_id = ${tenantId}`);
  }
}

beforeEach(async () => {
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter], ['/api/v1/invoices', invoicesRouter], ['/api/v1/credit-memos', creditMemosRouter]], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

type Row = Record<string, unknown>;
const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});
const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});
const pay = (id: string, cust: string, date: string, amt: string) =>
  txn(id, 'customer_payment', 'ReceivePayment', date, { contactRef: cust, lines: [ln('A-CHK', amt), ln('A-AR', `-${amt}`)] });

const L = '2025-01-15';

const lists: Row[] = [
  acc('A-AR', 'Accounts Receivable', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
  acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
  acc('A-CHK', 'CG Checking', 'asset', { qbType: 'Bank' }),
  acc('A-EQ', 'CG Equity', 'equity'),
  acc('A-SALES-C', 'CG Case3 Sales', 'revenue'),
  acc('A-SALES-D', 'CG Part Sales', 'revenue'),
  acc('A-INV', 'CG Inventory Asset', 'asset'),
  acc('A-COGS', 'CG COGS', 'cogs'),
  acc('A-BAD', 'CG Bad Debt', 'expense'),
  ...['C3', 'C4'].map((id) => ({ kind: 'contact', sourceType: 'Customer', sourceId: id, contactType: 'customer', displayName: `CG ${id}`, taxAgency: false, active: true })),
  { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'CG Vendor', taxAgency: false, active: true },
  { kind: 'item', sourceType: 'Item', sourceId: 'I-PART', name: 'CG Widget', itemType: 'inventory_part', qbType: 'ItemInventory',
    incomeAccountRef: 'A-SALES-D', assetAccountRef: 'A-INV', cogsAccountRef: 'A-COGS', expenseAccountRef: 'A-COGS', purchaseCost: '10', active: true },
];

const txns: Row[] = [
  txn('E0', 'journal_entry', 'GeneralJournal', '2023-12-01', { lines: [ln('A-CHK', '5000.00'), ln('A-EQ', '-5000.00')] }),
  // S1 case 3: a credit memo dated before the invoice it is applied to (no inventory): unchanged by U-335.
  txn('CM3', 'credit_memo', 'CreditMemo', '2023-12-20', { contactRef: 'C3', number: 'CM3', lines: [ln('A-AR', '-50.00'), ln('A-SALES-C', '50.00')] }),
  txn('INV3', 'invoice', 'Invoice', '2024-01-10', { contactRef: 'C3', number: '3', lines: [ln('A-AR', '120.00'), ln('A-SALES-C', '-120.00')] }),
  pay('PAY3', 'C3', '2024-02-01', '70.00'),
  txn('BILL4', 'bill', 'Bill', '2024-02-01', { contactRef: 'V1', number: 'B4',
    lines: [ln('A-INV', '500.00', { itemRef: 'I-PART', qty: '50', rate: '10' }), ln('A-AP', '-500.00')] }),
  txn('BP4', 'bill_payment', 'BillPaymentCheck', '2024-02-15', { contactRef: 'V1', lines: [ln('A-AP', '500.00'), ln('A-CHK', '-500.00')] }),
  // S1 case 4: an inventory sale paid in the next year.
  txn('INV4', 'invoice', 'Invoice', '2024-11-20', { contactRef: 'C4', number: '4', lines: [ln('A-AR', '300.00'),
    ln('A-SALES-D', '-300.00', { itemRef: 'I-PART', qty: '12', rate: '25' }),
    ln('A-COGS', '120.00', { itemRef: 'I-PART', lineRole: 'cogs' }), ln('A-INV', '-120.00', { itemRef: 'I-PART', lineRole: 'inventory_relief' })] }),
  pay('PAY4', 'C4', L, '300.00'),
];

const links: Row[] = [
  { kind: 'ar', fromRef: 'CM3', toRef: 'INV3', amount: '50.00', date: '2024-01-10' },
  { kind: 'ar', fromRef: 'PAY3', toRef: 'INV3', amount: '70.00', date: '2024-02-01' },
  { kind: 'ap', fromRef: 'BP4', toRef: 'BILL4', amount: '500.00', date: '2024-02-15' },
  { kind: 'ar', fromRef: 'PAY4', toRef: 'INV4', amount: '300.00', date: L },
];

const controls: Row[] = [{ kind: 'inventory_valuation', asOf: L, key: 'I-PART', keyName: 'CG Widget', quantity: '38', amount: '380.00' }];

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});

async function importPackage(parts: { lists: Row[]; txns: Row[]; links: Row[]; controls: Row[] } = { lists, txns, links, controls }): Promise<Map<string, string>> {
  await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  const created = await post('/imports/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}` },
  }, null);
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const batchId = created.json['batch']['id'] as string;
  let seq = 0;
  for (const [type, rows] of [['lists', parts.lists], ['txns', parts.txns], ['links', parts.links], ['controls', parts.controls]] as const) {
    const part = { type, rows };
    const sha256 = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
    const r = await post(`/imports/batches/${batchId}/stage`, { seq: seq++, sha256, part });
    expect(r.status, JSON.stringify(r.json).slice(0, 2000)).toBe(200);
  }
  const r = await post(`/imports/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  await batchService.__batchJobs.last;
  const [b] = (await db.execute(sql`SELECT status, error FROM import_batches WHERE id = ${batchId}`)).rows as Array<{ status: string; error: unknown }>;
  expect(b?.status, JSON.stringify(b)).toBe('committed');
  const ids = await db.execute(sql`SELECT source_id, entity_id::text AS id FROM import_external_ids WHERE tenant_id = ${c.tenantId} AND company_id = ${c.companyId}`);
  return new Map((ids.rows as Array<{ source_id: string; id: string }>).map((x) => [x.source_id, x.id]));
}

/** Profit and loss per account name, from..to, on cash basis (the one virtual ledger) or accrual. */
async function pl(basis: 'cash' | 'accrual', from: string, to: string): Promise<Record<string, string>> {
  const sign = sql`CASE WHEN a.account_type IN ('revenue', 'other_revenue') THEN credit - debit ELSE debit - credit END`;
  const r = basis === 'cash'
    ? await executeCashBasis(sql`WITH ${cashBasisLinesWith(c.tenantId, from, to, c.companyId)}
        SELECT a.name, SUM(${sign})::numeric(19,2)::text AS amt FROM cb_lines cb JOIN accounts a ON a.id = cb.account_id AND a.tenant_id = ${c.tenantId}
        WHERE a.account_type NOT IN ('asset', 'liability', 'equity') GROUP BY a.name`)
    : await db.execute(sql`SELECT a.name, SUM(${sign})::numeric(19,2)::text AS amt FROM journal_lines jl
        JOIN transactions t ON t.id = jl.transaction_id JOIN accounts a ON a.id = jl.account_id
        WHERE t.company_id = ${c.companyId} AND t.status = 'posted' AND jl.is_void_reversal = false
          AND t.txn_date BETWEEN ${from}::date AND ${to}::date AND a.account_type NOT IN ('asset', 'liability', 'equity') GROUP BY a.name`);
  return Object.fromEntries((r.rows as Array<{ name: string; amt: string }>).filter((x) => x.amt !== '0.00').map((x) => [x.name, x.amt]).sort());
}

async function cashBalances(asOf: string): Promise<{ total: string; inventory: string }> {
  const r = await executeCashBasis(sql`WITH ${cashBasisLinesWith(c.tenantId, null, asOf, c.companyId)}
    SELECT COALESCE(SUM(debit - credit), 0)::numeric(19,2)::text AS total,
      COALESCE(SUM(debit - credit) FILTER (WHERE a.name IN ('CG Inventory Asset', 'Inventory before conversion')), 0)::numeric(19,2)::text AS inventory
    FROM cb_lines cb JOIN accounts a ON a.id = cb.account_id AND a.tenant_id = ${c.tenantId}`);
  return r.rows[0] as { total: string; inventory: string };
}

/** Cash-basis and register (posted) balance of one account at a date, debit - credit. */
async function bankTies(name: string, asOf: string): Promise<[string, string]> {
  const cb = await executeCashBasis(sql`WITH ${cashBasisLinesWith(c.tenantId, null, asOf, c.companyId)}
    SELECT COALESCE(SUM(debit - credit), 0)::numeric(19,2)::text AS n FROM cb_lines cb JOIN accounts a ON a.id = cb.account_id AND a.tenant_id = ${c.tenantId}
    WHERE a.name = ${name}`);
  const gl = await db.execute(sql`SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::numeric(19,2)::text AS n FROM journal_lines jl
    JOIN transactions t ON t.id = jl.transaction_id JOIN accounts a ON a.id = jl.account_id
    WHERE t.company_id = ${c.companyId} AND t.status = 'posted' AND jl.is_void_reversal = false AND a.name = ${name} AND t.txn_date <= ${asOf}::date`);
  return [(cb.rows[0] as { n: string }).n, (gl.rows[0] as { n: string }).n];
}

describe('cash basis keeps a sale\'s COGS on its date (U-335, cash-basis-cogs-on-sale-v1)', () => {
  it('is advertised, and the valuation note says so', () => {
    expect(DESKTOP_CAPABILITIES).toContain('cash-basis-cogs-on-sale-v1');
    expect(CASH_BASIS_NOTE).toContain('on the date of the sale');
    expect(CASH_BASIS_NOTE).toContain('on the date of the bill that bought it');
  });

  it('imported and native sales: COGS on the sale date, income on payment; accrual and S1 case 3 unchanged', async () => {
    const ids = await importPackage();
    // S1 case 4: COGS in FY24 with the sale (before: FY25 with the payment); the sales in FY25 with the payment.
    expect(await pl('cash', '2024-01-01', '2024-12-31')).toEqual({ 'CG COGS': '120.00', 'CG Case3 Sales': '70.00' });
    expect(await pl('cash', '2025-01-01', L)).toEqual({ 'CG Part Sales': '300.00' });
    // S1 case 3 (credit memo applied across a year-end, no inventory): as before, nothing in FY23 and 70.00 in FY24.
    expect(await pl('cash', '2023-01-01', '2023-12-31')).toEqual({});
    // The cash balance sheet balances; the stock (the asset account with Inventory before conversion, where the
    // imported history keeps it until the last date) is off on the sale date: 500.00 paid - 120.00.
    expect(await cashBalances('2024-12-31')).toEqual({ total: '0.00', inventory: '380.00' });

    // A native invoice after the last date: 2 @ 25.00, cost 2 @ 10.00, paid the next month.
    const inv = await post('/invoices', { contactId: ids.get('C4'), txnDate: '2025-02-03',
      lines: [{ itemId: ids.get('I-PART'), quantity: '2', unitPrice: '25.00', isTaxable: false }] });
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const invoiceId = (inv.json['invoice'] as Record<string, string>)['id'];
    expect(await pl('cash', '2025-02-01', '2025-02-28')).toEqual({ 'CG COGS': '20.00' });
    const { receivePayment } = await import('../services/payment.service.js');
    await receivePayment(c.tenantId, { customerId: ids.get('C4'), date: '2025-03-04', amount: '50.00', depositTo: ids.get('A-CHK'),
      applications: [{ invoiceId, amount: '50.00' }] } as never, c.userId, c.companyId);
    expect(await pl('cash', '2025-02-01', '2025-02-28')).toEqual({ 'CG COGS': '20.00' });
    expect(await pl('cash', '2025-03-01', '2025-03-31')).toEqual({ 'CG Part Sales': '50.00' });
    expect(await cashBalances('2025-03-31')).toEqual({ total: '0.00', inventory: '360.00' });

    // Accrual is untouched.
    expect(await pl('accrual', '2024-01-01', '2024-12-31')).toEqual({ 'CG COGS': '120.00', 'CG Case3 Sales': '120.00', 'CG Part Sales': '300.00' });
    expect(await pl('accrual', '2025-02-01', '2025-02-28')).toEqual({ 'CG COGS': '20.00', 'CG Part Sales': '50.00' });
  }, 120_000);
  // U-337 (owner 2026-12-10 "Yes, bill date"): a bill's inventory lines stay on the bill's date on cash basis, as
  // QuickBooks Desktop keeps them; its expense lines follow its payments. The practice-like case: parts bought on a
  // bill unpaid at the year-end and partly sold before it (COGS on the sale date, U-335) leave no negative stock.
  it('a bill\'s inventory on the bill date, its expense on payment; no negative inventory on the cash balance sheet', async () => {
    const parts = {
      lists: [...lists, acc('A-SUP', 'CG Supplies', 'expense')],
      txns: [
        txn('E0', 'journal_entry', 'GeneralJournal', '2023-12-01', { lines: [ln('A-CHK', '5000.00'), ln('A-EQ', '-5000.00')] }),
        txn('BILL7', 'bill', 'Bill', '2024-10-01', { contactRef: 'V1', number: 'B7', lines: [
          ln('A-INV', '500.00', { itemRef: 'I-PART', qty: '50', rate: '10' }), ln('A-SUP', '100.00'), ln('A-AP', '-600.00')] }),
        txn('INV7', 'invoice', 'Invoice', '2024-11-20', { contactRef: 'C4', number: '7', lines: [ln('A-AR', '300.00'),
          ln('A-SALES-D', '-300.00', { itemRef: 'I-PART', qty: '12', rate: '25' }),
          ln('A-COGS', '120.00', { itemRef: 'I-PART', lineRole: 'cogs' }), ln('A-INV', '-120.00', { itemRef: 'I-PART', lineRole: 'inventory_relief' })] }),
        txn('BP7', 'bill_payment', 'BillPaymentCheck', L, { contactRef: 'V1', lines: [ln('A-AP', '600.00'), ln('A-CHK', '-600.00')] }),
      ],
      links: [{ kind: 'ap', fromRef: 'BP7', toRef: 'BILL7', amount: '600.00', date: L }],
      controls: [{ kind: 'inventory_valuation', asOf: L, key: 'I-PART', keyName: 'CG Widget', quantity: '38', amount: '380.00' }],
    };
    await importPackage(parts);
    // FY24: the COGS with the sale, the supplies not yet (unpaid); FY25: the supplies with the payment, no inventory.
    expect(await pl('cash', '2024-01-01', '2024-12-31')).toEqual({ 'CG COGS': '120.00' });
    expect(await pl('cash', '2025-01-01', L)).toEqual({ 'CG Supplies': '100.00' });
    // The inventory is on the bill's date (500.00), less the sale's 120.00: 380.00 at the year-end, never below 0.
    // Before U-337 it came with the payment: -120.00 at 2024-12-31.
    expect(await cashBalances('2024-10-01')).toEqual({ total: '0.00', inventory: '500.00' });
    expect(await cashBalances('2024-12-31')).toEqual({ total: '0.00', inventory: '380.00' });
    expect(await cashBalances(L)).toEqual({ total: '0.00', inventory: '380.00' });
    // The bank is the register at every date.
    for (const d of ['2024-12-31', '2025-01-14', L]) {
      const [cb, gl] = await bankTies('CG Checking', d);
      expect(cb, d).toBe(gl);
    }
    // Accrual is untouched.
    expect(await pl('accrual', '2024-01-01', '2024-12-31')).toEqual({ 'CG COGS': '120.00', 'CG Part Sales': '300.00', 'CG Supplies': '100.00' });
  }, 120_000);

  // U-337, the vendor credit path (rule 3e): a credit returning parts holds its inventory lines on its own date (stock
  // off then, as a bill's comes on at the bill's); its expense lines follow the cash. A credit applied to a bill (in a
  // bill payment) settles both at the payment's date when either holds lines: the bill's share and the credit's are
  // spread as cash would spread them, so A/P clears and the expense nets (300.00 - 50.00 below). A credit applied to a
  // bill with neither holding lines is not recognised (no cash moved), as before.
  describe('vendor credits (U-337, rule 3e)', () => {
    const SUP = acc('A-SUP', 'CG Supplies', 'expense');
    const E0 = txn('E0', 'journal_entry', 'GeneralJournal', '2023-12-01', { lines: [ln('A-CHK', '5000.00'), ln('A-EQ', '-5000.00')] });
    const part = (amount: string, qty: string) => ln('A-INV', amount, { itemRef: 'I-PART', qty, rate: '10' });
    const bill = (id: string, date: string, lines: Row[], total: string) =>
      txn(id, 'bill', 'Bill', date, { contactRef: 'V1', number: id, lines: [...lines, ln('A-AP', `-${total}`)] });
    const credit = (id: string, date: string, lines: Row[], total: string) =>
      txn(id, 'vendor_credit', 'VendorCredit', date, { contactRef: 'V1', number: id, lines: [...lines, ln('A-AP', total)] });
    const paid = (id: string, date: string, amount: string) =>
      txn(id, 'bill_payment', 'BillPaymentCheck', date, { contactRef: 'V1', lines: [ln('A-AP', amount), ln('A-CHK', `-${amount}`)] });
    const ap = (fromRef: string, toRef: string, amount: string, date: string) => ({ kind: 'ap', fromRef, toRef, amount, date });
    const vca = (fromRef: string, toRef: string, inRef: string, amount: string, date: string) =>
      ({ kind: 'vendor_credit', fromRef, toRef, inRef, amount, date });
    const stock = (quantity: string, amount: string) => [{ kind: 'inventory_valuation', asOf: L, key: 'I-PART', keyName: 'CG Widget', quantity, amount }];
    const apBalance = async (asOf: string) => (await bankTies('Accounts Payable', asOf))[0];
    /** The cash balance sheet balances, A/P is clear and the bank is the register, once everything is settled at L. */
    const settled = async (inventory: string) => {
      expect(await cashBalances(L)).toEqual({ total: '0.00', inventory });
      expect(await apBalance(L)).toBe('0.00');
      const [cb, gl] = await bankTies('CG Checking', L);
      expect(cb).toBe(gl);
    };
    // Bill: 50 parts (500.00) and supplies (300.00); credit: 10 parts back (100.00) and supplies (50.00).
    const BILL = bill('BILL8', '2024-09-01', [part('500.00', '50'), ln('A-SUP', '300.00')], '800.00');
    const CREDIT = credit('VC8', '2024-10-01', [part('-100.00', '10'), ln('A-SUP', '-50.00')], '150.00');

    it('a credit with parts applied to a bill with parts: stock off on the credit date, expense with the payment', async () => {
      await importPackage({ lists: [...lists, SUP], txns: [E0, BILL, CREDIT, paid('BP8', L, '650.00')],
        links: [ap('BP8', 'BILL8', '650.00', L), vca('VC8', 'BILL8', 'BP8', '150.00', L)], controls: stock('40', '400.00') });
      // The bill's stock on its date, the returned stock off on the credit's; A/P holds what the stock is owed for.
      expect(await cashBalances('2024-09-01')).toEqual({ total: '0.00', inventory: '500.00' });
      expect(await cashBalances('2024-10-01')).toEqual({ total: '0.00', inventory: '400.00' });
      expect(await apBalance('2024-10-01')).toBe('-400.00');
      // No expense before the cash moves: neither the bill's 300.00 nor the credit's -50.00.
      expect(await pl('cash', '2024-01-01', '2024-12-31')).toEqual({});
      // The payment (650.00 cash, the credit's 150.00 applied in it) settles the bill: supplies 300.00 - 50.00.
      expect(await pl('cash', '2025-01-01', L)).toEqual({ 'CG Supplies': '250.00' });
      await settled('400.00');
      // Accrual is untouched.
      expect(await pl('accrual', '2024-01-01', '2024-12-31')).toEqual({ 'CG Supplies': '250.00' });
    }, 120_000);

    it('a plain credit applied to a bill with parts', async () => {
      await importPackage({ lists: [...lists, SUP],
        txns: [E0, BILL, credit('VC8', '2024-10-01', [ln('A-SUP', '-150.00')], '150.00'), paid('BP8', L, '650.00')],
        links: [ap('BP8', 'BILL8', '650.00', L), vca('VC8', 'BILL8', 'BP8', '150.00', L)], controls: stock('50', '500.00') });
      expect(await apBalance('2024-12-31')).toBe('-500.00');
      expect(await pl('cash', '2024-01-01', '2024-12-31')).toEqual({});
      expect(await pl('cash', '2025-01-01', L)).toEqual({ 'CG Supplies': '150.00' });
      await settled('500.00');
    }, 120_000);

    it('a credit with parts applied to a plain bill', async () => {
      await importPackage({ lists: [...lists, SUP],
        txns: [E0, bill('BILL0', '2024-08-01', [part('500.00', '50')], '500.00'), paid('BP0', '2024-08-01', '500.00'),
          bill('BILL8', '2024-09-01', [ln('A-SUP', '800.00')], '800.00'), CREDIT, paid('BP8', L, '650.00')],
        links: [ap('BP0', 'BILL0', '500.00', '2024-08-01'), ap('BP8', 'BILL8', '650.00', L), vca('VC8', 'BILL8', 'BP8', '150.00', L)],
        controls: stock('40', '400.00') });
      // The returned stock is off on the credit's date; A/P holds it (a debit) until the credit is used.
      expect(await cashBalances('2024-10-01')).toEqual({ total: '0.00', inventory: '400.00' });
      expect(await apBalance('2024-10-01')).toBe('100.00');
      expect(await pl('cash', '2024-01-01', '2024-12-31')).toEqual({});
      expect(await pl('cash', '2025-01-01', L)).toEqual({ 'CG Supplies': '750.00' });
      await settled('400.00');
    }, 120_000);

    it('the credit applied in one year, the rest paid in the next', async () => {
      await importPackage({ lists: [...lists, SUP], txns: [E0, BILL, CREDIT, paid('BP8A', '2024-12-15', '100.00'), paid('BP8B', L, '550.00')],
        links: [ap('BP8A', 'BILL8', '100.00', '2024-12-15'), vca('VC8', 'BILL8', 'BP8A', '150.00', '2024-12-15'), ap('BP8B', 'BILL8', '550.00', L)],
        controls: stock('40', '400.00') });
      // At the year-end 250.00 of the bill is settled: its supplies share 93.75, less the credit's 50.00; A/P holds the
      // stock part of what is still owed (550.00 x 500 / 800).
      expect(await pl('cash', '2024-01-01', '2024-12-31')).toEqual({ 'CG Supplies': '43.75' });
      expect(await apBalance('2024-12-31')).toBe('-343.75');
      expect(await cashBalances('2024-12-31')).toEqual({ total: '0.00', inventory: '400.00' });
      expect(await pl('cash', '2025-01-01', L)).toEqual({ 'CG Supplies': '206.25' });
      await settled('400.00');
    }, 120_000);

    it('a credit with parts partly refunded, the rest applied to the bill', async () => {
      const refund = txn('D9', 'deposit', 'Deposit', '2024-11-01', { lines: [ln('A-CHK', '60.00'), ln('A-AP', '-60.00', { contactRef: 'V1' })] });
      await importPackage({ lists: [...lists, SUP], txns: [E0, BILL, CREDIT, refund, paid('BP8', L, '710.00')],
        links: [{ kind: 'deposit', fromRef: 'VC8', toRef: 'D9', amount: '60.00', date: '2024-11-01' },
          ap('BP8', 'BILL8', '710.00', L), vca('VC8', 'BILL8', 'BP8', '90.00', L)],
        controls: stock('40', '400.00') });
      // The refund is 60 / 150 of the credit: its supplies -20.00 then; the stock part (40.00) clears A/P.
      expect(await pl('cash', '2024-01-01', '2024-12-31')).toEqual({ 'CG Supplies': '-20.00' });
      expect(await apBalance('2024-12-31')).toBe('-440.00');
      expect(await cashBalances('2024-12-31')).toEqual({ total: '0.00', inventory: '400.00' });
      expect(await pl('cash', '2025-01-01', L)).toEqual({ 'CG Supplies': '270.00' });
      await settled('400.00');
    }, 120_000);

    it('no parts on either: the credit applied is not recognised (no cash moved), as before', async () => {
      await importPackage({ lists: [...lists, SUP, acc('A-RENT', 'CG Rent', 'expense')],
        txns: [E0, bill('BILL8', '2024-09-01', [ln('A-SUP', '800.00')], '800.00'),
          credit('VC8', '2024-10-01', [ln('A-RENT', '-150.00')], '150.00'), paid('BP8', L, '650.00')],
        links: [ap('BP8', 'BILL8', '650.00', L), vca('VC8', 'BILL8', 'BP8', '150.00', L)], controls: stock('0', '0.00') });
      expect(await pl('cash', '2024-01-01', '2024-12-31')).toEqual({});
      expect(await pl('cash', '2025-01-01', L)).toEqual({ 'CG Supplies': '650.00' });
      expect(await cashBalances(L)).toEqual({ total: '0.00', inventory: '0.00' });
      expect(await apBalance(L)).toBe('0.00');
    }, 120_000);
  });

  // U-335 coverage (rule 3c, gone, covered credit memos applied to sales): a credit memo returning a part puts its cost
  // back on its own date, applied or not; a write-off, a void and a sale paid across a year-end move no COGS off the
  // sale's date. Native documents after the last date.
  it('a returned part, a write-off, a void, a partly paid sale across a year-end', async () => {
    const ids = await importPackage();
    const sell = async (date: string, qty: string) => {
      const r = await post('/invoices', { contactId: ids.get('C4'), txnDate: date,
        lines: [{ itemId: ids.get('I-PART'), quantity: qty, unitPrice: '25.00', isTaxable: false }] });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return (r.json['invoice'] as Record<string, string>)['id']!;
    };
    const { receivePayment, applyCreditMemo } = await import('../services/payment.service.js');
    const { voidInvoice } = await import('../services/invoice.service.js');
    const receive = (date: string, amount: string, applications: unknown[]) => receivePayment(c.tenantId, { customerId: ids.get('C4'), date, amount,
      depositTo: ids.get('A-CHK'), writeOffAccountId: ids.get('A-BAD'), applications } as never, c.userId, c.companyId);
    const before = await pl('cash', '2025-02-01', '2026-12-31');

    // A: 4 sold on 2025-02-03 (cost 40.00); 1 returned on a credit memo 2025-03-05 (returnOf, cost 10.00), applied to A.
    const a = await sell('2025-02-03', '4');
    const cm = await post('/credit-memos', { contactId: ids.get('C4'), txnDate: '2025-03-05',
      lines: [{ itemId: ids.get('I-PART'), quantity: '1', unitPrice: '25.00', isTaxable: false, returnOf: { transactionId: a } }] });
    expect(cm.status, JSON.stringify(cm.json)).toBe(201);
    const memoId = ((cm.json['creditMemo'] ?? cm.json['memo'] ?? cm.json['transaction']) as Record<string, string>)['id']!;
    await applyCreditMemo(c.tenantId, memoId, { date: '2025-03-05', applications: [{ invoiceId: a, amount: '25.00' }] } as never, c.userId, c.companyId);
    // B: 2 sold 2025-02-10 (cost 20.00), paid 49.50 with a 0.50 write-off on 2025-04-01.
    const b = await sell('2025-02-10', '2');
    await receive('2025-04-01', '49.50', [{ invoiceId: b, amount: '49.50', writeOffAmount: '0.50' }]);
    // C: 1 sold 2025-02-12, voided 2025-02-20: no COGS at all.
    const v = await sell('2025-02-12', '1');
    await voidInvoice(c.tenantId, v, 'test', c.userId, { companyId: c.companyId });
    // D: 2 sold 2025-12-20 (cost 20.00), paid 20.00 on 2025-12-28 and 30.00 on 2026-01-05.
    const d = await sell('2025-12-20', '2');
    await receive('2025-12-28', '20.00', [{ invoiceId: d, amount: '20.00' }]);
    await receive('2026-01-05', '30.00', [{ invoiceId: d, amount: '30.00' }]);

    expect(before).toEqual({});
    // February: A's 40.00 and B's 20.00 on their sale dates; C voided, none.
    expect(await pl('cash', '2025-02-01', '2025-02-28')).toEqual({ 'CG COGS': '60.00' });
    // March: the return's cost back on the memo's date; the applied memo moves no income (no cash).
    expect(await pl('cash', '2025-03-01', '2025-03-31')).toEqual({ 'CG COGS': '-10.00' });
    // April: B's payment, its income less the write-off; the write-off and the COGS stay off.
    expect(await pl('cash', '2025-04-01', '2025-04-30')).toEqual({ 'CG Part Sales': '49.50' });
    // D across the year-end: all its COGS in 2025 with the sale, its income as paid.
    expect(await pl('cash', '2025-12-01', '2025-12-31')).toEqual({ 'CG COGS': '20.00', 'CG Part Sales': '20.00' });
    expect(await pl('cash', '2026-01-01', '2026-12-31')).toEqual({ 'CG Part Sales': '30.00' });
    // Stock: 380.00 - 40.00 + 10.00 - 20.00 - 20.00 = 310.00 (C's 10.00 back with its void); balanced at every date.
    for (const asOf of ['2025-02-28', '2025-03-31', '2025-12-31', '2026-01-31']) expect((await cashBalances(asOf)).total, asOf).toBe('0.00');
    expect((await cashBalances('2026-01-31')).inventory).toBe('310.00');
  }, 120_000);
});
