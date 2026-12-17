// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-351 (imports-transactions-cash-v1; ClientLedger P51.1 E1): checks, card
// charges, deposits and transfers from a spreadsheet documents file post
// through the check, expense, deposit and transfer services in the batch
// transaction, exactly. Duplicates of live entries are listed at upload and
// skipped with skipDuplicates; numbered checks keep their number and undo
// gives the bank account's check counter back; unknown payees are listed and
// created only with createPayees; the closing-date password and Simple Mode
// rules hold.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import { and, eq, sql } from 'drizzle-orm';
import { SIMPLE_MODE_KINDS, SIMPLE_MODE_RESTRICTED } from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, companies, contacts, journalLines, tags, transactions } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import * as importsService from '../services/imports/imports.service.js';
import * as batchService from '../services/imports/import-batch.service.js';
import { createCheck } from '../services/check.service.js';
import { createDeposit } from '../services/deposit.service.js';
import { createBill } from '../services/bill.service.js';
import { hashClosingPassword } from '../services/closing-password.service.js';
import { registerSimpleModePolicy, _resetSimpleModePolicyForTests } from '../services/simple-mode/policy.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports, batchRow, companySnapshot } from './imports-batch.test-support.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;

const h = new Harness();
let c: Co;
/** Account names as the file gives them, and their ids. */
let n: { checking: string; savings: string; card: string; expense: string; income: string; clearing: string };
let id: { checking: string; savings: string; card: string; expense: string; income: string };

const HEADER = ['group_id', 'type', 'date', 'number', 'name', 'due_date', 'memo', 'bank_account',
  'line_account', 'line_item', 'line_description', 'line_amount', 'line_debit', 'line_credit', 'line_tag'];
type Cells = Partial<Record<string, string>>;

beforeEach(async () => {
  h.extraCleanup = [cleanImports];
  await h.start([['/api/v1/imports', importsRouter]]);
  c = await h.company();
  const acct = async (aid: string) => (await db.select().from(accounts).where(eq(accounts.id, aid)))[0]!;
  const [savings] = await db.insert(accounts).values({ tenantId: c.tenantId, companyId: c.companyId, name: 'Savings U351', accountType: 'asset', detailType: 'savings' }).returning();
  const [card] = await db.insert(accounts).values({ tenantId: c.tenantId, companyId: c.companyId, name: 'Visa U351', accountType: 'liability', detailType: 'credit_card' }).returning();
  const checking = await acct(c.roles['checking']!);
  const expense = await acct(c.roles['expense']!);
  const income = await acct(c.roles['income']!);
  const clearing = await acct(c.roles['payments_clearing']!);
  n = { checking: checking.name, savings: savings!.name, card: card!.name, expense: expense.name, income: income.name, clearing: clearing.name };
  id = { checking: checking.id, savings: savings!.id, card: card!.id, expense: expense.id, income: income.id };
  await db.insert(contacts).values({ tenantId: c.tenantId, companyId: c.companyId, contactType: 'vendor', displayName: 'Cedar Supply' });
  await db.insert(tags).values({ tenantId: c.tenantId, companyId: c.companyId, name: 'North Barn' });
});
afterEach(async () => { _resetSimpleModePolicyForTests(); await h.stop(); });

const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
const csv = (rows: Cells[]) => `${HEADER.join(',')}\r\n${rows.map((r) => HEADER.map((k) => cell(r[k] ?? '')).join(',')).join('\r\n')}\r\n`;

const chk = (o: Cells = {}): Cells => ({ type: 'check', date: '2026-09-02', bank_account: n.checking, line_account: n.expense, line_amount: '42.10', ...o });
const dep = (o: Cells = {}): Cells => ({ type: 'deposit', date: '2026-09-03', bank_account: n.checking, line_account: n.income, line_amount: '1250.00', ...o });
const xfer = (o: Cells = {}): Cells => ({ type: 'transfer', date: '2026-09-04', bank_account: n.checking, line_account: n.savings, line_amount: '500.00', ...o });

/** A numbered check, an unnumbered check, a card charge, a split check, a deposit and a transfer. */
function goodRows(): Cells[] {
  return [
    chk({ number: '2001', name: 'Cedar Supply', memo: 'Feed', line_description: 'Hay', line_tag: 'North Barn' }),
    chk({ line_amount: '19.99' }),
    chk({ type: 'card charge', bank_account: n.card, number: '7781', line_amount: '63.47' }),
    chk({ group_id: 'S', number: '2002', name: 'Cedar Supply', line_amount: '10.05' }),
    { group_id: 'S', line_account: n.expense, line_amount: '0.95', line_description: 'Stamps' },
    dep({ name: 'Bluestem Veterinary Clinic', memo: 'Herd check' }),
    xfer({ memo: 'Move' }),
  ];
}

async function upload(text: string) {
  return await importsService.createSession({
    tenantId: c.tenantId, companyId: c.companyId, userId: c.userId,
    file: { originalname: 'cash.csv', buffer: Buffer.from(text, 'utf8') },
    kind: 'transactions', sourceSystem: 'generic', options: {} as never, role: 'post',
  });
}

const post = (p: string, body: unknown, token = c.token) => h.request('POST', `/api/v1/imports${p}`, token, body, { 'Idempotency-Key': key() });

async function batchOf(sessionId: string, options: Record<string, unknown> = {}) {
  const r = await h.request('POST', '/api/v1/imports/batches', c.token, { sourceSystem: 'generic', kind: 'transactions', sessionIds: [sessionId], options });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return String(r.json['batch'].id);
}

async function run(p: string, body: Record<string, unknown> = { backupRef: 'before-import.clb' }) {
  const r = await post(p, body);
  if (r.status === 202) await batchService.__batchJobs.last;
  return r;
}

async function commitFile(text: string, options: Record<string, unknown> = {}, body: Record<string, unknown> = {}) {
  const s = await upload(text);
  expect(s.validationErrors, JSON.stringify(s.validationErrors)).toEqual([]);
  const bid = await batchOf(s.session.id, options);
  const r = await run(`/batches/${bid}/commit`, { backupRef: 'before-import.clb', ...body });
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  return { id: bid, sessionId: s.session.id, upload: s };
}

const batchTxns = (batchId: string) => db.select().from(transactions)
  .where(and(eq(transactions.tenantId, c.tenantId), eq(transactions.importBatchId, batchId)));
const linesOf = async (txnId: string) => (await db.select().from(journalLines).where(eq(journalLines.transactionId, txnId)))
  .map((l) => [l.accountId, String(l.debit), String(l.credit)]).sort();
const counter = async (acct: string) => {
  const r = await db.execute(sql`SELECT check_settings->'nextCheckNumbers'->>${acct} AS v FROM companies WHERE id = ${c.companyId}`);
  return (r.rows[0] as { v: string | null }).v;
};
const failed = async (bid: string) => {
  const g = await h.request('GET', `/api/v1/imports/batches/${bid}`, c.token);
  expect(g.json['batch'].status).toBe('failed');
  return g.json['error'];
};

describe('U-351 cash rows: upload', () => {
  it('advertises imports-transactions-cash-v1', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-transactions-cash-v1');
  });

  it('preview counts the kinds and lists no duplicates or new payees for a clean file', async () => {
    const s = await upload(csv(goodRows()));
    expect(s.validationErrors).toEqual([]);
    expect(s.preview).toMatchObject({ totalRows: 7, documentCount: 6, documents: { check: 4, deposit: 1, transfer: 1 }, duplicates: [], newPayees: [] });
  });

  it('row errors: account kinds, deposit to clearing, used and repeated check numbers, unknown bank account', async () => {
    await createCheck(c.tenantId, {
      bankAccountId: id.checking, payeeNameOnCheck: 'Cedar Supply', txnDate: '2026-08-01', amount: '5.00', printLater: false, checkNumber: 3001,
      lines: [{ accountId: id.expense, amount: '5.00' }],
    } as never, c.userId, c.companyId);
    const s = await upload(csv([
      dep({ bank_account: n.card }),
      chk({ bank_account: n.expense }),
      xfer({ line_account: n.checking }),
      xfer({ line_account: n.expense }),
      dep({ line_account: n.clearing }),
      chk({ number: '3001', name: 'Cedar Supply', line_amount: '6.00' }),
      chk({ number: '3002', name: 'Cedar Supply' }),
      chk({ number: '3002', name: 'Cedar Supply', date: '2026-09-05' }),
      chk({ bank_account: 'No Such Bank' }),
      chk({ number: '3003', date: '2026-09-06' }),
    ]));
    expect(s.validationErrors.map((e) => [e.rowNumber, e.field, e.code])).toEqual([
      [2, 'bank_account', 'IMPORT_ACCOUNT_KIND'],
      [3, 'bank_account', 'IMPORT_ACCOUNT_KIND'],
      [4, 'line_account', 'IMPORT_ACCOUNT_KIND'],
      [5, 'line_account', 'IMPORT_ACCOUNT_KIND'],
      [6, 'line_account', 'IMPORT_FIELD_NOT_ALLOWED'],
      [7, 'number', 'IMPORT_CHECK_NUMBER_USED'],
      [9, 'number', 'IMPORT_CHECK_NUMBER_USED'],
      [10, 'bank_account', 'IMPORT_UNKNOWN_REF'],
      [11, 'name', 'IMPORT_MISSING_FIELD'],
    ]);
    // Blocking: the commit is refused before the 202.
    const bid = await batchOf(s.session.id);
    const r = await post(`/batches/${bid}/commit`, { backupRef: 'x.clb' });
    expect([r.status, r.json['error'].code]).toEqual([409, 'IMPORT_HAS_ERRORS']);
  });
});

describe('U-351 cash rows: commit and undo', () => {
  it('posts each kind exactly; a numbered check keeps its number, others get none; undo restores everything and the check counter', async () => {
    const before = await companySnapshot(c);
    const counterBefore = await counter(id.checking);
    const { id: bid, sessionId } = await commitFile(csv(goodRows()));
    const b = await batchRow(bid);
    expect(b.status).toBe('committed');
    expect((b.result as Body).sessions[sessionId]).toEqual({ created: 6, skipped: 0, documents: { check: 4, deposit: 1, transfer: 1 } });
    const docs = await batchTxns(bid);
    expect(docs).toHaveLength(6);
    expect(docs.every((d) => d.source === 'import_transactions')).toBe(true);
    const vendor = (await db.select().from(contacts).where(and(eq(contacts.tenantId, c.tenantId), eq(contacts.displayName, 'Cedar Supply'))))[0]!;

    const by = (pred: (t: typeof docs[number]) => boolean) => docs.find(pred)!;
    const numbered = by((t) => t.checkNumber === 2001);
    expect(numbered).toMatchObject({ txnType: 'expense', isCheck: true, contactId: vendor.id, memo: 'Feed', txnDate: '2026-09-02', payeeNameOnCheck: 'Cedar Supply' });
    expect(await linesOf(numbered.id)).toEqual([[id.checking, '0.0000', '42.1000'], [id.expense, '42.1000', '0.0000']].sort());
    const [tagged] = await db.select().from(journalLines).where(and(eq(journalLines.transactionId, numbered.id), eq(journalLines.accountId, id.expense)));
    expect(tagged!.tagId).toBeTruthy();
    const split = by((t) => t.checkNumber === 2002);
    expect(String(split.total)).toBe('11.0000');
    const plain = by((t) => String(t.total) === '19.9900');
    expect([plain.txnType, plain.checkNumber, plain.txnNumber ?? null]).toEqual(['expense', null, null]);
    const charge = by((t) => String(t.total) === '63.4700');
    expect([charge.txnType, charge.checkNumber, charge.txnNumber]).toEqual(['expense', null, '7781']);
    expect(await linesOf(charge.id)).toEqual([[id.card, '0.0000', '63.4700'], [id.expense, '63.4700', '0.0000']].sort());
    const deposit = by((t) => t.txnType === 'deposit');
    expect(String(deposit.total)).toBe('1250.0000');
    expect(await linesOf(deposit.id)).toEqual([[id.checking, '1250.0000', '0.0000'], [id.income, '0.0000', '1250.0000']].sort());
    const [depLine] = await db.select().from(journalLines).where(and(eq(journalLines.transactionId, deposit.id), eq(journalLines.accountId, id.income)));
    expect(depLine!.contactId).toBe(c.customer);
    const transfer = by((t) => t.txnType === 'transfer');
    expect(await linesOf(transfer.id)).toEqual([[id.checking, '0.0000', '500.0000'], [id.savings, '500.0000', '0.0000']].sort());

    // The counter moved past 2002; undo gives it back (the key was absent: it goes again).
    expect(await counter(id.checking)).toBe('2003');
    expect((b.priorValues as Body).counters.checks[id.checking]).toEqual({ before: counterBefore === null ? null : Number(counterBefore), after: 2003 });
    const u = await run(`/batches/${bid}/undo`, { backupRef: 'before-undo.clb' });
    expect(u.status, JSON.stringify(u.json)).toBe(202);
    expect((await batchRow(bid)).status).toBe('undone');
    expect(await counter(id.checking)).toBe(counterBefore);
    expect(await companySnapshot(c)).toEqual(before);
  });

  it('undo leaves a check counter that moved since alone', async () => {
    await db.execute(sql`UPDATE companies SET check_settings = jsonb_set(check_settings, '{nextCheckNumbers}', jsonb_build_object(${id.checking}::text, 1500)) WHERE id = ${c.companyId}`);
    const { id: bid } = await commitFile(csv([chk({ number: '2001', name: 'Cedar Supply' })]));
    expect(await counter(id.checking)).toBe('2002');
    await createCheck(c.tenantId, {
      bankAccountId: id.checking, payeeNameOnCheck: 'Cedar Supply', txnDate: '2026-09-10', amount: '1.00', printLater: false,
      lines: [{ accountId: id.expense, amount: '1.00' }],
    } as never, c.userId, c.companyId);
    expect(await counter(id.checking)).toBe('2003');
    expect((await run(`/batches/${bid}/undo`, { backupRef: 'u.clb' })).status).toBe(202);
    expect((await batchRow(bid)).status).toBe('undone');
    expect(await counter(id.checking)).toBe('2003');
  });

  it('a numbered check whose number was taken after the upload fails the commit (IMPORT_CHECK_NUMBER_USED), nothing posts', async () => {
    const before = await companySnapshot(c);
    const s = await upload(csv([dep(), chk({ number: '4001', name: 'Cedar Supply' })]));
    expect(s.validationErrors).toEqual([]);
    const other = await createCheck(c.tenantId, {
      bankAccountId: id.checking, payeeNameOnCheck: 'Cedar Supply', txnDate: '2026-07-01', amount: '9.00', printLater: false, checkNumber: 4001,
      lines: [{ accountId: id.expense, amount: '9.00' }],
    } as never, c.userId, c.companyId);
    const bid = await batchOf(s.session.id);
    expect((await run(`/batches/${bid}/commit`)).status).toBe(202);
    expect(await failed(bid)).toMatchObject({ code: 'IMPORT_CHECK_NUMBER_USED', rowNumber: 3, field: 'number' });
    expect(await batchTxns(bid)).toHaveLength(0);
    await db.delete(journalLines).where(eq(journalLines.transactionId, other.id));
    await db.delete(transactions).where(eq(transactions.id, other.id));
    expect((await companySnapshot(c))['transactions']).toEqual(before['transactions']);
  });

  it('423 without the closing-date password on a cash row; posts with it', async () => {
    await db.update(companies).set({
      lockDate: '2026-09-02', lockDateSetAt: new Date(), lockDateSetBy: c.userId, closingPasswordHash: await hashClosingPassword('Closing-Pass-1'),
    }).where(eq(companies.id, c.companyId));
    const s = await upload(csv([chk(), dep()]));
    expect(s.validationErrors).toEqual([]);
    const bid = await batchOf(s.session.id);
    const none = await post(`/batches/${bid}/commit`, { backupRef: 'x.clb' });
    expect([none.status, none.json['error'].code]).toEqual([423, 'TB_PERIOD_LOCKED']);
    const wrong = await post(`/batches/${bid}/commit`, { backupRef: 'x.clb', closingPassword: 'nope' });
    expect([wrong.status, wrong.json['error'].code]).toEqual([403, 'CLOSING_PASSWORD_INVALID']);
    expect(await batchTxns(bid)).toHaveLength(0);
    const ok = await run(`/batches/${bid}/commit`, { backupRef: 'x.clb', closingPassword: 'Closing-Pass-1' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(202);
    expect((await batchRow(bid)).status).toBe('committed');
    expect(await batchTxns(bid)).toHaveLength(2);
  });

  it('Simple Mode: an exempt owner imports cash rows; a restricted bookkeeper is refused', async () => {
    registerSimpleModePolicy({ exempt: ['owner'], blocked: [...SIMPLE_MODE_KINDS], edits: 'block', reports: null });
    await db.update(companies).set({ simpleMode: true }).where(eq(companies.id, c.companyId));
    const { id: bid } = await commitFile(csv([chk(), dep(), xfer()]));
    expect((await batchRow(bid)).status).toBe('committed');
    const staff = await h.staffToken(c, { bulk_import: 'full' });
    const s = await upload(csv([chk({ date: '2026-09-20' })]));
    const r = await h.request('POST', '/api/v1/imports/batches', staff, { sourceSystem: 'generic', kind: 'transactions', sessionIds: [s.session.id] });
    expect([r.status, r.json['error']?.code], JSON.stringify(r.json)).toEqual([403, SIMPLE_MODE_RESTRICTED]);
  });
});

describe('U-351 cash rows: duplicates', () => {
  it('lists a live entry at upload; skipDuplicates skips it and one added after the upload', async () => {
    await createDeposit(c.tenantId, {
      txnDate: '2026-09-03', depositToAccountId: id.checking, strictAmounts: true, lines: [{ accountId: id.income, amount: '1250.00' }],
    } as never, c.userId, c.companyId);
    const rows = [dep(), dep(), chk({ number: '5001', name: 'Cedar Supply' }), xfer()];
    const s = await upload(csv(rows));
    expect(s.validationErrors).toEqual([]);
    // One entry matches one row only: the second identical deposit row is new.
    expect((s.preview as Body).duplicates.map((d: Body) => d.rowNumber)).toEqual([2]);
    // After the upload: the same numbered check is written by hand.
    await createCheck(c.tenantId, {
      bankAccountId: id.checking, payeeNameOnCheck: 'Cedar Supply', txnDate: '2026-09-02', amount: '42.10', printLater: false, checkNumber: 5001,
      lines: [{ accountId: id.expense, amount: '42.10' }],
    } as never, c.userId, c.companyId);
    const g = await h.request('GET', `/api/v1/imports/${s.session.id}`, c.token);
    expect(g.json['preview'].duplicates.map((d: Body) => d.rowNumber)).toEqual([2, 4]);
    const bid = await batchOf(s.session.id, { skipDuplicates: true });
    expect((await run(`/batches/${bid}/commit`)).status).toBe(202);
    const b = await batchRow(bid);
    expect(b.status).toBe('committed');
    expect((b.result as Body).sessions[s.session.id]).toMatchObject({ created: 2, skipped: 2, skippedRows: [2, 4], documents: { deposit: 1, transfer: 1 } });
  });

  it('without skipDuplicates a duplicate posts, except a numbered check whose number is used', async () => {
    await createDeposit(c.tenantId, {
      txnDate: '2026-09-03', depositToAccountId: id.checking, strictAmounts: true, lines: [{ accountId: id.income, amount: '1250.00' }],
    } as never, c.userId, c.companyId);
    const { id: bid } = await commitFile(csv([dep()]));
    expect(await batchTxns(bid)).toHaveLength(1);

    await createCheck(c.tenantId, {
      bankAccountId: id.checking, payeeNameOnCheck: 'Cedar Supply', txnDate: '2026-09-02', amount: '42.10', printLater: false, checkNumber: 6001,
      lines: [{ accountId: id.expense, amount: '42.10' }],
    } as never, c.userId, c.companyId);
    const s = await upload(csv([chk({ number: '6001', name: 'Cedar Supply' })]));
    // A duplicate, not an upload error: the owner chooses at commit.
    expect(s.validationErrors).toEqual([]);
    expect((s.preview as Body).duplicates).toHaveLength(1);
    const bid2 = await batchOf(s.session.id);
    expect((await run(`/batches/${bid2}/commit`)).status).toBe(202);
    expect(await failed(bid2)).toMatchObject({ code: 'IMPORT_CHECK_NUMBER_USED', rowNumber: 2 });
  });

  it('skipDuplicates is a strict batch option', async () => {
    const s = await upload(csv([dep()]));
    const r = await h.request('POST', '/api/v1/imports/batches', c.token, { sourceSystem: 'generic', kind: 'transactions', sessionIds: [s.session.id], options: { skipDuplicates: 'yes' } });
    expect(r.status).toBe(400);
  });
});

describe('U-351 cash rows: new payees', () => {
  const rows = () => [
    chk({ number: '7001', name: 'Juniper Fuel' }),
    dep({ name: 'Owl Creek Farm' }),
    dep({ name: 'juniper  fuel', date: '2026-09-08' }),
  ];

  it('are listed at upload; without createPayees the commit fails IMPORT_UNKNOWN_REF and posts nothing', async () => {
    const before = await companySnapshot(c);
    const s = await upload(csv(rows()));
    expect(s.validationErrors).toEqual([]);
    expect((s.preview as Body).newPayees).toEqual([
      { name: 'Juniper Fuel', contactType: 'vendor', rows: [2, 4] },
      { name: 'Owl Creek Farm', contactType: 'customer', rows: [3] },
    ]);
    const bid = await batchOf(s.session.id);
    expect((await run(`/batches/${bid}/commit`)).status).toBe(202);
    const e = await failed(bid);
    expect(e).toMatchObject({ code: 'IMPORT_UNKNOWN_REF', rowNumber: 2, field: 'name', details: { refCount: 3 } });
    expect(JSON.stringify(e)).not.toMatch(/Juniper|Owl/);
    expect(await companySnapshot(c)).toEqual(before);
    // An invoice's unknown customer stays an upload row problem (U-268 unchanged).
    const inv = await upload(csv([{ type: 'invoice', date: '2026-09-01', name: 'Nobody Ltd', line_account: n.income, line_amount: '5.00' }]));
    expect(inv.validationErrors.map((x) => [x.field, x.code])).toEqual([['name', 'IMPORT_UNKNOWN_REF']]);
  });

  it('createPayees makes them in the commit (vendor for a check, customer for a deposit; one per name); undo deletes the unused ones and keeps a used one', async () => {
    const before = await companySnapshot(c);
    const { id: bid, sessionId } = await commitFile(csv(rows()), {}, { createPayees: true });
    const b = await batchRow(bid);
    expect(b.status).toBe('committed');
    expect((b.result as Body).sessions[sessionId]).toMatchObject({ created: 3, payeesCreated: 2 });
    const made = await db.select().from(contacts).where(and(eq(contacts.tenantId, c.tenantId), eq(contacts.importBatchId, bid)));
    expect(made.map((x) => [x.displayName, x.contactType]).sort()).toEqual([['Juniper Fuel', 'vendor'], ['Owl Creek Farm', 'customer']]);
    const fuel = made.find((x) => x.displayName === 'Juniper Fuel')!;
    const docs = await batchTxns(bid);
    expect(docs.find((d) => d.checkNumber === 7001)!.contactId).toBe(fuel.id);
    // The deposit naming the vendor uses it (any single contact of that name).
    const depLines = await db.select().from(journalLines).where(and(eq(journalLines.tenantId, c.tenantId), eq(journalLines.contactId, fuel.id)));
    expect(depLines.length).toBeGreaterThanOrEqual(1);

    // A bill to the new vendor, outside the import: the vendor stays after undo; the customer goes.
    const bill = await createBill(c.tenantId, {
      contactId: fuel.id, txnDate: '2026-09-15', lines: [{ accountId: id.expense, amount: '3.00' }],
    } as never, c.userId, c.companyId);
    const u = await run(`/batches/${bid}/undo`, { backupRef: 'u.clb' });
    expect(u.status, JSON.stringify(u.json)).toBe(202);
    expect((await batchRow(bid)).status, JSON.stringify((await batchRow(bid)).error)).toBe('undone');
    const left = await db.select().from(contacts).where(and(eq(contacts.tenantId, c.tenantId)));
    expect(left.find((x) => x.displayName === 'Owl Creek Farm')).toBeUndefined();
    expect(left.find((x) => x.id === fuel.id)).toMatchObject({ importBatchId: null });
    expect(await batchTxns(bid)).toHaveLength(0);
    // Without the bill, the books are as before the import plus the kept vendor.
    await db.delete(journalLines).where(eq(journalLines.transactionId, bill.id));
    await db.delete(transactions).where(eq(transactions.id, bill.id));
    await db.delete(contacts).where(eq(contacts.id, fuel.id));
    const after = await companySnapshot(c);
    expect([after['transactions'], after['contacts'], after['lines']]).toEqual([before['transactions'], before['contacts'], before['lines']]);
  });
});
