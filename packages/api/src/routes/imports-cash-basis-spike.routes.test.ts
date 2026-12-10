// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Spike S1 (ClientLedger P35.1c; test only, not merged): the engine's cash-basis
// profit and loss of a history posted through the qbd_sdk batch path, per
// account and fiscal year to date, on the common cases the plan lists. The
// figures are measured and printed; the QuickBooks side is worked by hand in
// target/reviews/P35.1c-S1.md (ClientLedger repo).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import * as batchService from '../services/imports/import-batch.service.js';
import { cashBasisLinesWith, executeCashBasis } from '../services/report.service.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;

async function cleanHistorical(tenantId: string): Promise<void> {
  await db.execute(sql`DELETE FROM reconciliation_lines WHERE reconciliation_id IN (SELECT id FROM reconciliations WHERE tenant_id = ${tenantId})`);
  await db.execute(sql`DELETE FROM reconciliations WHERE tenant_id = ${tenantId}`);
  for (const t of ['sales_tax_payment_lines', 'transaction_tax_lines', 'sales_tax_group_members', 'sales_tax_items', 'sales_tax_agencies',
    'sales_tax_codes', 'bill_payment_applications', 'vendor_credit_applications', 'inventory_movements', 'import_external_ids',
    'spoiled_check_numbers']) {
    await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE tenant_id = ${tenantId}`);
  }
}

beforeEach(async () => {
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter]], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

type Row = Record<string, unknown>;
interface Pkg { lists: Row[]; txns: Row[]; links: Row[]; controls: Row[] }

const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});
const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});
const cust = (id: string) => ({ kind: 'contact', sourceType: 'Customer', sourceId: id, contactType: 'customer', displayName: `S1 ${id}`, taxAgency: false, active: true });

const L = '2025-01-15';

function lists(): Row[] {
  return [
    acc('A-AR', 'Accounts Receivable', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
    acc('A-STP', 'Sales Tax Payable', 'liability', { qbType: 'OtherCurrentLiability', systemRole: 'sales_tax_payable' }),
    acc('A-CHK', 'S1 Checking', 'asset', { qbType: 'Bank' }),
    acc('A-EQ', 'S1 Equity', 'equity'),
    acc('A-SALES-A', 'S1 Case1 Product Sales', 'revenue'),
    acc('A-SVC-A', 'S1 Case1 Service Sales', 'revenue'),
    acc('A-SALES-B', 'S1 Case2 Sales', 'revenue'),
    acc('A-DISC', 'S1 Case2 Discounts Given', 'expense'),
    acc('A-SALES-C', 'S1 Case3 Sales', 'revenue'),
    acc('A-SALES-D', 'S1 Case4 Part Sales', 'revenue'),
    acc('A-INV', 'S1 Inventory Asset', 'asset'),
    acc('A-COGS', 'S1 Case4 COGS', 'cogs'),
    acc('A-SUP', 'S1 Case5 Supplies', 'expense'),
    acc('A-SVC-F', 'S1 Case6 Charges', 'revenue'),
    acc('A-OI-G', 'S1 Case7 Other Income', 'revenue'),
    ...['C1', 'C2', 'C3', 'C4', 'C6', 'C7'].map(cust),
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'S1 Vendor', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'AG1', contactType: 'vendor', displayName: 'S1 DOR', taxAgency: true, active: true },
    { kind: 'tax_rate', sourceType: 'Item', sourceId: 'TR1', name: 'S1 Tax 10', ratePercent: '10', agencyRef: 'AG1', active: true },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-PART', name: 'S1 Widget', itemType: 'inventory_part', qbType: 'ItemInventory',
      incomeAccountRef: 'A-SALES-D', assetAccountRef: 'A-INV', cogsAccountRef: 'A-COGS', expenseAccountRef: 'A-COGS', purchaseCost: '10', active: true },
  ];
}

/** cmLinkDate: the date the credit memo of case 3 is applied (its own date, or the invoice's). */
function pkg(cmLinkDate: string): Pkg {
  const pay = (id: string, cust2: string, date: string, amt: string, extra: Row[] = []) =>
    txn(id, 'customer_payment', 'ReceivePayment', date, { contactRef: cust2, lines: [ln('A-CHK', amt), ln('A-AR', `-${amt}`), ...extra] });
  const txns: Row[] = [
    txn('E0', 'journal_entry', 'GeneralJournal', '2023-12-01', { lines: [ln('A-CHK', '5000.00'), ln('A-EQ', '-5000.00')] }),
    // Case 3: a credit memo dated before the invoice it is applied to (across a fiscal year-end).
    txn('CM3', 'credit_memo', 'CreditMemo', '2023-12-20', { contactRef: 'C3', number: 'CM3', lines: [ln('A-AR', '-50.00'), ln('A-SALES-C', '50.00')] }),
    txn('INV3', 'invoice', 'Invoice', '2024-01-10', { contactRef: 'C3', number: '3', lines: [ln('A-AR', '120.00'), ln('A-SALES-C', '-120.00')] }),
    pay('PAY3', 'C3', '2024-02-01', '70.00'),
    // Case 5: a bill with an expense line and a part, paid in two parts (the second in the next year).
    txn('BILL4', 'bill', 'Bill', '2024-02-01', { contactRef: 'V1', number: 'B4',
      lines: [ln('A-INV', '500.00', { itemRef: 'I-PART', qty: '50', rate: '10' }), ln('A-AP', '-500.00')] }),
    txn('BP4', 'bill_payment', 'BillPaymentCheck', '2024-02-15', { contactRef: 'V1', lines: [ln('A-AP', '500.00'), ln('A-CHK', '-500.00')] }),
    // Case 1: a partly paid multi-line taxed invoice.
    txn('INV1', 'invoice', 'Invoice', '2024-03-01', {
      contactRef: 'C1', number: '1', lines: [ln('A-AR', '110.00'), ln('A-SALES-A', '-60.00'), ln('A-SVC-A', '-40.00'), ln('A-STP', '-10.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '10.00', base: '100.00' }],
    }),
    pay('PAY1', 'C1', '2024-03-15', '33.33'),
    // Case 2: an early-payment discount.
    txn('INV2', 'invoice', 'Invoice', '2024-04-01', { contactRef: 'C2', number: '2', lines: [ln('A-AR', '200.00'), ln('A-SALES-B', '-200.00')] }),
    txn('PAY2', 'customer_payment', 'ReceivePayment', '2024-04-10', { contactRef: 'C2',
      lines: [ln('A-CHK', '196.00'), ln('A-DISC', '4.00'), ln('A-AR', '-200.00')] }),
    txn('BILL5', 'bill', 'Bill', '2024-06-01', { contactRef: 'V1', number: 'B5',
      lines: [ln('A-SUP', '80.00'), ln('A-INV', '20.00', { itemRef: 'I-PART', qty: '2', rate: '10' }), ln('A-AP', '-100.00')] }),
    txn('BP5A', 'bill_payment', 'BillPaymentCheck', '2024-06-10', { contactRef: 'V1', lines: [ln('A-AP', '40.00'), ln('A-CHK', '-40.00')] }),
    // Case 6: a statement charge (as an invoice with no number), paid.
    txn('CHG6', 'invoice', 'Charge', '2024-08-01', { contactRef: 'C6', lines: [ln('A-AR', '75.00'), ln('A-SVC-F', '-75.00')] }),
    pay('PAY6', 'C6', '2024-08-20', '75.00'),
    // Case 4: an inventory sale paid in the next year.
    txn('INV4', 'invoice', 'Invoice', '2024-11-20', { contactRef: 'C4', number: '4', lines: [ln('A-AR', '300.00'),
      ln('A-SALES-D', '-300.00', { itemRef: 'I-PART', qty: '12', rate: '25' }),
      ln('A-COGS', '120.00', { itemRef: 'I-PART', lineRole: 'cogs' }), ln('A-INV', '-120.00', { itemRef: 'I-PART', lineRole: 'inventory_relief' })] }),
    // Case 7: a journal entry with an A/R line, paid in the next year.
    txn('JE7', 'journal_entry', 'GeneralJournal', '2024-12-15', { number: 'J7', lines: [ln('A-AR', '90.00', { contactRef: 'C7' }), ln('A-OI-G', '-90.00')] }),
    txn('BP5B', 'bill_payment', 'BillPaymentCheck', '2025-01-05', { contactRef: 'V1', lines: [ln('A-AP', '60.00'), ln('A-CHK', '-60.00')] }),
    pay('PAY7', 'C7', '2025-01-10', '90.00'),
    pay('PAY4', 'C4', L, '300.00'),
  ];
  const links: Row[] = [
    { kind: 'ar', fromRef: 'CM3', toRef: 'INV3', amount: '50.00', date: cmLinkDate },
    { kind: 'ar', fromRef: 'PAY3', toRef: 'INV3', amount: '70.00', date: '2024-02-01' },
    { kind: 'ap', fromRef: 'BP4', toRef: 'BILL4', amount: '500.00', date: '2024-02-15' },
    { kind: 'ar', fromRef: 'PAY1', toRef: 'INV1', amount: '33.33', date: '2024-03-15' },
    { kind: 'ar', fromRef: 'PAY2', toRef: 'INV2', amount: '196.00', discount: '4.00', discountAccountRef: 'A-DISC', date: '2024-04-10' },
    { kind: 'ap', fromRef: 'BP5A', toRef: 'BILL5', amount: '40.00', date: '2024-06-10' },
    { kind: 'ar', fromRef: 'PAY6', toRef: 'CHG6', amount: '75.00', date: '2024-08-20' },
    { kind: 'ap', fromRef: 'BP5B', toRef: 'BILL5', amount: '60.00', date: '2025-01-05' },
    { kind: 'ar', fromRef: 'PAY7', toRef: 'JE7', amount: '90.00', date: '2025-01-10' },
    { kind: 'ar', fromRef: 'PAY4', toRef: 'INV4', amount: '300.00', date: L },
  ];
  const controls: Row[] = [{ kind: 'inventory_valuation', asOf: L, key: 'I-PART', keyName: 'S1 Widget', quantity: '40', amount: '400.00' }];
  return { lists: lists(), txns, links, controls };
}

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});

async function importPackage(p: Pkg): Promise<void> {
  await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  const created = await post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}` },
  }, null);
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const batchId = created.json['batch']['id'] as string;
  let seq = 0;
  for (const type of ['lists', 'txns', 'links', 'controls'] as const) {
    const part = { type, rows: p[type] };
    const sha256 = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
    const r = await post(`/batches/${batchId}/stage`, { seq: seq++, sha256, part });
    expect(r.status, JSON.stringify(r.json).slice(0, 2000)).toBe(200);
  }
  const r = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  await batchService.__batchJobs.last;
  const [b] = (await db.execute(sql`SELECT status, error FROM import_batches WHERE id = ${batchId}`)).rows as Array<{ status: string; error: unknown }>;
  expect(b?.status, JSON.stringify(b)).toBe('committed');
}

/** The cash-basis P&L per income, cost and expense account (by name), from..to, as the tie-out's cash_pl reads it. */
async function cashPl(from: string, to: string): Promise<Record<string, string>> {
  const r = await executeCashBasis(sql`
    WITH ${cashBasisLinesWith(c.tenantId, from, to, c.companyId)}
    SELECT a.name,
      COALESCE(SUM(CASE WHEN a.account_type IN ('revenue', 'other_revenue') THEN cb.credit - cb.debit ELSE cb.debit - cb.credit END), 0)::numeric(19,2)::text AS amt
    FROM cb_lines cb JOIN accounts a ON a.id = cb.account_id AND a.tenant_id = ${c.tenantId}
    WHERE a.account_type NOT IN ('asset', 'liability', 'equity')
    GROUP BY a.name ORDER BY a.name`);
  return Object.fromEntries((r.rows as Array<{ name: string; amt: string }>).filter((x) => x.amt !== '0.00').map((x) => [x.name, x.amt]));
}

async function measure(label: string) {
  const out = {
    fy2023: await cashPl('2023-01-01', '2023-12-31'),
    fy2024: await cashPl('2024-01-01', '2024-12-31'),
    fy2025ToL: await cashPl('2025-01-01', L),
  };
  const dir = process.env['S1_OUT'];
  if (dir) fs.writeFileSync(`${dir}/s1-${label.replace(/\W+/g, '-')}.json`, JSON.stringify(out, null, 2));
  return out;
}

describe('S1 spike: the engine cash basis on the common QuickBooks cases', () => {
  it('credit memo applied on its own date (before the invoice)', async () => {
    await importPackage(pkg('2023-12-20'));
    const m = await measure('credit memo applied on its own date');
    expect(m.fy2024).toBeDefined();
  });

  it('credit memo applied on the invoice date', async () => {
    await importPackage(pkg('2024-01-10'));
    const m = await measure('credit memo applied on the invoice date');
    expect(m.fy2024).toBeDefined();
  });
});
