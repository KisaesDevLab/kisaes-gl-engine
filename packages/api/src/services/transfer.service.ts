// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { CreateTransferInput } from '@kis-books/shared';
import { and, asc, eq } from 'drizzle-orm';
import { db, type Tx } from '../db/index.js';
import { transactionWithRetry } from '../db/transaction.js';
import { journalLines, transactions } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import * as ledger from './ledger.service.js';
import * as historicalEdit from './imports/historical-edit.js';

export function buildTransferPayload(input: CreateTransferInput) {
  return {
    txnType: 'transfer' as const,
    txnDate: input.txnDate,
    memo: input.memo,
    total: input.amount,
    lines: [
      { accountId: input.toAccountId, debit: input.amount, credit: '0' },
      { accountId: input.fromAccountId, debit: '0', credit: input.amount },
    ],
  };
}

/** `outerTx` (templates, U-62): post inside the caller's transaction. */
export async function createTransfer(
  tenantId: string, input: CreateTransferInput, userId?: string, companyId?: string, outerTx?: Tx,
) {
  return ledger.postTransaction(tenantId, buildTransferPayload(input), userId, companyId, outerTx);
}

export async function updateTransfer(tenantId: string, txnId: string, input: CreateTransferInput, userId?: string, companyId?: string) {
  // A history import's transfer (imports-historical-typed-v2): header only. Any other goes to the ledger edit as before.
  const [existing] = await db.select({ source: transactions.source, status: transactions.status }).from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId))).limit(1);
  if (!historicalEdit.isHistorical(existing) || existing?.status !== 'posted') {
    return ledger.updateTransaction(tenantId, txnId, buildTransferPayload(input), userId, companyId);
  }
  return transactionWithRetry(async (tx) => {
    const [row] = await tx.select().from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId))).for('update').limit(1);
    if (!row || row.status === 'deleted' || ledger.inOtherCompany(row, companyId)) throw AppError.notFound('Transaction not found');
    return historicalTransferEdit(tx, tenantId, row, input, userId);
  });
}

/**
 * The edit of a transfer a history import posted (imports-historical-typed-v2): the request must send it back as
 * stored (txnType transfer, date, from account = its credit line, to account = its debit line, amount = its total).
 * Then only the memo is written; its lines stay as imported. Else 409 IMPORT_HISTORICAL_LOCKED {changed}.
 */
async function historicalTransferEdit(tx: Tx, tenantId: string, row: typeof transactions.$inferSelect, input: CreateTransferInput, userId?: string) {
  historicalEdit.checkStamp(row);
  const lines = await tx.select({ accountId: journalLines.accountId, debit: journalLines.debit, credit: journalLines.credit }).from(journalLines)
    .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, row.id), eq(journalLines.isVoidReversal, false)))
    .orderBy(asc(journalLines.lineOrder), asc(journalLines.id));
  const to = lines.find((l) => /[1-9]/.test(l.debit))?.accountId ?? null;
  const from = lines.find((l) => /[1-9]/.test(l.credit))?.accountId ?? null;
  await historicalEdit.assertHeaderOnly(tx, tenantId, row.id, historicalEdit.headerChanges([
    ['txnType', row.txnType === 'transfer' ? undefined : 'transfer', row.txnType, 'exact'],
    ['txnDate', input.txnDate, row.txnDate],
    ['fromAccountId', input.fromAccountId, from, 'exact'],
    ['toAccountId', input.toAccountId, to, 'exact'],
    ['amount', input.amount, row.total, 'dec'],
  ]));
  await historicalEdit.applyHeaderEdit(tx, tenantId, row, { memo: input.memo || null }, userId);
  const [txn] = await tx.select().from(transactions).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, row.id))).limit(1);
  const posted = await tx.select().from(journalLines)
    .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, row.id))).orderBy(asc(journalLines.lineOrder));
  return { ...txn!, lines: posted };
}
