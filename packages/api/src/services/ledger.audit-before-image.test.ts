// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// The audit trail keeps a FULL before-image of a transaction on update and
// void: the header and every journal line as they stood before the change.
// An update deletes and re-inserts the lines, so without the lines in the
// before-image the old amounts and accounts were lost from the trail.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq, and, asc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, accounts, companies, auditLog, transactions, journalLines, reconciliations, reconciliationLines } from '../db/schema/index.js';
import * as ledger from './ledger.service.js';
import * as accountsService from './accounts.service.js';
import { hashClosingPassword } from './closing-password.service.js';
import { runWithLockContext } from './lock-context.js';

let tenantId = '';
let bankId = '';
let expenseId = '';
let otherExpenseId = '';

beforeEach(async () => {
  const [t] = await db.insert(tenants).values({ name: 'Audit Image', slug: 'audit-image-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) }).returning();
  tenantId = t!.id;
  bankId = (await accountsService.create(tenantId, { name: 'Checking', accountType: 'asset', detailType: 'bank', accountNumber: '1010' })).id;
  expenseId = (await accountsService.create(tenantId, { name: 'Supplies', accountType: 'expense', accountNumber: '6000' })).id;
  otherExpenseId = (await accountsService.create(tenantId, { name: 'Postage', accountType: 'expense', accountNumber: '6100' })).id;
});

afterEach(async () => {
  const recs = await db.select({ id: reconciliations.id }).from(reconciliations).where(eq(reconciliations.tenantId, tenantId));
  for (const r of recs) await db.delete(reconciliationLines).where(eq(reconciliationLines.reconciliationId, r.id));
  await db.delete(reconciliations).where(eq(reconciliations.tenantId, tenantId));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

function decode(v: unknown): any {
  return typeof v === 'string' ? JSON.parse(v) : v;
}

async function lastRow(action: 'update' | 'void', txnId: string) {
  const rows = await db.select().from(auditLog)
    .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityId, txnId), eq(auditLog.action, action),
      eq(auditLog.entityType, 'transaction')))
    .orderBy(asc(auditLog.createdAt), asc(auditLog.id));
  const row = rows[rows.length - 1]!;
  return { before: decode(row.beforeData), after: decode(row.afterData) };
}

async function lastAudit(action: 'update' | 'void', txnId: string) {
  return (await lastRow(action, txnId)).before;
}

const expense = (amount: string, account = expenseId, date = '2026-03-02') => ({
  txnType: 'expense' as const, txnDate: date, memo: 'paper',
  lines: [
    { accountId: account, debit: amount, credit: '0' },
    { accountId: bankId, debit: '0', credit: amount },
  ],
});

describe('audit before-image with lines', () => {
  it('update records the header and the original lines', async () => {
    const txn = await ledger.postTransaction(tenantId, expense('40.12'));
    await ledger.updateTransaction(tenantId, txn.id, expense('55.0000', otherExpenseId, '2026-03-05'));

    const before = await lastAudit('update', txn.id);
    expect(before.txnDate).toBe('2026-03-02');
    expect(before.memo).toBe('paper');
    const lines = (before.lines as any[]).map((l) => [l.accountId, l.debit, l.credit]).sort();
    expect(lines).toEqual([
      [bankId, '0.0000', '40.1200'],
      [expenseId, '40.1200', '0.0000'],
    ].sort());
  });

  it('a reconciled partial edit records the original lines too', async () => {
    const txn = await ledger.postTransaction(tenantId, expense('12.0000'));
    const bankLine = txn.lines.find((l) => l.accountId === bankId)!;
    const [rec] = await db.insert(reconciliations).values({
      tenantId, accountId: bankId, statementDate: '2026-03-31',
      statementEndingBalance: '-12', beginningBalance: '0', status: 'complete',
    }).returning();
    await db.insert(reconciliationLines).values({ reconciliationId: rec!.id, journalLineId: bankLine.id, isCleared: true });

    await ledger.updateTransaction(tenantId, txn.id, expense('12.0000', otherExpenseId));
    const before = await lastAudit('update', txn.id);
    expect((before.lines as any[]).map((l) => l.accountId).sort()).toEqual([bankId, expenseId].sort());
  });

  it('void records the header and the lines before the reversal', async () => {
    const txn = await ledger.postTransaction(tenantId, expense('7.5000'));
    await ledger.voidTransaction(tenantId, txn.id, 'duplicate');

    const before = await lastAudit('void', txn.id);
    expect(before.status).toBe('posted');
    expect(before.lines).toHaveLength(2);
    expect((before.lines as any[]).every((l) => l.isVoidReversal === false)).toBe(true);
    expect((before.lines as any[]).map((l) => l.debit).sort()).toEqual(['0.0000', '7.5000']);
  });
});

// U-347 (ClientLedger P39 review S1): every edit row carries the new values
// too, in the same stored shape as its before-image (header plus lines).
describe('audit after-image of an edit', () => {
  const lineTriples = (lines: any[]) => lines.map((l) => [l.accountId, l.debit, l.credit]).sort();

  async function reconcileBankLine(txn: Awaited<ReturnType<typeof ledger.postTransaction>>, amount: string) {
    const bankLine = txn.lines.find((l) => l.accountId === bankId)!;
    const [rec] = await db.insert(reconciliations).values({
      tenantId, accountId: bankId, statementDate: '2026-03-31',
      statementEndingBalance: '-' + amount, beginningBalance: '0', status: 'complete',
    }).returning();
    await db.insert(reconciliationLines).values({ reconciliationId: rec!.id, journalLineId: bankLine.id, isCleared: true });
  }

  it('an ordinary memo-only edit records the new memo and the stored lines', async () => {
    const txn = await ledger.postTransaction(tenantId, expense('40.12'));
    await ledger.updateTransaction(tenantId, txn.id, { ...expense('40.12'), memo: 'toner' });

    const { before, after } = await lastRow('update', txn.id);
    expect(before.memo).toBe('paper');
    expect(after.memo).toBe('toner');
    expect(after.txnDate).toBe('2026-03-02');
    // Stored shape, as the before-image: line ids and four-decimal amounts.
    expect((after.lines as any[]).every((l) => typeof l.id === 'string')).toBe(true);
    expect(lineTriples(after.lines)).toEqual(lineTriples(before.lines));
  });

  it('an ordinary category change records the new account', async () => {
    const txn = await ledger.postTransaction(tenantId, expense('40.12'));
    await ledger.updateTransaction(tenantId, txn.id, expense('40.12', otherExpenseId));

    const { before, after } = await lastRow('update', txn.id);
    expect((before.lines as any[]).map((l) => l.accountId).sort()).toEqual([bankId, expenseId].sort());
    expect(lineTriples(after.lines)).toEqual([
      [bankId, '0.0000', '40.1200'],
      [otherExpenseId, '40.1200', '0.0000'],
    ].sort());
  });

  it('a reconciled memo-only edit records the new memo', async () => {
    const txn = await ledger.postTransaction(tenantId, expense('89.99'));
    await reconcileBankLine(txn, '89.99');
    await ledger.updateTransaction(tenantId, txn.id, { ...expense('89.99'), memo: 'toner' });

    const { before, after } = await lastRow('update', txn.id);
    expect(after.reconciledPartialEdit).toBe(true);
    expect(before.memo).toBe('paper');
    expect(after.memo).toBe('toner');
    expect(lineTriples(after.lines)).toEqual(lineTriples(before.lines));
  });

  it('a reconciled category change records the new account and keeps the cleared line', async () => {
    const txn = await ledger.postTransaction(tenantId, expense('89.99'));
    const bankLineId = txn.lines.find((l) => l.accountId === bankId)!.id;
    await reconcileBankLine(txn, '89.99');
    await ledger.updateTransaction(tenantId, txn.id, expense('89.99', otherExpenseId));

    const { before, after } = await lastRow('update', txn.id);
    expect(after.reconciledPartialEdit).toBe(true);
    expect((before.lines as any[]).map((l) => l.accountId).sort()).toEqual([bankId, expenseId].sort());
    expect(lineTriples(after.lines)).toEqual([
      [bankId, '0.0000', '89.9900'],
      [otherExpenseId, '89.9900', '0.0000'],
    ].sort());
    expect((after.lines as any[]).some((l) => l.id === bankLineId)).toBe(true);
  });

  it('a closed-period edit with the closing-date password records the new values', async () => {
    await db.insert(companies).values({
      tenantId, businessName: 'Closed Co', lockDate: '2026-03-31',
      closingPasswordHash: await hashClosingPassword('closing-pass-123'),
    });
    const txn = await runWithLockContext({ closingPassword: 'closing-pass-123' },
      () => ledger.postTransaction(tenantId, expense('89.99')));
    await reconcileBankLine(txn, '89.99');
    await runWithLockContext({ closingPassword: 'closing-pass-123' },
      () => ledger.updateTransaction(tenantId, txn.id, { ...expense('89.99', otherExpenseId), memo: 'toner' }));

    const { after } = await lastRow('update', txn.id);
    expect(after.memo).toBe('toner');
    expect((after.lines as any[]).map((l) => l.accountId)).toContain(otherExpenseId);
    expect((after.lines as any[]).map((l) => l.accountId)).not.toContain(expenseId);
  });

  it('a bulk recategorize records the old account as well as the new one', async () => {
    const txn = await ledger.postTransaction(tenantId, expense('40.12'));
    const expenseLineId = txn.lines.find((l) => l.accountId === expenseId)!.id;
    const res = await ledger.bulkUpdateTransactions(tenantId, { txnIds: [txn.id], setCategoryAccountId: otherExpenseId });
    expect(res.updated).toBe(1);

    const { before, after } = await lastRow('update', txn.id);
    expect(after.bulk).toBe(true);
    expect(after.categoryAccountId).toBe(otherExpenseId);
    expect(before.txnDate).toBe('2026-03-02');
    expect(before.lines).toEqual([{ lineId: expenseLineId, accountId: expenseId, tagId: null }]);
    expect(after.lines).toEqual([{ lineId: expenseLineId, accountId: otherExpenseId, tagId: null }]);
  });

  it('void records the new status', async () => {
    const txn = await ledger.postTransaction(tenantId, expense('7.5000'));
    await ledger.voidTransaction(tenantId, txn.id, 'duplicate');
    const { after } = await lastRow('void', txn.id);
    expect(after.status).toBe('void');
    expect(after.reason).toBe('duplicate');
  });
});
