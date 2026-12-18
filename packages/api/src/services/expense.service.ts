// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { CreateExpenseInput, JournalLineInput } from '@kis-books/shared';
import { db, type Tx } from '../db/index.js';
import { transactionWithRetry } from '../db/transaction.js';
import * as ledger from './ledger.service.js';
import { assertLineContacts } from './line-contacts.service.js';
import { exactAmount } from '../utils/money.js';
import { AppError } from '../utils/errors.js';
import { itemLineDetails } from '../utils/line-amount.js';
import { assertItemsInScope } from './bill.service.js';
import { assertPrintedFaceKeptOnExpenseEdit, historicalExpenseLine } from './check.service.js';
import * as historicalEdit from './imports/historical-edit.js';
import { journalLines, transactions } from '../db/schema/index.js';
import { and, asc, eq } from 'drizzle-orm';

export function buildExpensePayload(input: CreateExpenseInput) {
  const expenseLines = input.lines && input.lines.length > 0
    ? input.lines
    : [{ expenseAccountId: input.expenseAccountId!, amount: input.amount!, description: input.memo }];

  // Exact decimal arithmetic: the total is the exact sum of the line
  // amounts, so the payment-side credit always equals the debits.
  const amounts = expenseLines.map((line, i) => exactAmount(line.amount, `lines[${i}].amount`));
  const total = amounts.reduce((sum, a) => sum.plus(a), exactAmount('0', 'total')).toFixed(4);

  const journalLines: JournalLineInput[] = [
    ...expenseLines.map((line, i) => ({
      accountId: line.expenseAccountId,
      debit: amounts[i]!.toFixed(4),
      credit: '0',
      description: line.description || input.memo,
      // ADR 0XX — carry the per-line tag (3-state) through to the ledger.
      // Preserving `undefined` vs explicit `null` lets the ledger
      // resolver apply the contact default when the user hasn't set
      // a line tag (ADR 0XY §2.3).
      tagId: line.tagId,
      // Per-line customer and billable mark (U-49, U-50).
      contactId: 'contactId' in line ? line.contactId ?? null : null,
      isBillable: 'isBillable' in line ? line.isBillable === true : false,
      customValues: line.customValues, // custom-fields-v1
      projectId: line.projectId, // projects-v1: as sent
      // An inventory item bought on the card charge (U-158): costed by the ledger core.
      ...itemLineDetails(line as { itemId?: string | null; quantity?: string | null; unitPrice?: string | null; unitId?: string | null }, amounts[i]!, i),
    })),
    // Payment-side cash credit has no user-facing tag; leave null.
    { accountId: input.payFromAccountId, debit: '0', credit: total },
  ];

  return {
    txnType: 'expense' as const,
    txnDate: input.txnDate,
    txnNumber: input.txnNumber,
    contactId: input.contactId,
    memo: input.memo,
    total,
    customValuesComplete: input.customValuesComplete, // custom-fields-v1 (edit only)
    projectsComplete: input.projectsComplete, // projects-v1 (edit only)
    lines: journalLines,
  };
}

// Line customers are checked on the posting's own transaction, in the
// company scope (U-49) — the same snapshot the ledger write sees.
/** `outerTx` (templates, U-62): post inside the caller's transaction. */
export async function createExpense(
  tenantId: string, input: CreateExpenseInput, userId?: string, companyId?: string, outerTx?: Tx,
) {
  const payload = buildExpensePayload(input);
  const post = async (tx: Tx) => {
    await assertLineContacts(tenantId, payload.lines, tx, companyId);
    await assertItemsInScope(tx, tenantId, companyId, payload.lines.map((l) => l.itemId ?? null));
    return ledger.postTransaction(tenantId, payload, userId, companyId, tx);
  };
  return outerTx ? post(outerTx) : db.transaction(post);
}

export async function updateExpense(tenantId: string, txnId: string, input: CreateExpenseInput, userId?: string, companyId?: string) {
  // An imported check or card charge (imports-historical-expense-v1) is sent back as stored, which the native line
  // rules may refuse (a negative line, a source amount that is not quantity x cost): its lines are compared, never built.
  let payload: ReturnType<typeof buildExpensePayload> | undefined;
  let buildError: unknown;
  try { payload = buildExpensePayload(input); } catch (e) { buildError = e; }
  // Retried once on a deadlock (U-197; reconciliation header locks, U-193).
  return transactionWithRetry(async (tx) => {
    const [existing] = await tx.select().from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId))).for('update').limit(1);
    // Not found before the line rules (another company's row is never told apart from a missing one).
    if (!existing || existing.status === 'deleted' || ledger.inOtherCompany(existing, companyId)) {
      throw AppError.notFound('Transaction not found');
    }
    if (historicalEdit.isHistorical(existing) && existing.status === 'posted') {
      return historicalExpenseEdit(tx, tenantId, existing, input, userId);
    }
    if (buildError !== undefined || !payload) throw buildError;
    // A printed check keeps its printed face here (U-80): 409 CHECK_PRINTED,
    // edit it with PUT /checks/:id, which asks reprint or keep the number.
    await assertPrintedFaceKeptOnExpenseEdit(tx, tenantId, txnId, {
      total: payload.total, contactId: payload.contactId, memo: payload.memo,
      payFromAccountId: input.payFromAccountId, txnDate: payload.txnDate,
    }, companyId);
    await assertLineContacts(tenantId, payload.lines, tx, companyId);
    await assertItemsInScope(tx, tenantId, companyId, payload.lines.map((l) => l.itemId ?? null));
    return ledger.updateTransaction(tenantId, txnId, payload, userId, companyId, tx);
  });
}

/**
 * The edit of a check or card charge a history import posted, as an expense (imports-historical-expense-v1): the
 * request must send it back as stored (date, payee contact when sent, pay-from account, and every line but the
 * pay-from line, in order: expenseAccountId, amount, item, quantity, cost, description as sent, name, unit; the
 * single-line form is one line with no description; no lines and no expenseAccountId or amount when its only line was
 * the pay-from line; historical-edit.ts). Then memo, txnNumber (when sent) and line
 * tags are written; its lines and amount stay as imported. Any other edit, or another type sent as an expense, is 409
 * IMPORT_HISTORICAL_LOCKED {changed}.
 */
async function historicalExpenseEdit(tx: Tx, tenantId: string, existing: typeof transactions.$inferSelect, input: CreateExpenseInput, userId?: string) {
  historicalEdit.checkStamp(existing);
  // Lines sent, else the single-line form; neither (an import whose only line was its pay-from line): no lines.
  const sent = input.lines && input.lines.length > 0
    ? input.lines.map((l) => historicalExpenseLine({ ...l, accountId: l.expenseAccountId }))
    : input.expenseAccountId === undefined && input.amount === undefined ? []
      : [{ accountId: input.expenseAccountId ?? null, amount: input.amount ?? null }];
  const lineEdit = await historicalEdit.formLines(tx, tenantId, existing.id, 'expense', sent);
  const payFrom = await historicalEdit.storedPayFrom(tx, tenantId, existing.id);
  await historicalEdit.assertHeaderOnly(tx, tenantId, existing.id, [
    ...historicalEdit.headerChanges([
      ['txnType', existing.txnType === 'expense' ? undefined : 'expense', existing.txnType, 'exact'],
      ['txnDate', input.txnDate, existing.txnDate],
      ['contactId', input.contactId, existing.contactId],
      ['payFromAccountId', input.payFromAccountId, payFrom, 'exact'],
    ]),
    ...lineEdit.changes,
  ]);
  await historicalEdit.applyHeaderEdit(tx, tenantId, existing, {
    memo: input.memo || null,
    ...(input.txnNumber !== undefined ? { txnNumber: input.txnNumber.trim() || null } : {}),
  }, userId, { lineTags: lineEdit.lineTags });
  const [txn] = await tx.select().from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, existing.id))).limit(1);
  const lines = await tx.select().from(journalLines)
    .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, existing.id))).orderBy(asc(journalLines.lineOrder));
  return { ...txn!, lines };
}
