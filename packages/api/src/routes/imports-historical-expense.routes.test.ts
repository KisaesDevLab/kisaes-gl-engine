// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// imports-historical-expense-v1 (U-320 part; ClientLedger P35.1b E1): a
// QuickBooks check or credit card charge imports as a typed expense. Its lines
// post exactly as staged (a negative line too), an inventory part keeps its
// item, quantity and rate without moving stock, the pay-from line goes last as
// the native writers put it, and a check carries is_check, its number and
// paymentMethod check (a duplicate number is QuickBooks' and imports). Each
// mismatch is refused naming the row. Edits through PUT /checks/:id and
// PUT /transactions/:id (expense) are header-only: a memo edit leaves every
// journal line and balance as imported, an amount edit is 409.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Decimal } from 'decimal.js';
import { db } from '../db/index.js';
import { auditLog, companies, inventoryMovements, tags, transactionTags, transactions } from '../db/schema/index.js';
import { peekNextCheckNumber } from '../services/check.service.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import { transactionsRouter } from './transactions.routes.js';
import { checksRouter } from './checks.routes.js';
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
  await h.start([['/api/v1/imports', importsRouter], ['/api/v1/transactions', transactionsRouter], ['/api/v1/checks', checksRouter]],
    { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

type Row = Record<string, unknown>;
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Pkg { lists: Row[]; txns: Row[]; links: Row[]; controls: Row[] }

const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});
const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});

function lists(): Row[] {
  return [
    acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
    acc('A-CHK', 'Exp Checking', 'asset', { qbType: 'Bank' }),
    acc('A-CC', 'Exp Visa', 'liability', { qbType: 'CreditCard' }),
    acc('A-EXP', 'Exp Supplies', 'expense'),
    acc('A-REF', 'Exp Refunds', 'expense'),
    acc('A-INV', 'Exp Inventory Asset', 'asset'),
    acc('A-COGS', 'Exp COGS', 'cogs'),
    acc('A-EQ', 'Exp Equity', 'equity'),
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'Exp Vendor', taxAgency: false, active: true },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-PART', name: 'Exp Widget', itemType: 'inventory_part', qbType: 'ItemInventory',
      incomeAccountRef: 'A-EXP', assetAccountRef: 'A-INV', cogsAccountRef: 'A-COGS', expenseAccountRef: 'A-COGS', purchaseCost: '10', active: true },
  ];
}

/** A check that buys 2 parts and takes a 5.00 refund line (net 15.00), a card charge, and a second check with the same number. */
function expenses(): Row[] {
  return [
    txn('E0', 'journal_entry', 'GeneralJournal', '2024-01-02', { lines: [ln('A-CHK', '1000.00'), ln('A-EQ', '-1000.00')] }),
    txn('CHK1', 'expense', 'Check', '2024-02-01', {
      contactRef: 'V1', number: '2001', memo: 'Widgets', header: { isCheck: true, checkNumber: 2001, total: '15.00' },
      // The bank line staged first: it posts last.
      lines: [ln('A-CHK', '-15.00'), ln('A-INV', '20.00', { itemRef: 'I-PART', qty: '2', rate: '10', description: 'Two widgets' }),
        ln('A-REF', '-5.00', { description: 'Refund' })],
    }),
    txn('CC1', 'expense', 'CreditCardCharge', '2024-02-02', {
      contactRef: 'V1', number: 'DEBIT', lines: [ln('A-EXP', '12.34', { description: 'Paper' }), ln('A-CC', '-12.34')],
    }),
    txn('CHK2', 'expense', 'Check', '2024-02-03', {
      number: '2001', header: { isCheck: true, checkNumber: 2001 }, lines: [ln('A-EXP', '7.00'), ln('A-CHK', '-7.00')],
    }),
  ];
}

function valuation(): Row[] {
  return [{ kind: 'inventory_valuation', asOf: '2024-02-03', key: 'I-PART', keyName: 'Exp Widget', quantity: '2', amount: '20.00' }];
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

/** Every journal line of a transaction (ids included), in line order. */
async function linesOf(txnId: string) {
  const r = await db.execute(sql`SELECT id::text, account_id::text, debit::text, credit::text, item_id::text, quantity::text,
      unit_price::text, description, tag_id::text, contact_id::text, line_role, line_order
    FROM journal_lines WHERE tenant_id = ${c.tenantId} AND transaction_id = ${txnId} ORDER BY line_order, id`);
  return r.rows as Array<Record<string, unknown>>;
}

async function balances() {
  return (await db.execute(sql`SELECT id::text, balance::text FROM accounts WHERE tenant_id = ${c.tenantId} ORDER BY id`)).rows;
}

describe('checks and card charges import as typed expenses (imports-historical-expense-v1)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-historical-expense-v1');
  });

  it('a check keeps its inventory part, quantity and rate and its negative line; the bank line goes last; nothing moves stock', async () => {
    const { row } = await importPackage({ lists: lists(), txns: expenses(), links: [], controls: valuation() });
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const ids = await extIds();
    const chk = ids.get('CHK1')!;
    const [t] = await db.select().from(transactions).where(eq(transactions.id, chk));
    expect(t).toMatchObject({
      txnType: 'expense', isCheck: true, checkNumber: 2001, paymentMethod: 'check', printStatus: 'hand_written', txnNumber: '2001',
      total: '15.0000', memo: 'Widgets', contactId: ids.get('V1'), source: 'import_historical', internalNotes: null,
    });
    const lines = await linesOf(chk);
    expect(lines.map((l) => [l['account_id'], l['debit'], l['credit'], l['item_id'], l['quantity'], l['unit_price']])).toEqual([
      // A line on the inventory asset posts to the history inventory account; the part stays on it.
      [expect.any(String), '20.0000', '0.0000', ids.get('I-PART'), '2.0000', '10.0000'],
      [ids.get('A-REF'), '0.0000', '5.0000', null, null, null],
      [ids.get('A-CHK'), '0.0000', '15.0000', null, null, null],
    ]);
    // The check readers find the same bank account.
    const list = await call('GET', `/checks?bank_account_id=${ids.get('A-CHK')}`);
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    const listed = (list.json['data'] as Body[]).filter((x) => x['id'] === chk || x['id'] === ids.get('CHK2'));
    expect(listed.map((x) => x['checkNumber']).sort()).toEqual([2001, 2001]);

    // The card charge: an expense paid from the card, not a check.
    const [cc] = await db.select().from(transactions).where(eq(transactions.id, ids.get('CC1')!));
    expect(cc).toMatchObject({ txnType: 'expense', isCheck: false, checkNumber: null, paymentMethod: null, printStatus: null, txnNumber: 'DEBIT', total: '12.3400' });
    expect((await linesOf(cc!.id)).map((l) => [l['account_id'], l['debit'], l['credit']])).toEqual([
      [ids.get('A-EXP'), '12.3400', '0.0000'], [ids.get('A-CC'), '0.0000', '12.3400'],
    ]);
    // History moves no stock: the only movement of the part is its opening stock.
    const moves = await db.select({ id: inventoryMovements.id }).from(inventoryMovements)
      .where(and(eq(inventoryMovements.tenantId, c.tenantId), inArray(inventoryMovements.transactionId, [chk, cc!.id, ids.get('CHK2')!])));
    expect(moves).toEqual([]);
    // Every account's stored balance equals its posted lines.
    const gaps = await db.execute(sql`
      SELECT a.id FROM accounts a WHERE a.tenant_id = ${c.tenantId} AND a.balance <> COALESCE((SELECT SUM(jl.debit - jl.credit) FROM journal_lines jl
        JOIN transactions t ON t.id = jl.transaction_id WHERE jl.account_id = a.id AND t.status = 'posted'), 0)`);
    expect(gaps.rows).toEqual([]);
  });

  it('each mismatch is refused naming the row and field, and nothing posts', async () => {
    const one = (t: Row): Pkg => ({ lists: lists(), txns: [t], links: [], controls: [] });
    const exp = (extra: Row) => txn('X1', 'expense', 'Check', '2024-02-01', extra);
    const cases: Array<[string, Pkg, string, Record<string, unknown>]> = [
      ['payFromRef on a journal entry', one(txn('X1', 'journal_entry', 'Check', '2024-02-01', { header: { payFromRef: 'A-CHK' },
        lines: [ln('A-EXP', '10.00'), ln('A-CHK', '-10.00')] })), 'IMPORT_TYPED_DOC_MISMATCH', { field: 'header.payFromRef' }],
      ['payFromRef not staged', one(exp({ header: { payFromRef: 'A-NOPE' }, lines: [ln('A-EXP', '10.00'), ln('A-CHK', '-10.00')] })), 'IMPORT_REF_MISSING',
        { field: 'header.payFromRef' }],
      ['an Accounts Payable line', one(exp({ contactRef: 'V1', lines: [ln('A-AP', '10.00'), ln('A-CHK', '-10.00')] })), 'IMPORT_TYPED_DOC_MISMATCH', { field: 'lines.0' }],
      ['a check paid from a card', one(exp({ header: { isCheck: true }, lines: [ln('A-EXP', '10.00'), ln('A-CC', '-10.00')] })), 'IMPORT_TYPED_DOC_MISMATCH',
        { field: 'header.isCheck' }],
      ['a check number without isCheck', one(exp({ header: { checkNumber: 5 }, lines: [ln('A-EXP', '10.00'), ln('A-CHK', '-10.00')] })), 'IMPORT_TYPED_DOC_MISMATCH',
        { field: 'header.checkNumber' }],
      ['isCheck on a journal entry', one(txn('X1', 'journal_entry', 'Check', '2024-02-01', { header: { isCheck: true }, lines: [ln('A-EXP', '10.00'), ln('A-CHK', '-10.00')] })),
        'IMPORT_TYPED_DOC_MISMATCH', { field: 'header.isCheck' }],
      ['a total that is not what left the bank', one(exp({ header: { total: '10.00' }, lines: [ln('A-EXP', '12.00'), ln('A-REF', '-2.00'), ln('A-CHK', '-10.01'), ln('A-EQ', '0.01')] })),
        'IMPORT_HEADER_TOTAL_MISMATCH', { field: 'header.total' }],
    ];
    for (const [name, p, code, details] of cases) {
      const { batchId, row } = await importPackage(p);
      expect(row.status, name).toBe('failed');
      expect(row.error, name).toMatchObject({ code, rowNumber: 1, details: expect.objectContaining({ part: 'txns', sourceId: 'X1', ...details }) });
      const n = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.importBatchId, batchId));
      expect(n, name).toEqual([]);
    }
  });

  it('a void check and a 0.00 check post with their check fields; the void one moves the counter too', async () => {
    const { row } = await importPackage({ lists: lists(), links: [], controls: [], txns: [
      txn('V1C', 'expense', 'Check', '2024-02-01', { voided: true, number: '4009', header: { isCheck: true, checkNumber: 4009 }, lines: [ln('A-EXP', '0'), ln('A-CHK', '0')] }),
      txn('Z1C', 'expense', 'Check', '2024-02-02', { number: '4008', header: { isCheck: true, checkNumber: 4008 }, lines: [ln('A-EXP', '0.00'), ln('A-CHK', '0.00')] }),
      // The int4 limit: the counter can not pass it, so this number leaves the counter as it is.
      txn('MAXC', 'expense', 'Check', '2024-02-02', { number: '2147483647', header: { isCheck: true, checkNumber: 2147483647 },
        lines: [ln('A-EXP', '0.00'), ln('A-CHK', '0.00')] }),
    ] });
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const ids = await extIds();
    const [v] = await db.select().from(transactions).where(eq(transactions.id, ids.get('V1C')!));
    expect(v).toMatchObject({ status: 'void', isCheck: true, checkNumber: 4009, total: '0.0000' });
    const [z] = await db.select().from(transactions).where(eq(transactions.id, ids.get('Z1C')!));
    expect(z).toMatchObject({ status: 'posted', isCheck: true, checkNumber: 4008, total: '0.0000' });
    expect((await linesOf(z!.id)).map((l) => l['account_id'])).toEqual([ids.get('A-EXP'), ids.get('A-CHK')]);
    const [mx] = await db.select().from(transactions).where(eq(transactions.id, ids.get('MAXC')!));
    expect(mx).toMatchObject({ status: 'posted', checkNumber: 2147483647 });
    expect(await peekNextCheckNumber(db, c.tenantId, ids.get('A-CHK')!, c.companyId)).toBe(4010);
  });
});

describe('pay-from lines that can not be told, check counters, a pay-from line alone', () => {
  it('header.payFromRef picks the pay-from line, else the only one with an amount; else the row posts as a labelled journal entry that ties out', async () => {
    const chkThenCard = [ln('A-EXP', '10.00'), ln('A-CHK', '-10.00'), ln('A-CC', '0.00')];
    const { row } = await importPackage({ lists: lists(), links: [], controls: [], txns: [
      txn('E0', 'journal_entry', 'GeneralJournal', '2024-01-02', { lines: [ln('A-CHK', '1000.00'), ln('A-EQ', '-1000.00')] }),
      txn('X1', 'expense', 'Check', '2024-02-01', { lines: [ln('A-EXP', '10.00'), ln('A-EQ', '-10.00')] }),
      txn('X2', 'expense', 'Check', '2024-02-01', { header: { isCheck: true, checkNumber: 5000 },
        lines: [ln('A-EXP', '10.00'), ln('A-CHK', '-4.00'), ln('A-CC', '-6.00')] }),
      txn('X3', 'expense', 'Check', '2024-02-02', { number: '3060', header: { isCheck: true, checkNumber: 3060, payFromRef: 'A-CHK' }, lines: chkThenCard }),
      txn('X4', 'expense', 'Check', '2024-02-02', { header: { isCheck: true }, lines: chkThenCard }),
    ] });
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const ids = await extIds();
    for (const [sid, lines] of [
      ['X1', [[ids.get('A-EXP'), '10.0000', '0.0000'], [ids.get('A-EQ'), '0.0000', '10.0000']]],
      ['X2', [[ids.get('A-EXP'), '10.0000', '0.0000'], [ids.get('A-CHK'), '0.0000', '4.0000'], [ids.get('A-CC'), '0.0000', '6.0000']]],
    ] as Array<[string, string[][]]>) {
      const [t] = await db.select().from(transactions).where(eq(transactions.id, ids.get(sid)!));
      // X2 had no number: its check number stays its reference.
      expect(t!.txnNumber, sid).toBe(sid === 'X2' ? '5000' : null);
      expect(t, sid).toMatchObject({
        txnType: 'journal_entry', status: 'posted', isCheck: false, checkNumber: null, source: 'import_historical',
        internalNotes: 'Imported Check (posted as a journal entry: the bank or credit card account it was paid from can not be told from its lines).',
      });
      expect((await linesOf(t!.id)).map((l) => [l['account_id'], l['debit'], l['credit']]), sid).toEqual(lines);
    }
    const [x3] = await db.select().from(transactions).where(eq(transactions.id, ids.get('X3')!));
    expect(x3).toMatchObject({ txnType: 'expense', isCheck: true, checkNumber: 3060, total: '10.0000' });
    expect((await linesOf(x3!.id)).map((l) => [l['account_id'], l['debit'], l['credit']])).toEqual([
      [ids.get('A-EXP'), '10.0000', '0.0000'], [ids.get('A-CC'), '0.0000', '0.0000'], [ids.get('A-CHK'), '0.0000', '10.0000'],
    ]);
    // X4: the same lines without payFromRef; the 0.00 card line is not what paid it, so the bank line is its head.
    const [x4] = await db.select().from(transactions).where(eq(transactions.id, ids.get('X4')!));
    expect(x4).toMatchObject({ txnType: 'expense', isCheck: true, checkNumber: null, total: '10.0000' });
    expect((await linesOf(x4!.id)).map((l) => l['account_id'])).toEqual([ids.get('A-EXP'), ids.get('A-CC'), ids.get('A-CHK')]);
    // Only the typed check moves the counter (X2's 5000 went with its check fields).
    expect(await peekNextCheckNumber(db, c.tenantId, ids.get('A-CHK')!, c.companyId)).toBe(3061);
    const gaps = await db.execute(sql`
      SELECT a.id FROM accounts a WHERE a.tenant_id = ${c.tenantId} AND a.balance <> COALESCE((SELECT SUM(jl.debit - jl.credit) FROM journal_lines jl
        JOIN transactions t ON t.id = jl.transaction_id WHERE jl.account_id = a.id AND t.status = 'posted'), 0)`);
    expect(gaps.rows).toEqual([]);
  });

  it('the check counter of each bank account moves past its highest imported number, so Write Checks numbers after it', async () => {
    const { row } = await importPackage({ lists: lists(), links: [], controls: valuation(), txns: [
      ...expenses(),
      txn('CHK3', 'expense', 'Check', '2024-02-03', { number: '7', header: { isCheck: true, checkNumber: 7 }, lines: [ln('A-EXP', '1.00'), ln('A-CHK', '-1.00')] }),
    ] });
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const ids = await extIds();
    expect(await peekNextCheckNumber(db, c.tenantId, ids.get('A-CHK')!, c.companyId)).toBe(2002);
    const w = await call('POST', '/checks', { bankAccountId: ids.get('A-CHK'), payeeNameOnCheck: 'Exp Vendor', txnDate: '2024-03-01', amount: '3.00',
      lines: [{ accountId: ids.get('A-EXP'), amount: '3.00' }] });
    expect(w.status, JSON.stringify(w.json)).toBe(201);
    expect(w.json['check']).toMatchObject({ checkNumber: 2002 });
  });

  it('a check whose only line is its pay-from line takes a memo edit with no lines; any line sent is 409', async () => {
    const { row } = await importPackage({ lists: lists(), links: [], controls: [], txns: [
      txn('Z2', 'expense', 'Check', '2024-02-01', { number: '11', header: { isCheck: true, checkNumber: 11 }, lines: [ln('A-CHK', '0.00')] }),
    ] });
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const ids = await extIds();
    const z = ids.get('Z2')!;
    const before = await linesOf(z);
    expect(before.map((l) => l['account_id'])).toEqual([ids.get('A-CHK')]);
    const base = { txnType: 'expense', txnDate: '2024-02-01', payFromAccountId: ids.get('A-CHK'), memo: 'Zero check' };
    const ok = await call('PUT', `/transactions/${z}`, base);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json['transaction']).toMatchObject({ memo: 'Zero check', total: '0.0000' });
    expect(await linesOf(z)).toEqual(before);
    const x = await call('PUT', `/transactions/${z}`, { ...base, lines: [{ expenseAccountId: ids.get('A-EXP'), amount: '0.00' }] });
    expect([x.status, x.json['error']?.['code']]).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);
    expect(x.json['error']['details']['changed']).toContain('lines');
    const y = await call('PUT', `/checks/${z}`, { bankAccountId: ids.get('A-CHK'), payeeNameOnCheck: 'X', txnDate: '2024-02-01', amount: '0.00',
      lines: [{ accountId: ids.get('A-EXP'), amount: '0.00' }] });
    expect([y.status, y.json['error']?.['code']]).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);
    expect(await linesOf(z)).toEqual(before);
  });
});

describe('imported checks and card charges take header-only edits (imports-historical-expense-v1)', () => {
  let ids: Map<string, string>;
  beforeEach(async () => {
    const { row } = await importPackage({ lists: lists(), txns: expenses(), links: [], controls: valuation() });
    expect(row.status).toBe('committed');
    ids = await extIds();
  });

  /** The PUT /checks/:id body the desktop app makes from the stored check (lines but the bank line, in order). */
  async function checkBody(id: string, extra: Body = {}): Promise<Body> {
    const [t] = await db.select().from(transactions).where(eq(transactions.id, id));
    const lines = (await linesOf(id)).slice(0, -1).map((l) => ({
      accountId: l['account_id'], amount: new Decimal(l['debit'] as string).minus(l['credit'] as string).toFixed(2),
      ...(l['description'] ? { description: l['description'] } : {}),
      ...(l['item_id'] ? { itemId: l['item_id'], quantity: l['quantity'], unitPrice: l['unit_price'] } : {}),
    }));
    return {
      bankAccountId: ids.get('A-CHK'), contactId: t!.contactId ?? undefined, payeeNameOnCheck: 'Exp Vendor', txnDate: t!.txnDate,
      amount: new Decimal(t!.total!).toFixed(2), memo: t!.memo ?? undefined, lines, expectedUpdatedAt: t!.updatedAt, ...extra,
    };
  }

  it('PUT /checks/:id: a memo, payee name and printed memo edit keeps every line and balance; an amount or line edit is 409', async () => {
    const chk = ids.get('CHK1')!;
    const before = await linesOf(chk);
    const bal = await balances();
    const r = await call('PUT', `/checks/${chk}`, await checkBody(chk, { memo: 'Widgets, checked', printedMemo: 'Inv 77' }));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['check']).toMatchObject({ memo: 'Widgets, checked', printedMemo: 'Inv 77', payeeNameOnCheck: 'Exp Vendor', checkNumber: 2001, total: '15.0000' });
    expect(await linesOf(chk)).toEqual(before);
    expect(await balances()).toEqual(bal);

    // A check with an inventory part inside the freeze date answers as every such document does.
    const frozen = await call('PUT', `/checks/${chk}`, await checkBody(chk, { amount: '16.00' }));
    expect([frozen.status, frozen.json['error']?.['code']]).toEqual([409, 'INVENTORY_FROZEN_BEFORE']);
    expect(await linesOf(chk)).toEqual(before);

    const chk2 = ids.get('CHK2')!;
    const before2 = await linesOf(chk2);
    const body = await checkBody(chk2);
    for (const [name, b, changed] of [
      ['amount', { ...body, amount: '8.00', lines: [{ ...body['lines'][0], amount: '8.00' }] }, 'amount'],
      ['line account', { ...body, lines: [{ ...body['lines'][0], accountId: ids.get('A-REF') }] }, 'lines.0.accountId'],
      ['a line added', { ...body, amount: '7.00', lines: [{ ...body['lines'][0], amount: '6.00' }, { accountId: ids.get('A-REF'), amount: '1.00' }] }, 'lines'],
      ['bank account', { ...body, bankAccountId: ids.get('A-EXP') }, 'bankAccountId'],
      ['date', { ...body, txnDate: '2024-02-05' }, 'txnDate'],
      ['print later', { ...body, printLater: true }, 'printLater'],
    ] as Array<[string, Body, string]>) {
      const x = await call('PUT', `/checks/${chk2}`, b);
      expect([x.status, x.json['error']?.['code']], name).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);
      expect(x.json['error']['details']['changed'], name).toContain(changed);
    }
    expect(await linesOf(chk2)).toEqual(before2);
  });

  it('PUT /checks/:id: the imported duplicate number is kept; a new number is checked for duplicates', async () => {
    const chk2 = ids.get('CHK2')!;
    const same = await call('PUT', `/checks/${chk2}`, await checkBody(chk2, { checkNumber: 2001, memo: 'Same number' }));
    expect(same.status, JSON.stringify(same.json)).toBe(200);
    expect(same.json['check']).toMatchObject({ checkNumber: 2001, memo: 'Same number' });
    const fresh = await call('PUT', `/checks/${chk2}`, await checkBody(chk2, { checkNumber: 2002 }));
    expect(fresh.status, JSON.stringify(fresh.json)).toBe(200);
    expect(fresh.json['check']).toMatchObject({ checkNumber: 2002, printStatus: 'hand_written', txnNumber: '2002' });
    const dup = await call('PUT', `/checks/${chk2}`, await checkBody(chk2, { checkNumber: 2001 }));
    expect(dup.status, JSON.stringify(dup.json)).toBe(409);
    expect(dup.json['error']['code']).not.toBe('IMPORT_HISTORICAL_LOCKED');
  });

  it('PUT /transactions/:id expense: a card charge or check takes a memo and reference edit; a changed line or another type is 409', async () => {
    const cc = ids.get('CC1')!;
    const before = await linesOf(cc);
    const bal = await balances();
    const [t] = await db.select().from(transactions).where(eq(transactions.id, cc));
    const body = {
      txnType: 'expense', txnDate: '2024-02-02', contactId: ids.get('V1'), payFromAccountId: ids.get('A-CC'), memo: 'Paper, filed', txnNumber: 'DEBIT-1',
      lines: [{ expenseAccountId: ids.get('A-EXP'), amount: '12.34', description: 'Paper' }], expectedUpdatedAt: t!.updatedAt,
    };
    const r = await call('PUT', `/transactions/${cc}`, body);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['transaction']).toMatchObject({ memo: 'Paper, filed', txnNumber: 'DEBIT-1', total: '12.3400' });
    expect(await linesOf(cc)).toEqual(before);
    expect(await balances()).toEqual(bal);
    for (const [name, b, changed] of [
      ['amount', { ...body, lines: [{ ...body.lines[0], amount: '12.35' }] }, 'lines.0.amount'],
      ['pay from', { ...body, payFromAccountId: ids.get('A-CHK') }, 'payFromAccountId'],
      ['a line added', { ...body, lines: [...body.lines, { expenseAccountId: ids.get('A-REF'), amount: '0.01' }] }, 'lines'],
      ['description', { ...body, lines: [{ ...body.lines[0], description: 'Ink' }] }, 'lines.0.description'],
    ] as Array<[string, Body, string]>) {
      const { expectedUpdatedAt: _drop, ...rest } = b; // eslint-disable-line @typescript-eslint/no-unused-vars
      const x = await call('PUT', `/transactions/${cc}`, rest);
      expect([x.status, x.json['error']?.['code']], name).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);
      expect(x.json['error']['details']['changed'], name).toContain(changed);
    }
    // A check with a negative line and an item sent back through the expense route: the native rules would refuse it.
    const chk = ids.get('CHK1')!;
    const lines = (await linesOf(chk)).slice(0, -1).map((l) => ({
      expenseAccountId: l['account_id'], amount: new Decimal(l['debit'] as string).minus(l['credit'] as string).toFixed(2),
      ...(l['description'] ? { description: l['description'] } : {}),
      ...(l['item_id'] ? { itemId: l['item_id'], quantity: l['quantity'], unitPrice: l['unit_price'] } : {}),
    }));
    const ok = await call('PUT', `/transactions/${chk}`, { txnType: 'expense', txnDate: '2024-02-01', payFromAccountId: ids.get('A-CHK'), memo: 'Memo only', lines });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const [after] = await db.select().from(transactions).where(eq(transactions.id, chk));
    expect(after).toMatchObject({ memo: 'Memo only', isCheck: true, checkNumber: 2001, total: '15.0000' });
    // An imported journal entry sent as an expense is still refused.
    const je = await call('PUT', `/transactions/${ids.get('E0')}`, { txnType: 'expense', txnDate: '2024-01-02', payFromAccountId: ids.get('A-EQ'),
      lines: [{ expenseAccountId: ids.get('A-CHK'), amount: '1000.00' }] });
    expect([je.status, je.json['error']?.['code']]).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);
    expect(je.json['error']['details']['changed']).toContain('txnType');
  });
  it('PUT /checks/:id: a header tag of another tenant or company is 400 and nothing is written; a tag change is in the audit row', async () => {
    const chk2 = ids.get('CHK2')!;
    const [foreign] = await db.insert(tags).values({ tenantId: crypto.randomUUID(), name: 'Not ours' }).returning();
    const other = await h.secondCompany(c);
    const [otherCo] = await db.insert(tags).values({ tenantId: c.tenantId, companyId: other['X-Company-Id'], name: 'Other books' }).returning();
    const [shared] = await db.insert(tags).values({ tenantId: c.tenantId, name: 'Shared' }).returning();
    for (const [name, tag] of [['another tenant', foreign!.id], ['another company', otherCo!.id]] as Array<[string, string]>) {
      const r = await call('PUT', `/checks/${chk2}`, await checkBody(chk2, { memo: 'tagged', tagIds: [tag] }));
      expect([r.status, r.json['error']?.['code']], name).toEqual([400, 'VALIDATION_ERROR']);
      const [t] = await db.select({ memo: transactions.memo }).from(transactions).where(eq(transactions.id, chk2));
      expect(t!.memo, name).toBeNull();
      expect(await db.select().from(transactionTags).where(eq(transactionTags.transactionId, chk2)), name).toEqual([]);
    }
    const ok = await call('PUT', `/checks/${chk2}`, await checkBody(chk2, { memo: 'tagged', tagIds: [shared!.id] }));
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect((await db.select().from(transactionTags).where(eq(transactionTags.transactionId, chk2))).map((x) => x.tagId)).toEqual([shared!.id]);
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityId, chk2), eq(auditLog.action, 'update')));
    expect(audits.at(-1)).toMatchObject({
      beforeData: expect.objectContaining({ tagIds: [] }),
      afterData: expect.objectContaining({ tagIds: [shared!.id], memo: 'tagged', via: 'historical_header_edit' }),
    });
  });

  it('PUT /transactions/:id: another company is 404 before the line rules', async () => {
    const other = await h.secondCompany(c);
    const r = await h.request('PUT', `/api/v1/transactions/${ids.get('CC1')}`, c.token, {
      txnType: 'expense', txnDate: '2024-02-02', payFromAccountId: ids.get('A-CC'), lines: [{ expenseAccountId: ids.get('A-EXP'), amount: '-1.00' }],
    }, { 'Idempotency-Key': key(), ...other });
    expect(r.status, JSON.stringify(r.json)).toBe(404);
  });

  it('an imported check with part lines voids and deletes (each mirrors its lines and moves no stock); balances stay equal to the lines', async () => {
    const chk = ids.get('CHK1')!;
    const moves = async () => db.select({ id: inventoryMovements.id }).from(inventoryMovements)
      .where(and(eq(inventoryMovements.tenantId, c.tenantId), eq(inventoryMovements.transactionId, chk)));
    const gaps = async () => (await db.execute(sql`
      SELECT a.id FROM accounts a WHERE a.tenant_id = ${c.tenantId} AND a.balance <> COALESCE((SELECT SUM(jl.debit - jl.credit) FROM journal_lines jl
        JOIN transactions t ON t.id = jl.transaction_id WHERE jl.account_id = a.id AND t.status IN ('posted', 'void')), 0)`)).rows;
    const voided = await call('POST', `/transactions/${chk}/void`, { reason: 'Entered twice' });
    expect(voided.status, JSON.stringify(voided.json)).toBe(200);
    const [v] = await db.select({ status: transactions.status }).from(transactions).where(eq(transactions.id, chk));
    expect(v!.status).toBe('void');
    // Each account nets to zero on the voided check (its lines and their reversal), the part line included.
    const net = await db.execute(sql`SELECT account_id::text, SUM(debit - credit)::text AS net FROM journal_lines
      WHERE tenant_id = ${c.tenantId} AND transaction_id = ${chk} GROUP BY account_id HAVING SUM(debit - credit) <> 0`);
    expect(net.rows).toEqual([]);
    expect(await moves()).toEqual([]);
    expect(await gaps()).toEqual([]);
    const deleted = await call('DELETE', `/transactions/${chk}`);
    expect(deleted.status, JSON.stringify(deleted.json)).toBe(200);
    const [d] = await db.select({ status: transactions.status }).from(transactions).where(eq(transactions.id, chk));
    expect(d!.status).toBe('deleted');
    expect(await moves()).toEqual([]);
    expect(await gaps()).toEqual([]);
  });
});
