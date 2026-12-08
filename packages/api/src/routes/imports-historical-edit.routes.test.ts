// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// imports-historical-edit-v1 (ClientLedger P35.1 QA F11): a transaction a
// history import posted keeps its posting. Each document route takes a
// header-only edit (the document sent back as GET reads it, memo or
// reference changed): every journal line, tax row, total and application
// stays as imported. Any other edit is 409 IMPORT_HISTORICAL_LOCKED; void
// stays allowed. The read-back reports the imported sales tax.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Decimal } from 'decimal.js';
import { db } from '../db/index.js';
import bcrypt from 'bcrypt';
import { auditLog, companies, tags, transactionTags, transactions } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import { transactionsRouter } from './transactions.routes.js';
import { paymentsRouter } from './payments.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { billsRouter } from './bills.routes.js';
import { vendorCreditsRouter } from './vendor-credits.routes.js';
import { creditMemosRouter } from './credit-memos.routes.js';
import { salesReceiptsRouter } from './sales-receipts.routes.js';
import { billPaymentsRouter } from './bill-payments.routes.js';
import * as batchService from '../services/imports/import-batch.service.js';
import * as ledger from '../services/ledger.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports, batchRow } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;
let ids: Map<string, string>;
const id = (sourceId: string) => ids.get(sourceId)!;

async function cleanHistorical(tenantId: string): Promise<void> {
  await db.execute(sql`DELETE FROM reconciliation_lines WHERE reconciliation_id IN (SELECT id FROM reconciliations WHERE tenant_id = ${tenantId})`);
  await db.execute(sql`DELETE FROM reconciliations WHERE tenant_id = ${tenantId}`);
  for (const t of ['sales_tax_payment_lines', 'transaction_tax_lines', 'sales_tax_group_members', 'sales_tax_items', 'sales_tax_agencies',
    'sales_tax_codes', 'bill_payment_applications', 'vendor_credit_applications', 'inventory_movements', 'import_external_ids']) {
    await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE tenant_id = ${tenantId}`);
  }
}

type Row = Record<string, unknown>;
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});
const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});

/** QuickBooks #1050 (100.00 of sales plus 8.00 tax, 15.00 paid) and one of every other document a history import posts. */
function pkg() {
  const lists: Row[] = [
    acc('A-AR', 'Accounts Receivable', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
    acc('A-STP', 'Sales Tax Payable', 'liability', { qbType: 'OtherCurrentLiability', systemRole: 'sales_tax_payable' }),
    acc('A-UF', 'Undeposited Funds', 'asset', { qbType: 'OtherCurrentAsset', systemRole: 'payments_clearing' }),
    acc('A-CHK', 'Edit Checking', 'asset', { qbType: 'Bank', number: '1010' }),
    acc('A-SALES', 'Edit Sales', 'revenue'),
    acc('A-OTHER', 'Edit Other Income', 'revenue'),
    acc('A-EXP', 'Edit Expense', 'expense'),
    acc('A-EQ', 'Edit Equity', 'equity'),
    { kind: 'terms', sourceType: 'Terms', sourceId: 'TM-N30', name: 'Net 30', dateDriven: false, dueDays: 30, active: true },
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C1', contactType: 'customer', displayName: 'Edit Cedar Gym', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'Edit Vendor', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'AG1', contactType: 'vendor', displayName: 'Edit State DOR', taxAgency: true, active: true },
    { kind: 'tax_rate', sourceType: 'Item', sourceId: 'TR1', name: 'Edit State 8', ratePercent: '8', agencyRef: 'AG1', active: true },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-SVC', name: 'Edit Service', itemType: 'service', qbType: 'ItemService',
      incomeAccountRef: 'A-SALES', salesPrice: '25', active: true },
  ];
  const txns: Row[] = [
    // #1050: an income line with no item, the A/R head and the 8.00 sales tax; no document sales tax in the source.
    txn('INV1050', 'invoice', 'Invoice', '2024-11-15', {
      contactRef: 'C1', number: '1050', header: { termsRef: 'TM-N30', dueDate: '2024-12-15' },
      lines: [ln('A-AR', '108.00'), ln('A-SALES', '-100.00', { description: 'Sales' }), ln('A-STP', '-8.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '8.00', base: '100.00' }],
    }),
    // An item line, with the document's sales tax named.
    txn('INV1051', 'invoice', 'Invoice', '2024-11-16', {
      contactRef: 'C1', number: '1051', header: { salesTaxRef: 'TR1' },
      lines: [ln('A-AR', '54.00'), ln('A-SALES', '-50.00', { itemRef: 'I-SVC', qty: '2', rate: '25', taxable: true }), ln('A-STP', '-4.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '4.00', base: '50.00' }],
    }),
    txn('SR1', 'cash_sale', 'SalesReceipt', '2024-11-17', {
      contactRef: 'C1', number: 'S-1', lines: [ln('A-CHK', '54.00'), ln('A-SALES', '-50.00'), ln('A-STP', '-4.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '4.00', base: '50.00' }],
    }),
    txn('CM1', 'credit_memo', 'CreditMemo', '2024-11-18', {
      contactRef: 'C1', number: 'CM-1', lines: [ln('A-AR', '-27.00'), ln('A-SALES', '25.00'), ln('A-STP', '2.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '-2.00', base: '-25.00' }],
    }),
    txn('PAY1', 'customer_payment', 'ReceivePayment', '2024-11-20', { contactRef: 'C1', lines: [ln('A-UF', '15.00'), ln('A-AR', '-15.00')] }),
    // #1052, paid in full by PAY2.
    txn('INV1052', 'invoice', 'Invoice', '2024-11-19', {
      contactRef: 'C1', number: '1052', lines: [ln('A-AR', '20.00'), ln('A-OTHER', '-20.00', { description: 'Fee' })],
    }),
    txn('PAY2', 'customer_payment', 'ReceivePayment', '2024-11-22', { contactRef: 'C1', lines: [ln('A-UF', '20.00'), ln('A-AR', '-20.00')] }),
    txn('DEP1', 'deposit', 'Deposit', '2024-11-21', { lines: [ln('A-CHK', '15.00'), ln('A-UF', '-15.00')] }),
    txn('BILL1', 'bill', 'Bill', '2024-11-10', {
      contactRef: 'V1', number: 'V-77', header: { vendorInvoiceNumber: 'V-77', dueDate: '2024-12-10', termsRef: 'TM-N30' },
      lines: [ln('A-EXP', '300.00', { description: 'Paper' }), ln('A-AP', '-300.00')],
    }),
    txn('VC1', 'vendor_credit', 'VendorCredit', '2024-11-12', { contactRef: 'V1', lines: [ln('A-AP', '40.00'), ln('A-EXP', '-40.00')] }),
    txn('BP1', 'bill_payment', 'BillPaymentCheck', '2024-11-25', { contactRef: 'V1', number: '5001', lines: [ln('A-AP', '100.00'), ln('A-CHK', '-100.00')] }),
    txn('JE1', 'journal_entry', 'GeneralJournal', '2024-11-30', {
      number: 'J-1', memo: 'Year end', lines: [ln('A-EXP', '30.00', { description: 'Depreciation' }), ln('A-EQ', '-30.00')],
    }),
  ];
  const links: Row[] = [
    { kind: 'ar', fromRef: 'PAY1', toRef: 'INV1050', amount: '15.00', date: '2024-11-20' },
    { kind: 'ar', fromRef: 'PAY2', toRef: 'INV1052', amount: '20.00', date: '2024-11-22' },
    { kind: 'deposit', fromRef: 'PAY1', toRef: 'DEP1', amount: '15.00', date: '2024-11-21' },
    { kind: 'ap', fromRef: 'BP1', toRef: 'BILL1', amount: '100.00', date: '2024-11-25' },
  ];
  return { lists, txns, links, controls: [] as Row[] };
}

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});

async function importPackage() {
  const p = pkg();
  const created = await post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}` },
  }, null);
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const batchId = created.json['batch']['id'] as string;
  let seq = 0;
  for (const type of ['lists', 'txns', 'links', 'controls'] as const) {
    if (p[type].length === 0) continue;
    const part = { type, rows: p[type] };
    const sha256 = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
    const r = await post(`/batches/${batchId}/stage`, { seq: seq++, sha256, part });
    expect(r.status, JSON.stringify(r.json).slice(0, 2000)).toBe(200);
  }
  const r = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  await batchService.__batchJobs.last;
  const row = await batchRow(batchId);
  expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
  const ext = await db.execute(sql`SELECT source_id, entity_id::text AS id FROM import_external_ids
    WHERE tenant_id = ${c.tenantId} AND company_id = ${c.companyId}`);
  ids = new Map((ext.rows as Array<{ source_id: string; id: string }>).map((x) => [x.source_id, x.id]));
  const tr = await db.execute(sql`SELECT id::text AS id FROM sales_tax_items WHERE tenant_id = ${c.tenantId} AND name = 'Edit State 8'`);
  ids.set('TR1', (tr.rows[0] as { id: string }).id);
}

const call = (method: string, path: string, body?: unknown) =>
  h.request(method, `/api/v1${path}`, c.token, body, method === 'GET' ? {} : { 'Idempotency-Key': key() });

/** Everything a transaction posted: header figures, every journal line (ids included), its tax rows and applications. */
async function posted(txnId: string) {
  const [t] = await db.select({
    total: transactions.total, subtotal: transactions.subtotal, taxAmount: transactions.taxAmount, balanceDue: transactions.balanceDue,
    amountPaid: transactions.amountPaid, txnDate: transactions.txnDate, contactId: transactions.contactId, status: transactions.status,
    salesTaxId: transactions.salesTaxId, paymentTerms: transactions.paymentTerms, dueDate: transactions.dueDate,
  }).from(transactions).where(eq(transactions.id, txnId));
  const lines = await db.execute(sql`SELECT id::text, account_id::text, debit::text, credit::text, item_id::text, quantity::text,
      unit_price::text, description, tag_id::text, tax_code_id::text, line_role, contact_id::text, source_transaction_id::text, line_order
    FROM journal_lines WHERE tenant_id = ${c.tenantId} AND transaction_id = ${txnId} ORDER BY line_order, id`);
  const tax = await db.execute(sql`SELECT kind, sales_tax_id::text, tax_item_id::text, agency_id::text, rate::text, base::text, tax::text
    FROM transaction_tax_lines WHERE tenant_id = ${c.tenantId} AND transaction_id = ${txnId} ORDER BY id`);
  const apps = await db.execute(sql`SELECT invoice_id::text, amount::text FROM payment_applications
    WHERE tenant_id = ${c.tenantId} AND (payment_id = ${txnId} OR invoice_id = ${txnId}) ORDER BY id`);
  return { header: t, lines: lines.rows, tax: tax.rows, apps: apps.rows };
}

/** Every account's stored balance. */
async function balances() {
  const r = await db.execute(sql`SELECT id::text, balance::text FROM accounts WHERE tenant_id = ${c.tenantId} ORDER BY id`);
  return r.rows;
}

/** A refusal: 409 IMPORT_HISTORICAL_LOCKED naming the changed field. */
function expectLocked(r: { status: number; json: Body }, changed: string) {
  expect(r.status, JSON.stringify(r.json)).toBe(409);
  expect(r.json['error']).toMatchObject({
    code: 'IMPORT_HISTORICAL_LOCKED',
    message: 'This entry came from your QuickBooks history. You can change its memo and reference; to change amounts, void it and enter a new one.',
  });
  expect(r.json['error']['details']['changed']).toContain(changed);
}

/** The PUT /invoices/:id body the desktop app makes from GET /invoices/:id (its form lines: not A/R, Sales Tax Payable or derived). */
function invoiceBody(inv: Body, memo: string): Body {
  const lines = (inv['lines'] as Body[])
    .filter((l) => !l['lineRole'] && l['accountSystemTag'] !== 'accounts_receivable' && l['accountSystemTag'] !== 'sales_tax_payable')
    .sort((a, b) => a['lineOrder'] - b['lineOrder'])
    .map((l) => {
      const amount = new Decimal(l['credit']).minus(l['debit']);
      return {
        ...(l['itemId'] ? { itemId: l['itemId'] } : { accountId: l['accountId'] }),
        ...(l['description'] ? { description: l['description'] } : {}),
        ...(l['quantity'] ? { quantity: l['quantity'] } : {}),
        unitPrice: l['unitPrice'] ?? amount.toFixed(2),
        isTaxable: l['isTaxable'] === true,
        ...(l['tagId'] ? { tagId: l['tagId'] } : {}),
      };
    });
  return {
    txnDate: inv['txnDate'], contactId: inv['contactId'], lines, memo, txnNumber: inv['txnNumber'],
    ...(inv['paymentTerms'] ? { paymentTerms: inv['paymentTerms'] } : {}),
    ...(inv['salesTax'] ? { salesTaxId: inv['salesTax']['id'] } : {}),
    tagIds: inv['tagIds'], expectedUpdatedAt: inv['updatedAt'],
  };
}

/** A credit memo's or sales receipt's PUT body from its GET record. */
function salesDocBody(rec: Body, memo: string): Body {
  return {
    txnDate: rec['date'], ...(rec['customerId'] ? { contactId: rec['customerId'] } : {}), memo, txnNumber: rec['number'],
    ...(rec['depositToAccountId'] ? { depositToAccountId: rec['depositToAccountId'] } : {}),
    ...(rec['salesTax'] ? { salesTaxId: rec['salesTax']['id'] } : {}),
    lines: (rec['lines'] as Body[]).map((l) => ({
      ...(l['itemId'] ? { itemId: l['itemId'] } : { accountId: l['accountId'] }),
      ...(l['description'] ? { description: l['description'] } : {}),
      ...(l['quantity'] ? { quantity: l['quantity'] } : {}),
      unitPrice: l['unitPrice'] ?? l['amount'], isTaxable: l['isTaxable'],
    })),
    expectedUpdatedAt: rec['updatedAt'],
  };
}

beforeEach(async () => {
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter], ['/api/v1/transactions', transactionsRouter], ['/api/v1/payments', paymentsRouter],
    ['/api/v1/invoices', invoicesRouter], ['/api/v1/bills', billsRouter], ['/api/v1/vendor-credits', vendorCreditsRouter],
    ['/api/v1/credit-memos', creditMemosRouter], ['/api/v1/sales-receipts', salesReceiptsRouter], ['/api/v1/bill-payments', billPaymentsRouter]], { before: [importStageJson] });
  c = await h.company();
  await importPackage();
});
afterEach(async () => { await h.stop(); });

describe('imported history keeps its posting on header edits (imports-historical-edit-v1)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-historical-edit-v1');
  });

  it('#1050: the read-back reports the imported tax; a memo edit keeps the tax and the balance; a changed edit is 409', async () => {
    const inv = (await call('GET', `/invoices/${id('INV1050')}`)).json['invoice'] as Body;
    expect([inv['subtotal'], inv['taxAmount'], inv['total'], inv['balanceDue'], inv['amountPaid']])
      .toEqual(['100.0000', '8.0000', '108.0000', '93.0000', '15.0000']);
    expect(inv['salesTaxRows']).toEqual([expect.objectContaining({
      taxItemId: id('TR1'), taxItemName: 'Edit State 8', agencyName: 'Edit State DOR', rate: '0.080000', base: '100.0000', tax: '8.0000',
    })]);
    // No sales tax in the source header: the one its row names.
    expect(inv['salesTax']).toMatchObject({ id: id('TR1'), rate: '0.080000', members: [{ id: id('TR1'), tax: '8.00' }] });

    const before = await posted(id('INV1050'));
    const bal = await balances();
    const body = invoiceBody(inv, 'QA memo 1050');
    // Exactly what the desktop sends for an item-less imported line: unitPrice = the read-back amount, no quantity.
    expect(body['lines']).toEqual([{ accountId: id('A-SALES'), description: 'Sales', unitPrice: '100.00', isTaxable: false }]);
    expect(inv['source']).toBe('import_historical');

    // Changes to amounts, lines, date, client, tax or terms: refused, nothing changes.
    expectLocked(await call('PUT', `/invoices/${id('INV1050')}`, { ...body, lines: [{ ...body['lines'][0], unitPrice: '110.00' }] }), 'lines.0.unitPrice');
    expectLocked(await call('PUT', `/invoices/${id('INV1050')}`, { ...body, lines: [{ ...body['lines'][0], accountId: id('A-OTHER') }] }), 'lines.0.accountId');
    expectLocked(await call('PUT', `/invoices/${id('INV1050')}`, { ...body, lines: [...body['lines'], { accountId: id('A-SALES'), unitPrice: '1.00' }] }), 'lines');
    expectLocked(await call('PUT', `/invoices/${id('INV1050')}`, { ...body, lines: [{ ...body['lines'][0], description: 'Other' }] }), 'lines.0.description');
    expectLocked(await call('PUT', `/invoices/${id('INV1050')}`, { ...body, txnDate: '2024-11-16' }), 'txnDate');
    expectLocked(await call('PUT', `/invoices/${id('INV1050')}`, { ...body, salesTaxId: null }), 'salesTaxId');
    expectLocked(await call('PUT', `/invoices/${id('INV1050')}`, { ...body, paymentTerms: 'net_15' }), 'paymentTerms');
    expect(await posted(id('INV1050'))).toEqual(before);

    // The memo edit, also with the quantity sent as 1 and the price as 4 places.
    let r = await call('PUT', `/invoices/${id('INV1050')}`, body);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['invoice']).toMatchObject({ memo: 'QA memo 1050', total: '108.0000', taxAmount: '8.0000', balanceDue: '93.0000' });
    r = await call('PUT', `/invoices/${id('INV1050')}`, {
      ...body, memo: 'QA memo 1050 again', txnNumber: '1050-A', expectedUpdatedAt: r.json['invoice']['updatedAt'],
      lines: [{ ...body['lines'][0], quantity: '1', unitPrice: '100.0000' }],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['invoice']).toMatchObject({ memo: 'QA memo 1050 again', txnNumber: '1050-A' });

    // Every line (same ids), tax row, figure and application as imported; no account balance moved.
    expect(await posted(id('INV1050'))).toEqual(before);
    expect(await balances()).toEqual(bal);
    const again = (await call('GET', `/invoices/${id('INV1050')}`)).json['invoice'] as Body;
    expect([again['taxAmount'], again['balanceDue'], again['salesTaxRows'][0]['tax']]).toEqual(['8.0000', '93.0000', '8.0000']);
  }, 120_000);

  it('an item invoice, a sales receipt and a credit memo round-trip their read-back; an amount change is 409', async () => {
    const inv = (await call('GET', `/invoices/${id('INV1051')}`)).json['invoice'] as Body;
    expect(inv['salesTax']).toMatchObject({ id: id('TR1'), members: [{ tax: '4.00' }] });
    const invBody = invoiceBody(inv, 'item memo');
    expect(invBody['lines']).toEqual([{ itemId: id('I-SVC'), quantity: '2.0000', unitPrice: '25.0000', isTaxable: true }]);
    const invBefore = await posted(id('INV1051'));
    expectLocked(await call('PUT', `/invoices/${id('INV1051')}`, { ...invBody, lines: [{ ...invBody['lines'][0], quantity: '3' }] }), 'lines.0.quantity');
    let r = await call('PUT', `/invoices/${id('INV1051')}`, invBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(await posted(id('INV1051'))).toEqual(invBefore);

    const sr = (await call('GET', `/sales-receipts/${id('SR1')}`)).json['salesReceipt'] as Body;
    expect(sr['source']).toBe('import_historical');
    expect([sr['totals'], sr['salesTaxRows'][0]['tax']]).toEqual([{ subtotal: '50.00', taxTotal: '4.00', total: '54.00' }, '4.0000']);
    const srBefore = await posted(id('SR1'));
    const srBody = { ...salesDocBody(sr, 'receipt memo'), refNo: 'R-9' };
    expectLocked(await call('PUT', `/sales-receipts/${id('SR1')}`, { ...srBody, depositToAccountId: id('A-UF') }), 'depositToAccountId');
    r = await call('PUT', `/sales-receipts/${id('SR1')}`, srBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['salesReceipt']).toMatchObject({ memo: 'receipt memo', refNo: 'R-9', totals: { taxTotal: '4.00', total: '54.00' } });
    expect(await posted(id('SR1'))).toEqual(srBefore);

    const cm = (await call('GET', `/credit-memos/${id('CM1')}`)).json['creditMemo'] as Body;
    expect(cm['source']).toBe('import_historical');
    // Item-less imported lines go back as unitPrice = amount with no quantity.
    expect(salesDocBody(cm, 'x')['lines']).toEqual([{ accountId: id('A-SALES'), unitPrice: '25.00', isTaxable: false }]);
    expect([cm['totals'], cm['salesTaxRows'][0]['tax']]).toEqual([{ subtotal: '25.00', taxTotal: '2.00', total: '27.00' }, '-2.0000']);
    const cmBefore = await posted(id('CM1'));
    const cmBody = salesDocBody(cm, 'memo memo');
    expectLocked(await call('PUT', `/credit-memos/${id('CM1')}`, { ...cmBody, lines: [{ ...cmBody['lines'][0], unitPrice: '20.00' }] }), 'lines.0.unitPrice');
    r = await call('PUT', `/credit-memos/${id('CM1')}`, cmBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['creditMemo']).toMatchObject({ memo: 'memo memo', totals: { total: '27.00' } });
    expect(await posted(id('CM1'))).toEqual(cmBefore);
  }, 120_000);

  it('every record reports its source, so a client can lock imported ones up front', async () => {
    const got = async (path: string, k: string) => ((await call('GET', path)).json[k] as Body)['source'];
    expect([
      await got(`/invoices/${id('INV1050')}`, 'invoice'),
      await got(`/credit-memos/${id('CM1')}`, 'creditMemo'),
      await got(`/sales-receipts/${id('SR1')}`, 'salesReceipt'),
      await got(`/bills/${id('BILL1')}`, 'bill'),
      await got(`/vendor-credits/${id('VC1')}`, 'credit'),
      await got(`/payments/${id('PAY1')}`, 'payment'),
      await got(`/bill-payments/${id('BP1')}`, 'payment'),
      await got(`/transactions/${id('DEP1')}`, 'transaction'),
      await got(`/transactions/${id('JE1')}`, 'transaction'),
      await got(`/transactions/${id('BP1')}`, 'transaction'),
    ]).toEqual(Array(10).fill('import_historical'));
    // One entered here: null.
    const je = await ledger.postTransaction(c.tenantId, {
      txnType: 'journal_entry', txnDate: '2025-01-05', lines: [{ accountId: id('A-EXP'), debit: '1.00', credit: '0' }, { accountId: id('A-EQ'), debit: '0', credit: '1.00' }],
    } as never, c.userId, c.companyId);
    expect(await got(`/transactions/${je.id}`, 'transaction')).toBeNull();
  }, 120_000);

  it('a bill (paid in part), a vendor credit, a journal entry, a deposit and a payment: header edits only', async () => {
    const bal = await balances();
    // Bill: every line but A/P, sent back with a new memo and vendor reference.
    const bill = (await call('GET', `/bills/${id('BILL1')}`)).json['bill'] as Body;
    const billLines = (bill['lines'] as Body[]).filter((l) => l['accountId'] !== bill['lines'].find((x: Body) => new Decimal(x['credit']).gt(0))['accountId'])
      .map((l) => ({ accountId: l['accountId'], amount: new Decimal(l['debit']).minus(l['credit']).toFixed(2), ...(l['description'] ? { description: l['description'] } : {}) }));
    expect(billLines).toEqual([{ accountId: id('A-EXP'), amount: '300.00', description: 'Paper' }]);
    const billBody = { contactId: bill['contactId'], txnDate: bill['txnDate'], paymentTerms: bill['paymentTerms'], memo: 'bill memo', vendorInvoiceNumber: 'V-78', lines: billLines };
    const billBefore = await posted(id('BILL1'));
    expectLocked(await call('PUT', `/bills/${id('BILL1')}`, { ...billBody, lines: [{ ...billLines[0], amount: '310.00' }] }), 'lines.0.amount');
    expectLocked(await call('PUT', `/bills/${id('BILL1')}`, { ...billBody, txnDate: '2024-11-11' }), 'txnDate');
    let r = await call('PUT', `/bills/${id('BILL1')}`, billBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['bill']).toMatchObject({ memo: 'bill memo', vendorInvoiceNumber: 'V-78', balanceDue: '200.0000' });
    expect(await posted(id('BILL1'))).toEqual(billBefore);

    // Vendor credit.
    const vcBody = { contactId: id('V1'), txnDate: '2024-11-12', memo: 'credit memo', lines: [{ accountId: id('A-EXP'), amount: '40.00' }] };
    const vcBefore = await posted(id('VC1'));
    expectLocked(await call('PUT', `/vendor-credits/${id('VC1')}`, { ...vcBody, lines: [{ accountId: id('A-EQ'), amount: '40.00' }] }), 'lines.0.accountId');
    r = await call('PUT', `/vendor-credits/${id('VC1')}`, vcBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['credit']).toMatchObject({ memo: 'credit memo' });
    expect(await posted(id('VC1'))).toEqual(vcBefore);

    // Journal entry: every line as debit and credit.
    const jeBody = {
      txnType: 'journal_entry', txnDate: '2024-11-30', txnNumber: 'J-1A', memo: 'Year end, checked',
      lines: [{ accountId: id('A-EXP'), debit: '30.00', credit: '0', description: 'Depreciation' }, { accountId: id('A-EQ'), debit: '0', credit: '30.00' }],
    };
    const jeBefore = await posted(id('JE1'));
    expectLocked(await call('PUT', `/transactions/${id('JE1')}`, { ...jeBody, lines: [{ ...jeBody.lines[0], debit: '31.00' }, { ...jeBody.lines[1], credit: '31.00' }] }), 'lines.0.amount');
    expectLocked(await call('PUT', `/transactions/${id('JE1')}`, { ...jeBody, reverseOn: '2024-12-01' }), 'reverseOn');
    r = await call('PUT', `/transactions/${id('JE1')}`, jeBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['transaction']).toMatchObject({ memo: 'Year end, checked', txnNumber: 'J-1A' });
    expect(await posted(id('JE1'))).toEqual(jeBefore);
    // Any other edit path reaches the ledger and is refused there.
    const exp = await call('PUT', `/transactions/${id('JE1')}`, { txnType: 'expense', txnDate: '2024-11-30', payFromAccountId: id('A-CHK'), expenseAccountId: id('A-EXP'), amount: '30.00' });
    expect([exp.status, exp.json['error']?.['code']]).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);
    await expect(ledger.updateTransaction(c.tenantId, id('JE1'), {
      txnType: 'journal_entry', txnDate: '2024-11-30', lines: [{ accountId: id('A-EXP'), debit: '30.00', credit: '0' }, { accountId: id('A-EQ'), debit: '0', credit: '30.00' }],
    } as never, c.userId, c.companyId)).rejects.toMatchObject({ statusCode: 409, code: 'IMPORT_HISTORICAL_LOCKED' });
    // A bill payment has no edit, as before.
    await expect(ledger.updateTransaction(c.tenantId, id('BP1'), {
      txnType: 'bill_payment', txnDate: '2024-11-25', lines: [{ accountId: id('A-CHK'), debit: '0', credit: '1.00' }, { accountId: id('A-EXP'), debit: '1.00', credit: '0' }],
    } as never, c.userId, c.companyId)).rejects.toMatchObject({ code: 'TXN_EDIT_UNSUPPORTED' });

    // Deposit: the deposit-to account and its linked line.
    const depBody = { txnType: 'deposit', txnDate: '2024-11-21', depositToAccountId: id('A-CHK'), memo: 'deposit memo',
      lines: [{ accountId: id('A-UF'), amount: '15.00', sourceTransactionId: id('PAY1') }] };
    const depBefore = await posted(id('DEP1'));
    expectLocked(await call('PUT', `/transactions/${id('DEP1')}`, { ...depBody, lines: [{ ...depBody.lines[0], amount: '14.00' }] }), 'lines.0.amount');
    r = await call('PUT', `/transactions/${id('DEP1')}`, depBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['transaction']).toMatchObject({ memo: 'deposit memo' });
    expect(await posted(id('DEP1'))).toEqual(depBefore);

    // Payment (deposited): memo and refNo only.
    const pay = (await call('GET', `/payments/${id('PAY1')}`)).json['payment'] as Body;
    const payBody = { customerId: pay['customerId'], date: pay['date'], amount: pay['amount'], depositTo: pay['depositTo'],
      applications: (pay['applications'] as Body[]).map((a) => ({ invoiceId: a['invoiceId'], amount: a['amount'] })), memo: 'payment memo', refNo: 'CHK 77' };
    const payBefore = await posted(id('PAY1'));
    expectLocked(await call('PUT', `/payments/${id('PAY1')}`, { ...payBody, amount: '16.00', applications: [{ invoiceId: id('INV1050'), amount: '16.00' }] }), 'amount');
    r = await call('PUT', `/payments/${id('PAY1')}`, payBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['payment']).toMatchObject({ memo: 'payment memo', refNo: 'CHK 77' });
    expect(await posted(id('PAY1'))).toEqual(payBefore);

    expect(await balances()).toEqual(bal);
  }, 120_000);

  it('void stays allowed; a header edit still meets the closing date', async () => {
    const voided = await call('POST', `/invoices/${id('INV1051')}/void`, { reason: 'Entered twice' });
    expect(voided.status, JSON.stringify(voided.json)).toBe(200);
    const [row] = await db.select({ status: transactions.status }).from(transactions).where(eq(transactions.id, id('INV1051')));
    expect(row!.status).toBe('void');
    await ledger.voidTransaction(c.tenantId, id('VC1'), 'test', c.userId);

    // The closing date after the history: a header edit is a change in a closed period.
    await db.update(companies).set({ lockDate: '2024-12-31' }).where(and(eq(companies.id, c.companyId), eq(companies.tenantId, c.tenantId)));
    const inv = (await call('GET', `/invoices/${id('INV1050')}`)).json['invoice'] as Body;
    const r = await call('PUT', `/invoices/${id('INV1050')}`, invoiceBody(inv, 'closed memo'));
    expect(r.status, JSON.stringify(r.json)).not.toBe(200);
    expect(r.json['error']?.['code']).toMatch(/PERIOD|LOCK|CLOS/);
    const [after] = await db.select({ memo: transactions.memo }).from(transactions).where(eq(transactions.id, id('INV1050')));
    expect(after!.memo).toBeNull();

    // With the closing-date password: the header edit goes through, audited as an override; the posting stays.
    await db.update(companies).set({ closingPasswordHash: await bcrypt.hash('close sesame', 4) })
      .where(and(eq(companies.id, c.companyId), eq(companies.tenantId, c.tenantId)));
    const before = await posted(id('INV1050'));
    const ok = await call('PUT', `/invoices/${id('INV1050')}`, { ...invoiceBody(inv, 'closed memo'), closingPassword: 'close sesame' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json['invoice']).toMatchObject({ memo: 'closed memo', total: '108.0000', taxAmount: '8.0000' });
    expect(await posted(id('INV1050'))).toEqual(before);
    const overrides = await db.select().from(auditLog).where(and(
      eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityType, 'closing_date_override')));
    expect(overrides).toHaveLength(1);
    expect(JSON.stringify(overrides[0])).toContain(id('INV1050'));
  }, 120_000);

  it('bulk update skips imported history for a category, source or payee change; a tag goes on', async () => {
    const before = await posted(id('INV1050'));
    const bal = await balances();
    for (const change of [
      { setCategoryAccountId: id('A-OTHER') },
      { moveFromAccountId: id('A-SALES'), moveToAccountId: id('A-OTHER') },
      { setPayeeContactId: id('V1') },
    ]) {
      const r = await call('POST', '/transactions/bulk-update', { txnIds: [id('INV1050'), id('JE1')], ...change });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json['updated']).toBe(0);
      expect(r.json['skipped']).toEqual(expect.arrayContaining([
        { id: id('INV1050'), reason: 'import_historical' }, { id: id('JE1'), reason: 'import_historical' },
      ]));
    }
    expect(await posted(id('INV1050'))).toEqual(before);
    expect(await balances()).toEqual(bal);

    // Tags are reporting only: a bulk tag rewrite applies, the amounts stay.
    const [tag] = await db.insert(tags).values({ tenantId: c.tenantId, name: 'Edit Bulk Tag' }).returning();
    const r = await call('POST', '/transactions/bulk-update', { txnIds: [id('INV1050')], setTagId: tag!.id });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['skipped']).toEqual([]);
    const after = await posted(id('INV1050'));
    const untagged = (p: typeof after) => ({ ...p, lines: p.lines.map((l) => ({ ...l, tag_id: null })) });
    expect(untagged(after)).toEqual(untagged(before));
    expect(after.lines.some((l) => l['tag_id'] === tag!.id)).toBe(true);
    expect(await balances()).toEqual(bal);
  }, 120_000);

  it('a header edit writes line and header tags (reporting only), nothing else', async () => {
    const [t1, t2] = await db.insert(tags).values([{ tenantId: c.tenantId, name: 'Edit Line Tag' }, { tenantId: c.tenantId, name: 'Edit Head Tag' }]).returning();
    const inv = (await call('GET', `/invoices/${id('INV1050')}`)).json['invoice'] as Body;
    const before = await posted(id('INV1050'));
    const bal = await balances();
    const body = invoiceBody(inv, 'tagged');
    const r = await call('PUT', `/invoices/${id('INV1050')}`, { ...body, tagIds: [t2!.id], lines: [{ ...body['lines'][0], tagId: t1!.id }] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const after = await posted(id('INV1050'));
    const salesLine = (p: typeof after) => p.lines.find((l) => l['account_id'] === id('A-SALES'))!;
    expect(salesLine(after)['tag_id']).toBe(t1!.id);
    expect({ ...salesLine(after), tag_id: null }).toEqual({ ...salesLine(before), tag_id: null });
    expect(after.lines.map((l) => [l['id'], l['debit'], l['credit']])).toEqual(before.lines.map((l) => [l['id'], l['debit'], l['credit']]));
    expect([after.header, after.tax, after.apps]).toEqual([before.header, before.tax, before.apps]);
    const junction = await db.select({ tagId: transactionTags.tagId }).from(transactionTags).where(eq(transactionTags.transactionId, id('INV1050')));
    expect(junction.map((x) => x.tagId)).toContain(t2!.id);
    expect(await balances()).toEqual(bal);
    // A tag of another tenant: 400, nothing written.
    const bad = await call('PUT', `/invoices/${id('INV1050')}`, {
      ...body, expectedUpdatedAt: r.json['invoice']['updatedAt'], lines: [{ ...body['lines'][0], tagId: crypto.randomUUID() }],
    });
    expect(bad.status, JSON.stringify(bad.json)).toBe(400);
  }, 120_000);

  it('a paid imported invoice takes a memo edit; a stale journal entry or deposit edit is 409 STALE', async () => {
    const inv = (await call('GET', `/invoices/${id('INV1052')}`)).json['invoice'] as Body;
    expect([inv['invoiceStatus'], inv['balanceDue']]).toEqual(['paid', '0.0000']);
    const before = await posted(id('INV1052'));
    const r = await call('PUT', `/invoices/${id('INV1052')}`, invoiceBody(inv, 'paid memo'));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['invoice']).toMatchObject({ memo: 'paid memo', invoiceStatus: 'paid', balanceDue: '0.0000' });
    expect(await posted(id('INV1052'))).toEqual(before);
    expectLocked(await call('PUT', `/invoices/${id('INV1052')}`, {
      ...invoiceBody(inv, 'x'), txnDate: '2024-11-20', expectedUpdatedAt: r.json['invoice']['updatedAt'],
    }), 'txnDate');

    const stale = '2000-01-01T00:00:00.000Z';
    const jeBody = {
      txnType: 'journal_entry', txnDate: '2024-11-30', memo: 'stale', expectedUpdatedAt: stale,
      lines: [{ accountId: id('A-EXP'), debit: '30.00', credit: '0', description: 'Depreciation' }, { accountId: id('A-EQ'), debit: '0', credit: '30.00' }],
    };
    let s = await call('PUT', `/transactions/${id('JE1')}`, jeBody);
    expect([s.status, s.json['error']?.['code']], JSON.stringify(s.json)).toEqual([409, 'STALE']);
    const depBody = { txnType: 'deposit', txnDate: '2024-11-21', depositToAccountId: id('A-CHK'), memo: 'stale', expectedUpdatedAt: stale,
      lines: [{ accountId: id('A-UF'), amount: '15.00', sourceTransactionId: id('PAY1') }] };
    s = await call('PUT', `/transactions/${id('DEP1')}`, depBody);
    expect([s.status, s.json['error']?.['code']], JSON.stringify(s.json)).toEqual([409, 'STALE']);
    // The current stamp goes through.
    const dep = (await call('GET', `/transactions/${id('DEP1')}`)).json['transaction'] as Body;
    s = await call('PUT', `/transactions/${id('DEP1')}`, { ...depBody, expectedUpdatedAt: dep['updatedAt'] });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    const [m] = await db.select({ memo: transactions.memo }).from(transactions).where(eq(transactions.id, id('JE1')));
    expect(m!.memo).toBe('Year end');
  }, 120_000);

  it('GET /transactions/:id with an id that is not a uuid is 404', async () => {
    const r = await call('GET', '/transactions/not-a-uuid');
    expect(r.status, JSON.stringify(r.json)).toBe(404);
  });
});
