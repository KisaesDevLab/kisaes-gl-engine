// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// imports-historical-typed-v2 (U-330; ClientLedger P35.1c E1): QuickBooks
// transfers, inventory adjustments, statement charges (as invoices), item
// receipts (bills not received) and card credits (deposits into the card)
// import as typed documents. Each posts exactly its staged lines in the order
// the native writers use, each mismatch is refused naming the row, and edits
// are header-only: a memo edit keeps every journal line, an amount edit is 409.
// The item receipt is refused by Pay Bills until marked received (a header-only
// edit, with the closing-date password when its date is closed), then paid.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies, inventoryMovements, transactions } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import { transactionsRouter } from './transactions.routes.js';
import { inventoryRouter } from './inventory.routes.js';
import { billsRouter } from './bills.routes.js';
import { billPaymentsRouter } from './bill-payments.routes.js';
import * as batchService from '../services/imports/import-batch.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports, batchRow } from './imports-batch.test-support.js';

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
  await h.start([['/api/v1/imports', importsRouter], ['/api/v1/transactions', transactionsRouter], ['/api/v1/inventory', inventoryRouter],
    ['/api/v1/bills', billsRouter], ['/api/v1/bill-payments', billPaymentsRouter]], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

type Row = Record<string, unknown>;
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Pkg { lists: Row[]; txns: Row[]; links: Row[]; controls: Row[] }

const L = '2024-01-30';
const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});
const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});

function lists(): Row[] {
  return [
    acc('A-AR', 'Accounts Receivable', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
    acc('A-CHK', 'T2 Checking', 'asset', { qbType: 'Bank' }),
    acc('A-SAV', 'T2 Savings', 'asset', { qbType: 'Bank' }),
    acc('A-CC', 'T2 Visa', 'liability', { qbType: 'CreditCard' }),
    acc('A-EXP', 'T2 Supplies', 'expense'),
    acc('A-SHRINK', 'T2 Shrinkage', 'expense'),
    acc('A-INV', 'T2 Inventory Asset', 'asset'),
    acc('A-COGS', 'T2 COGS', 'cogs'),
    acc('A-SALES', 'T2 Sales', 'revenue'),
    acc('A-EQ', 'T2 Equity', 'equity'),
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'T2 Vendor', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C1', contactType: 'customer', displayName: 'T2 Customer', taxAgency: false, active: true },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-PART', name: 'T2 Widget', itemType: 'inventory_part', qbType: 'ItemInventory',
      incomeAccountRef: 'A-SALES', assetAccountRef: 'A-INV', cogsAccountRef: 'A-COGS', expenseAccountRef: 'A-COGS', purchaseCost: '10', active: true },
  ];
}

function pkg(): Pkg {
  return {
    lists: lists(),
    txns: [
      txn('E0', 'journal_entry', 'GeneralJournal', '2024-01-02', { lines: [ln('A-CHK', '1000.00'), ln('A-EQ', '-1000.00')] }),
      // Staged from-line first: posts to-debit first, as Transfer writes it.
      txn('TR1', 'transfer', 'Transfer', '2024-01-05', { memo: 'To savings', header: { total: '200.00' },
        lines: [ln('A-CHK', '-200.00'), ln('A-SAV', '200.00')] }),
      txn('RCPT1', 'bill', 'ItemReceipt', '2024-01-10', { contactRef: 'V1', number: 'IR-1', header: { billReceived: false, total: '50.00' },
        lines: [ln('A-INV', '50.00', { itemRef: 'I-PART', qty: '5', rate: '10' }), ln('A-AP', '-50.00')] }),
      txn('ADJ1', 'inventory_adjustment', 'InventoryAdjustment', '2024-01-20', { memo: 'Broken',
        lines: [ln('A-INV', '-10.00', { itemRef: 'I-PART', qty: '-1' }), ln('A-SHRINK', '10.00')] }),
      // Quantity only: no amount, the line keeps its item and quantity change.
      txn('ADJ2', 'inventory_adjustment', 'InventoryAdjustment', '2024-01-21', { lines: [ln('A-INV', '0.00', { itemRef: 'I-PART', qty: '2' })] }),
      // A statement charge: an invoice with no number.
      txn('CHG1', 'invoice', 'Charge', '2024-01-25', { contactRef: 'C1', lines: [ln('A-AR', '30.00'), ln('A-SALES', '-30.00', { description: 'Monthly fee' })] }),
      txn('PAY1', 'customer_payment', 'ReceivePayment', '2024-01-28', { contactRef: 'C1', lines: [ln('A-CHK', '30.00'), ln('A-AR', '-30.00')] }),
      // A card credit, staged category first: the card debit is its head.
      txn('CCC1', 'deposit', 'CreditCardCredit', L, { contactRef: 'V1', number: 'RET-1', header: { depositToRef: 'A-CC', total: '25.00' },
        lines: [ln('A-EXP', '-25.00', { description: 'Returned paper' }), ln('A-CC', '25.00')] }),
    ],
    links: [{ kind: 'ar', fromRef: 'PAY1', toRef: 'CHG1', amount: '30.00', date: '2024-01-28' }],
    controls: [{ kind: 'inventory_valuation', asOf: L, key: 'I-PART', keyName: 'T2 Widget', quantity: '6', amount: '40.00' }],
  };
}

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});
const call = (method: string, path: string, body?: unknown) =>
  h.request(method, `/api/v1${path}`, c.token, body, method === 'GET' ? {} : { 'Idempotency-Key': key() });

async function importPackage(p: Pkg) {
  await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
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
  return { batchId, row: await batchRow(batchId) };
}

async function extIds(): Promise<Map<string, string>> {
  const r = await db.execute(sql`SELECT source_id, entity_id::text AS id FROM import_external_ids WHERE tenant_id = ${c.tenantId} AND company_id = ${c.companyId}`);
  return new Map((r.rows as Array<{ source_id: string; id: string }>).map((x) => [x.source_id, x.id]));
}

/** Every journal line of a transaction, in line order. */
async function linesOf(txnId: string) {
  const r = await db.execute(sql`SELECT id::text, account_id::text, debit::text, credit::text, item_id::text, quantity::text, contact_id::text
    FROM journal_lines WHERE tenant_id = ${c.tenantId} AND transaction_id = ${txnId} ORDER BY line_order, id`);
  return r.rows as Array<Record<string, string | null>>;
}

/** A document with an inventory part inside the freeze date is refused with the freeze's code (imports-inventory-freeze-v1). */
function expectFrozen(r: { status: number; json: Body }) {
  expect(r.status, JSON.stringify(r.json)).toBe(409);
  expect(r.json['error']['code']).toBe('INVENTORY_FROZEN_BEFORE');
}

function expectLocked(r: { status: number; json: Body }, changed: string) {
  expect(r.status, JSON.stringify(r.json)).toBe(409);
  expect(r.json['error']['code']).toBe('IMPORT_HISTORICAL_LOCKED');
  expect(r.json['error']['details']['changed']).toContain(changed);
}

describe('imports-historical-typed-v2', () => {
  it('posts each new type as its native writer does, and lists the capability', async () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-historical-typed-v2');
    const { row } = await importPackage(pkg());
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const ids = await extIds();
    const id = (k: string) => ids.get(k)!;

    // Transfer: the to-account's debit first; total = the debit.
    const [tr] = await db.select().from(transactions).where(eq(transactions.id, id('TR1')));
    expect(tr).toMatchObject({ txnType: 'transfer', total: '200.0000', memo: 'To savings', source: 'import_historical' });
    expect((await linesOf(tr!.id)).map((l) => [l['account_id'], l['debit'], l['credit']])).toEqual([
      [id('A-SAV'), '200.0000', '0.0000'], [id('A-CHK'), '0.0000', '200.0000'],
    ]);
    const trGet = await call('GET', `/transactions/${tr!.id}`);
    expect(trGet.status, JSON.stringify(trGet.json)).toBe(200);

    // Inventory adjustments: each part line keeps its item and quantity change; no stock moves.
    const adj1 = await call('GET', `/inventory/adjustments/${id('ADJ1')}`);
    expect(adj1.status, JSON.stringify(adj1.json)).toBe(200);
    expect(adj1.json['adjustment']).toMatchObject({ adjustmentAccountId: id('A-SHRINK'), memo: 'Broken' });
    expect(adj1.json['adjustment']['lines']).toEqual([expect.objectContaining({
      itemId: id('I-PART'), quantityChange: '-1.0000', valueChange: '-10.00', value: '-10.00', movementId: null,
    })]);
    const adj2 = await call('GET', `/inventory/adjustments/${id('ADJ2')}`);
    expect(adj2.json['adjustment']['lines']).toEqual([expect.objectContaining({ itemId: id('I-PART'), quantityChange: '2.0000', valueChange: null })]);
    const moves = await db.select({ id: inventoryMovements.id }).from(inventoryMovements)
      .where(and(eq(inventoryMovements.tenantId, c.tenantId), inArray(inventoryMovements.transactionId, [id('ADJ1'), id('ADJ2'), id('RCPT1')])));
    expect(moves).toEqual([]);

    // Statement charge: an invoice with no number, paid by its payment.
    const [chg] = await db.select().from(transactions).where(eq(transactions.id, id('CHG1')));
    expect(chg).toMatchObject({ txnType: 'invoice', txnNumber: null, total: '30.0000', balanceDue: '0.0000', invoiceStatus: 'paid' });

    // Item receipt: a bill not received, open for its total.
    const [ir] = await db.select().from(transactions).where(eq(transactions.id, id('RCPT1')));
    expect(ir).toMatchObject({ txnType: 'bill', billReceived: false, total: '50.0000', balanceDue: '50.0000', billStatus: 'unpaid' });
    expect((await linesOf(ir!.id)).map((l) => [l['item_id'], l['quantity']])).toEqual([[id('I-PART'), '5.0000'], [null, null]]);

    // Card credit: a deposit into the card, its card debit first.
    const [cc] = await db.select().from(transactions).where(eq(transactions.id, id('CCC1')));
    expect(cc).toMatchObject({ txnType: 'deposit', total: '25.0000', txnNumber: 'RET-1' });
    expect((await linesOf(cc!.id)).map((l) => [l['account_id'], l['debit'], l['credit']])).toEqual([
      [id('A-CC'), '25.0000', '0.0000'], [id('A-EXP'), '0.0000', '25.0000'],
    ]);
  });

  it('header-only edits keep the posting; an amount edit is 409', async () => {
    const { row } = await importPackage(pkg());
    expect(row.status, JSON.stringify(row.error)).toBe('committed');
    const ids = await extIds();
    const id = (k: string) => ids.get(k)!;

    // Transfer.
    const trBody = { txnType: 'transfer', txnDate: '2024-01-05', fromAccountId: id('A-CHK'), toAccountId: id('A-SAV'), amount: '200.00', memo: 'Moved' };
    const trBefore = await linesOf(id('TR1'));
    expectLocked(await call('PUT', `/transactions/${id('TR1')}`, { ...trBody, amount: '250.00' }), 'amount');
    expectLocked(await call('PUT', `/transactions/${id('TR1')}`, { ...trBody, fromAccountId: id('A-EXP') }), 'fromAccountId');
    let r = await call('PUT', `/transactions/${id('TR1')}`, trBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(await linesOf(id('TR1'))).toEqual(trBefore);
    const [tr] = await db.select({ memo: transactions.memo }).from(transactions).where(eq(transactions.id, id('TR1')));
    expect(tr!.memo).toBe('Moved');

    // Inventory adjustment: no costing runs on the header edit.
    const adj = (await call('GET', `/inventory/adjustments/${id('ADJ1')}`)).json['adjustment'] as Body;
    const adjBody = { txnDate: adj['date'], adjustmentAccountId: adj['adjustmentAccountId'], memo: 'Dropped',
      lines: (adj['lines'] as Body[]).map((l) => ({ itemId: l['itemId'], quantityChange: l['quantityChange'], valueChange: l['valueChange'] })) };
    const adjBefore = await linesOf(id('ADJ1'));
    expectFrozen(await call('PUT', `/inventory/adjustments/${id('ADJ1')}`, { ...adjBody, lines: [{ ...adjBody.lines[0], quantityChange: '-2' }] }));
    r = await call('PUT', `/inventory/adjustments/${id('ADJ1')}`, adjBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['adjustment']).toMatchObject({ memo: 'Dropped' });
    expect(await linesOf(id('ADJ1'))).toEqual(adjBefore);

    // Card credit, through the deposit edit (its head, the card, first).
    const ccBody = { txnType: 'deposit', txnDate: L, depositToAccountId: id('A-CC'), memo: 'Return',
      lines: [{ accountId: id('A-EXP'), amount: '25.00', description: 'Returned paper' }] };
    expectLocked(await call('PUT', `/transactions/${id('CCC1')}`, { ...ccBody, lines: [{ ...ccBody.lines[0], amount: '26.00' }] }), 'lines.0.amount');
    const ccBefore = await linesOf(id('CCC1'));
    r = await call('PUT', `/transactions/${id('CCC1')}`, ccBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(await linesOf(id('CCC1'))).toEqual(ccBefore);
  });

  it('an item receipt is refused by Pay Bills, marked received (closing-date password when closed), then paid', async () => {
    const { row } = await importPackage(pkg());
    expect(row.status, JSON.stringify(row.error)).toBe('committed');
    const ids = await extIds();
    const id = (k: string) => ids.get(k)!;
    const pay = () => call('POST', '/bill-payments', {
      bankAccountId: id('A-CHK'), txnDate: '2024-02-15', method: 'check', printLater: true, bills: [{ billId: id('RCPT1'), amount: '50.00' }],
    });
    let r = await pay();
    expect(r.status, JSON.stringify(r.json)).toBe(409);
    expect(r.json['error']['code']).toBe('BILL_NOT_RECEIVED');

    const bill = (await call('GET', `/bills/${id('RCPT1')}`)).json['bill'] as Body;
    expect(bill['billReceived']).toBe(false);
    const lines = (bill['lines'] as Body[]).filter((l) => l['itemId'])
      .map((l) => ({ accountId: l['accountId'], amount: '50.00', itemId: l['itemId'], quantity: l['quantity'], unitPrice: l['unitPrice'] }));
    const body = { contactId: bill['contactId'], txnDate: bill['txnDate'], memo: 'Billed', lines, billReceived: true };
    const before = await linesOf(id('RCPT1'));
    expectFrozen(await call('PUT', `/bills/${id('RCPT1')}`, { ...body, lines: [{ ...lines[0], quantity: '6', amount: '60.00' }] }));

    // Its date closed: the header edit needs the closing-date password (the stock freeze does not refuse it).
    await db.update(companies).set({ lockDate: L, closingPasswordHash: await bcrypt.hash('close sesame', 4) })
      .where(and(eq(companies.id, c.companyId), eq(companies.tenantId, c.tenantId)));
    r = await call('PUT', `/bills/${id('RCPT1')}`, body);
    expect(r.status, JSON.stringify(r.json)).toBe(423);
    expect(r.json['error']['code']).toBe('TB_PERIOD_LOCKED');
    expect(r.json['error']['details']).toMatchObject({ lockDate: L, closingPasswordRequired: true });
    r = await call('PUT', `/bills/${id('RCPT1')}`, { ...body, closingPassword: 'close sesame' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const [ir] = await db.select().from(transactions).where(eq(transactions.id, id('RCPT1')));
    expect(ir).toMatchObject({ billReceived: true, memo: 'Billed', total: '50.0000' });
    expect(await linesOf(id('RCPT1'))).toEqual(before);

    r = await pay();
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const [paid] = await db.select().from(transactions).where(eq(transactions.id, id('RCPT1')));
    expect(paid).toMatchObject({ balanceDue: '0.0000', billStatus: 'paid' });
  });

  it('each mismatch is refused naming the row and field, and nothing posts', async () => {
    const one = (t: Row): Pkg => ({ lists: lists(), txns: [t], links: [], controls: [] });
    const cases: Array<[string, Pkg, string, Record<string, unknown>]> = [
      ['a transfer with three lines', one(txn('X1', 'transfer', 'Transfer', '2024-02-01',
        { lines: [ln('A-SAV', '10.00'), ln('A-CHK', '-7.00'), ln('A-EQ', '-3.00')] })), 'IMPORT_TYPED_DOC_MISMATCH', { field: 'lines' }],
      ['a transfer touching A/R', one(txn('X1', 'transfer', 'Transfer', '2024-02-01', { contactRef: 'C1',
        lines: [ln('A-AR', '10.00', { contactRef: 'C1' }), ln('A-CHK', '-10.00')] })), 'IMPORT_TYPED_DOC_MISMATCH', { field: 'lines.0' }],
      ['a transfer whose total is not its debit', one(txn('X1', 'transfer', 'Transfer', '2024-02-01', { header: { total: '11.00' },
        lines: [ln('A-SAV', '10.00'), ln('A-CHK', '-10.00')] })), 'IMPORT_HEADER_TOTAL_MISMATCH', { field: 'header.total' }],
      ['an adjustment with an A/P line', one(txn('X1', 'inventory_adjustment', 'InventoryAdjustment', '2024-02-01', { contactRef: 'V1',
        lines: [ln('A-SHRINK', '10.00'), ln('A-AP', '-10.00', { contactRef: 'V1' })] })), 'IMPORT_TYPED_DOC_MISMATCH', { field: 'lines.1' }],
      ['billReceived on an invoice', one(txn('X1', 'invoice', 'Invoice', '2024-02-01', { contactRef: 'C1', header: { billReceived: false },
        lines: [ln('A-AR', '10.00'), ln('A-SALES', '-10.00')] })), 'IMPORT_TYPED_DOC_MISMATCH', { field: 'header.billReceived' }],
      ['depositToRef on a bill', one(txn('X1', 'bill', 'Bill', '2024-02-01', { contactRef: 'V1', header: { depositToRef: 'A-CC' },
        lines: [ln('A-EXP', '10.00'), ln('A-AP', '-10.00')] })), 'IMPORT_TYPED_DOC_MISMATCH', { field: 'header.depositToRef' }],
      ['a card credit with no debit on its card', one(txn('X1', 'deposit', 'CreditCardCredit', '2024-02-01', { header: { depositToRef: 'A-CC' },
        lines: [ln('A-EXP', '10.00'), ln('A-CC', '-10.00')] })), 'IMPORT_TYPED_DOC_MISMATCH', { field: 'header.depositToRef' }],
    ];
    for (const [name, p, code, details] of cases) {
      const { batchId, row } = await importPackage(p);
      expect(row.status, name).toBe('failed');
      expect(row.error, name).toMatchObject({ code, rowNumber: 1, details: expect.objectContaining({ part: 'txns', sourceId: 'X1', ...details }) });
      const n = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.importBatchId, batchId));
      expect(n, name).toEqual([]);
    }
  });
});
