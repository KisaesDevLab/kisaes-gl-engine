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
  await h.start([['/api/v1/imports', importsRouter], ['/api/v1/invoices', invoicesRouter]], { before: [importStageJson] });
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

async function importPackage(): Promise<Map<string, string>> {
  await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  const created = await post('/imports/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}` },
  }, null);
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const batchId = created.json['batch']['id'] as string;
  let seq = 0;
  for (const [type, rows] of [['lists', lists], ['txns', txns], ['links', links], ['controls', controls]] as const) {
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

describe('cash basis keeps a sale\'s COGS on its date (U-335, cash-basis-cogs-on-sale-v1)', () => {
  it('is advertised, and the valuation note says so', () => {
    expect(DESKTOP_CAPABILITIES).toContain('cash-basis-cogs-on-sale-v1');
    expect(CASH_BASIS_NOTE).toContain('on the date of the sale');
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
});
