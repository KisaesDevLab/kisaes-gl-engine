// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Reinstate a voided or deleted transaction (U-301, txn-reinstate-v1).
 *
 * POST /transactions/:id/reinstate puts a transaction a void (or a soft
 * delete) took off the books back exactly as it stood before: the header
 * fields the void changed, its journal lines and balances, and every side
 * effect the void had, or it refuses by name. Nothing is guessed: a refused
 * reinstate is fine, a wrong balance is not.
 *
 * Lines. The void (and delete) kept the entry's own lines and added
 * reversing lines flagged is_void_reversal. Reinstating adds one more flagged
 * copy of each unflagged line (the re-reversal) and applies the unflagged
 * lines to the balances again. So on a posted transaction the flagged lines
 * always net to zero, account by account: every reader that leaves flagged
 * lines out (most of them, U-112) sees the entry once; every reader that sums
 * all lines of posted entries gets the same amounts. The register, its
 * summary and the reconciliation worksheet leave flagged lines of posted
 * entries out, so the entry shows once. A later void reverses only the
 * unflagged lines.
 *
 * What the void did comes from its own audit row (the before-image of the
 * header and lines, and what it released). For each side effect:
 *   status, voidReason, voidedAt          restored (posted, cleared)
 *   invoiceStatus (invoice)               restored from the image
 *   printStatus queue -> none             restored to queue
 *   billable lines made not billable      restored (they were unbilled: a billed line refuses the void)
 *   bank-feed items flagged Entry voided  unflagged; an item no longer linked to the entry: REINSTATE_CONFLICT
 *   deposit links released (a deposit)   relinked when every source is still posted, undeposited and
 *                                         unchanged, and a vendor credit still has the open amount;
 *                                         else REINSTATE_LINKED
 *   bill payment applications deleted    relinked when every bill and credit still has the open balance;
 *                                         else REINSTATE_LINKED
 *   customer payment / credit memo        restored only when the void retired nothing (no application,
 *     applications retired, draws voided  draw, deposit draw or legacy invoice pointer); else REINSTATE_LINKED
 *   billed costs released (an invoice)    REINSTATE_LINKED
 *   automatic reversal voided with a JE   REINSTATE_LINKED (and a reversal alone while its original is not posted)
 *   inventory movements voided + re-walk  REINSTATE_UNSUPPORTED (reason inventory)
 *   finance-charge assessment freed       REINSTATE_UNSUPPORTED (reason finance_charge)
 *   sales tax rows (kept on a void)       count again; REINSTATE_TAX_PAID when a sales tax payment or a
 *                                         mark-paid-through run recorded after the void covers their date
 *   sales tax rows (removed by a delete)  REINSTATE_UNSUPPORTED (reason sales_tax)
 *   document drafts reopened (delete)     REINSTATE_LINKED
 * Types whose void has effects that can't be put back exactly are
 * REINSTATE_UNSUPPORTED whatever their state (REINSTATE_SUPPORT below; a
 * new transaction type must be classified there before it compiles). A check
 * or document number another entry now holds is REINSTATE_NUMBER_TAKEN. The
 * entry's lines no longer as the void left them is REINSTATE_CONFLICT.
 *
 * Same guards as void: sensitive accounts, the closing date (the password
 * flow for people; agents never reach the route), the request's stamp
 * (expectedUpdatedAt, 409 STALE) and the Idempotency-Key, claimed in this
 * database transaction. Audited as an 'update' of the transaction with the
 * before-image and what was restored.
 */

import { and, eq, sql } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
import type { TxnType } from '@kis-books/shared';
import type { Tx } from '../db/index.js';
import { transactionWithRetry } from '../db/transaction.js';
import { transactions, journalLines, billPaymentApplications, vendorCreditApplications, bankFeedItems } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { claimIdempotency, recordIdempotentEntity } from './idempotency.service.js';
import { checkExpectedStamp } from './stale-context.js';
import { assertNotStale } from '../utils/record-stamps.js';
import * as ledger from './ledger.service.js';
import { liveDepositsForSource, recomputeVendorCreditBalance } from './deposit-links.service.js';

const Decimal = DecimalLib.default || DecimalLib;
type Dec = InstanceType<typeof Decimal>;

export type ReinstateCode =
  | 'REINSTATE_CONFLICT' | 'REINSTATE_NUMBER_TAKEN' | 'REINSTATE_LINKED' | 'REINSTATE_UNSUPPORTED' | 'REINSTATE_TAX_PAID';

/**
 * Every transaction type, reinstatable or not, with the reason when not.
 * Record<TxnType, …>: a new type fails to compile until it is classified.
 */
export const REINSTATE_SUPPORT: Readonly<Record<TxnType, { supported: true } | { supported: false; reason: string }>> = {
  journal_entry: { supported: true },
  expense: { supported: true },
  transfer: { supported: true },
  deposit: { supported: true },
  cash_sale: { supported: true },
  invoice: { supported: true },
  bill: { supported: true },
  vendor_credit: { supported: true },
  bill_payment: { supported: true },
  customer_payment: { supported: true },
  credit_memo: { supported: true },
  customer_refund: { supported: false, reason: 'A refund draws on a customer credit that may have been used since.' },
  daily_sales: { supported: false, reason: 'A Daily Sales entry is voided and reposted from its own screen.' },
  aje: { supported: false, reason: 'Adjusting journal entries are managed in the Trial Balance module.' },
  returned_payment: { supported: false, reason: 'Voiding a bounce re-applied the payment and voided its fee.' },
  sales_tax_payment: { supported: false, reason: 'A sales tax payment settles the tax owed; pay again instead.' },
  bad_debt_recovery: { supported: false, reason: 'Voiding a recovery gave the write-off back to the invoice.' },
  inventory_adjustment: { supported: false, reason: 'Inventory costing was walked again when it was voided.' },
};

/** Refusals that depend on the transaction rather than its type (GET /transactions/reinstate-support). */
export const REINSTATE_CONDITIONS: ReadonlyArray<{ code: ReinstateCode; reason: string; text: string }> = [
  { code: 'REINSTATE_UNSUPPORTED', reason: 'inventory', text: 'Any document that moves inventory (its costing was walked again).' },
  { code: 'REINSTATE_UNSUPPORTED', reason: 'finance_charge', text: 'A finance-charge invoice (its assessment was freed).' },
  { code: 'REINSTATE_UNSUPPORTED', reason: 'sales_tax', text: 'A deleted entry that posted sales tax (its tax rows were removed).' },
  { code: 'REINSTATE_UNSUPPORTED', reason: 'deleted_void', text: 'A deleted entry that was already void.' },
  { code: 'REINSTATE_UNSUPPORTED', reason: 'no_record', text: 'An entry whose void or delete has no audit record.' },
  { code: 'REINSTATE_LINKED', reason: 'applications', text: 'A customer payment or credit memo whose void took it off invoices, or a bill payment whose bills or credits were paid since.' },
  { code: 'REINSTATE_LINKED', reason: 'deposit', text: 'A deposit whose items were deposited again, changed or voided since.' },
  { code: 'REINSTATE_LINKED', reason: 'billed_costs', text: 'An invoice that billed costs.' },
  { code: 'REINSTATE_LINKED', reason: 'auto_reversal', text: 'A journal entry with an automatic reversal, or the reversal alone.' },
  { code: 'REINSTATE_LINKED', reason: 'drafts', text: 'A deleted entry whose documents went back to review.' },
  { code: 'REINSTATE_TAX_PAID', reason: 'tax_paid', text: 'Sales tax was paid or marked paid through its date after the void.' },
  { code: 'REINSTATE_NUMBER_TAKEN', reason: 'number', text: 'Another entry now has its check or document number.' },
  { code: 'REINSTATE_CONFLICT', reason: 'changed', text: 'The entry or a bank line linked to it changed since the void.' },
];

/** The types never reinstated, with the reason (the desktop hides their Delete/Void tools). */
export function reinstateUnsupportedTypes(): Array<{ txnType: TxnType; reason: string }> {
  return (Object.entries(REINSTATE_SUPPORT) as Array<[TxnType, (typeof REINSTATE_SUPPORT)[TxnType]]>)
    .filter(([, s]) => !s.supported)
    .map(([txnType, s]) => ({ txnType, reason: (s as { reason: string }).reason }))
    .sort((a, b) => (a.txnType < b.txnType ? -1 : 1));
}

function refuse(code: ReinstateCode, message: string, details: Record<string, unknown> = {}): AppError {
  return AppError.conflict(message, code, details);
}

type TxnRow = typeof transactions.$inferSelect;
type LineRow = typeof journalLines.$inferSelect;
type Json = Record<string, unknown>;

function parseJson(v: unknown): Json | null {
  let x = v;
  for (let i = 0; i < 2 && typeof x === 'string'; i++) {
    try { x = JSON.parse(x); } catch { return null; }
  }
  return x && typeof x === 'object' && !Array.isArray(x) ? x as Json : null;
}

const money = (v: unknown) => new Decimal(v == null || v === '' ? '0' : String(v));
const lineKey = (l: { id?: unknown; accountId?: unknown; debit?: unknown; credit?: unknown }) =>
  `${String(l.id)}|${String(l.accountId)}|${money(l.debit).toFixed(4)}|${money(l.credit).toFixed(4)}`;

/** The newest void or delete audit row of the transaction: its before-image and after-image. */
async function lastRemoval(tx: Tx, tenantId: string, txnId: string, action: 'void' | 'delete') {
  const r = await tx.execute(sql`SELECT id, before_data, after_data, created_at FROM audit_log
    WHERE tenant_id = ${tenantId} AND entity_type = 'transaction' AND entity_id = ${txnId} AND action = ${action}
    ORDER BY created_at DESC, id DESC LIMIT 1`);
  const row = r.rows[0] as { id: number | string; before_data: unknown; after_data: unknown; created_at: Date | string } | undefined;
  if (!row) return null;
  const before = parseJson(row.before_data);
  if (!before) return null;
  return { before, after: parseJson(row.after_data) ?? {}, at: new Date(row.created_at) };
}

export interface ReinstateOptions {
  companyId?: string;
  /** updatedAt as last read; mismatch is 409 STALE. */
  expectedUpdatedAt?: string;
  userId?: string;
  reason?: string;
}

export async function reinstateTransaction(tenantId: string, txnId: string, opts: ReinstateOptions = {}) {
  // Retried once on a deadlock, as void (U-197): relinking locks bills, credits and deposit sources.
  return transactionWithRetry((tx) => reinstateTransactionInTx(tx, tenantId, txnId, opts), { label: 'reinstate' });
}

export async function reinstateTransactionInTx(tx: Tx, tenantId: string, txnId: string, opts: ReinstateOptions = {}): Promise<void> {
  await claimIdempotency(tx);
  await recordIdempotentEntity(tx, 'transaction', txnId);
  const [txn] = await tx.select().from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId)))
    .for('update').limit(1);
  if (!txn || ledger.inOtherCompany(txn, opts.companyId)) throw AppError.notFound('Transaction not found');
  await ledger.assertTxnVisible(tx, tenantId, txnId);
  if (txn.status !== 'void' && txn.status !== 'deleted') {
    throw refuse('REINSTATE_CONFLICT', 'This transaction is not void or deleted, so there is nothing to reinstate.', { reason: 'not_removed', status: txn.status });
  }
  checkExpectedStamp('transactions', txnId, txn, 'This transaction');
  assertNotStale(txn, opts.expectedUpdatedAt);

  const support = REINSTATE_SUPPORT[txn.txnType as TxnType];
  if (!support || !support.supported) {
    throw refuse('REINSTATE_UNSUPPORTED', support && !support.supported ? support.reason : 'This kind of transaction can’t be reinstated.',
      { reason: 'type', txnType: txn.txnType });
  }
  const from = txn.status === 'void' ? 'void' : 'deleted';
  const removal = await lastRemoval(tx, tenantId, txnId, from === 'void' ? 'void' : 'delete');
  if (!removal) throw refuse('REINSTATE_UNSUPPORTED', 'There is no record of how this transaction was removed, so it can’t be put back exactly.', { reason: 'no_record' });
  const image = removal.before;
  if (from === 'deleted' && image['status'] !== 'posted') {
    throw refuse('REINSTATE_UNSUPPORTED', 'This transaction was already void when it was deleted.', { reason: 'deleted_void' });
  }

  // Refusals that need no write, cheapest first.
  const inv = await tx.execute(sql`SELECT 1 FROM inventory_movements WHERE tenant_id = ${tenantId} AND transaction_id = ${txnId} LIMIT 1`);
  if (inv.rows.length > 0) {
    throw refuse('REINSTATE_UNSUPPORTED', 'This document moves inventory, so it can’t be reinstated. Enter it again instead.', { reason: 'inventory' });
  }
  if (txn.txnType === 'invoice' && txn.isFinanceCharge) {
    throw refuse('REINSTATE_UNSUPPORTED', 'A finance charge can’t be reinstated. Assess it again instead.', { reason: 'finance_charge' });
  }
  await assertNoAutoReversal(tx, tenantId, txn);
  if (Array.isArray(removal.after['releasedBillableCosts']) && (removal.after['releasedBillableCosts'] as unknown[]).length > 0) {
    throw refuse('REINSTATE_LINKED', 'This invoice billed costs that were released when it was voided. Enter it again instead.', { reason: 'billed_costs' });
  }
  if (Array.isArray(removal.after['reopenedDrafts']) && (removal.after['reopenedDrafts'] as unknown[]).length > 0) {
    throw refuse('REINSTATE_LINKED', 'Documents of this entry went back to review when it was deleted. Enter it again from them instead.', { reason: 'drafts' });
  }
  if (txn.txnType === 'customer_payment' || txn.txnType === 'credit_memo') await assertPaymentReleasedNothing(tx, tenantId, txn);

  // The lines as the void (or delete) left them.
  const lines = await tx.select().from(journalLines)
    .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, txnId)))
    .orderBy(journalLines.lineOrder);
  assertLinesAsLeft(lines, image);
  const live = lines.filter((l) => !l.isVoidReversal);

  if (from === 'deleted' && await postsSalesTax(tx, tenantId, live)) {
    throw refuse('REINSTATE_UNSUPPORTED', 'This entry posted sales tax and its tax rows were removed with it. Enter it again instead.', { reason: 'sales_tax' });
  }
  await assertNumberFree(tx, tenantId, txn, live);
  if (from === 'void') await assertTaxNotPaidSince(tx, tenantId, txn, removal.at);

  // The closing date, exactly as for void (the password flow for people; an override is audited).
  await ledger.checkLockDate(tx, tenantId, txn.txnDate, txn.companyId, undefined, {
    txnId, oldDate: null, newDate: txn.txnDate,
  });
  await ledger.lockReconciliationsOfTransaction(tx, tenantId, txnId);

  // Side effects back (each refuses, rolling everything back, when it can't be exact).
  const restored: Json = {};
  const links = Array.isArray(removal.after['releasedDepositLinks']) ? removal.after['releasedDepositLinks'] as Json[] : [];
  if (links.length > 0) restored['depositLinks'] = await relinkDeposit(tx, tenantId, txn, links, removal.at);
  if (txn.txnType === 'bill_payment') {
    const r = await relinkBillPayment(tx, tenantId, txn, image);
    if (r.bills + r.credits > 0) restored['billPaymentApplications'] = r;
  }
  const flagged = Array.isArray(removal.after['entryVoidedFeedItems']) ? (removal.after['entryVoidedFeedItems'] as unknown[]).map(String) : [];
  const feedItems = await unflagFeedItems(tx, tenantId, txnId, flagged, opts.userId);
  if (feedItems.length > 0) restored['entryVoidedFeedItems'] = feedItems;
  const billable = await restoreBillableLines(tx, tenantId, live, image);
  if (billable > 0) restored['billableLines'] = billable;

  // Lines first, then balances (as every posting: the gl_version_stamps row before the account rows, U-291).
  if (live.length > 0) {
    const maxOrder = lines.reduce((m, l) => Math.max(m, l.lineOrder ?? 0), 0);
    await tx.insert(journalLines).values(live.map((line, i) => ({
      tenantId,
      companyId: line.companyId,
      transactionId: txnId,
      accountId: line.accountId,
      debit: line.debit,
      credit: line.credit,
      description: `Reinstated: ${line.description || ''}`.trim(),
      tagId: line.tagId,
      contactId: line.contactId,
      customValues: line.customValues, // custom-fields-v1, as the void's reversal
      projectId: line.projectId, // projects-v1, as the void's reversal
      lineOrder: maxOrder + 1 + i,
      isVoidReversal: true,
    })));
    await ledger.updateAccountBalances(tx, tenantId, live.map((l) => ({ accountId: l.accountId, debit: l.debit ?? '0', credit: l.credit ?? '0' })));
  }

  const imgPrint = image['printStatus'];
  await tx.update(transactions).set({
    status: 'posted',
    ...(from === 'void' ? { voidReason: null, voidedAt: null } : {}),
    ...(txn.txnType === 'invoice' && typeof image['invoiceStatus'] === 'string' ? { invoiceStatus: image['invoiceStatus'] as string } : {}),
    ...(imgPrint === 'queue' && txn.printStatus === null ? { printStatus: 'queue' } : {}),
    updatedAt: new Date(),
  }).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId)));

  await auditLog(tenantId, 'update', 'transaction', txnId, { ...txn, lines }, {
    status: 'posted', reinstated: true, from, ...(opts.reason ? { reason: opts.reason } : {}), ...restored,
  }, opts.userId, tx);
}

// ── Refusals ─────────────────────────────────────────────────────────

/** The unflagged lines are the ones the void kept, unchanged, and every account nets to exactly 0. */
function assertLinesAsLeft(lines: LineRow[], image: Json): void {
  const net = new Map<string, Dec>();
  for (const l of lines) net.set(l.accountId, (net.get(l.accountId) ?? new Decimal(0)).plus(money(l.debit)).minus(money(l.credit)));
  let same = [...net.values()].every((d) => d.isZero());
  // The bill-payment void's image carries the header and applications, not the lines.
  if (same && Array.isArray(image['lines'])) {
    const want = (image['lines'] as Json[]).filter((l) => l['isVoidReversal'] !== true).map(lineKey).sort();
    const have = lines.filter((l) => !l.isVoidReversal).map(lineKey).sort();
    same = want.length === have.length && want.every((k, i) => k === have[i]);
  }
  if (!same) {
    throw refuse('REINSTATE_CONFLICT', 'This transaction changed after it was removed, so it can’t be put back exactly.', { reason: 'changed' });
  }
}

async function assertNoAutoReversal(tx: Tx, tenantId: string, txn: TxnRow): Promise<void> {
  if (txn.txnType !== 'journal_entry') return;
  const r = await tx.execute(sql`SELECT 1 FROM transactions WHERE tenant_id = ${tenantId}
    AND reverses_transaction_id = ${txn.id} AND status <> 'deleted' LIMIT 1`);
  let linked = r.rows.length > 0;
  if (!linked && txn.reversesTransactionId) {
    const o = await tx.execute(sql`SELECT status FROM transactions WHERE tenant_id = ${tenantId} AND id = ${txn.reversesTransactionId}`);
    linked = (o.rows[0] as { status?: string } | undefined)?.status !== 'posted';
  }
  if (linked) {
    throw refuse('REINSTATE_LINKED', 'This journal entry has an automatic reversal, so it can’t be reinstated. Enter it again instead.', { reason: 'auto_reversal' });
  }
}

/** A customer payment or credit memo whose void retired an application, voided a draw, or drew on a deposit. */
async function assertPaymentReleasedNothing(tx: Tx, tenantId: string, txn: TxnRow): Promise<void> {
  const r = await tx.execute(sql`SELECT
      EXISTS (SELECT 1 FROM payment_applications WHERE tenant_id = ${tenantId}
        AND (payment_id = ${txn.id} OR applied_in_txn_id = ${txn.id}) AND voided_at IS NOT NULL) AS retired,
      EXISTS (SELECT 1 FROM transactions WHERE tenant_id = ${tenantId} AND source_txn_id = ${txn.id}
        AND txn_type = 'customer_payment' AND status = 'void') AS draws`);
  const row = r.rows[0] as { retired: boolean; draws: boolean } | undefined;
  if (row?.retired || row?.draws || txn.fromDepositId || txn.appliedToInvoiceId) {
    throw refuse('REINSTATE_LINKED', 'Voiding this took it off the invoices it paid, so it can’t be reinstated. Enter it again instead.', { reason: 'applications' });
  }
}

async function postsSalesTax(tx: Tx, tenantId: string, live: LineRow[]): Promise<boolean> {
  const ids = [...new Set(live.map((l) => l.accountId))];
  if (ids.length === 0) return false;
  const r = await tx.execute(sql`SELECT 1 FROM accounts WHERE tenant_id = ${tenantId} AND system_tag = 'sales_tax_payable'
    AND id IN (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}) LIMIT 1`);
  return r.rows.length > 0;
}

/** A check number on its bank account, or an invoice / sales receipt / credit memo number, another live entry now holds. */
async function assertNumberFree(tx: Tx, tenantId: string, txn: TxnRow, live: LineRow[]): Promise<void> {
  if (txn.checkNumber !== null && txn.checkNumber !== undefined) {
    const ids = [...new Set(live.map((l) => l.accountId))];
    if (ids.length > 0) {
      const r = await tx.execute(sql`SELECT t.id FROM transactions t
        JOIN journal_lines jl ON jl.transaction_id = t.id AND jl.tenant_id = t.tenant_id
        JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = t.tenant_id AND a.detail_type = 'bank'
        WHERE t.tenant_id = ${tenantId} AND t.id <> ${txn.id} AND t.status <> 'deleted' AND t.check_number = ${txn.checkNumber}
          AND jl.account_id IN (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}) LIMIT 1`);
      if (r.rows.length > 0) {
        throw refuse('REINSTATE_NUMBER_TAKEN', `Check #${txn.checkNumber} is now used by another entry on this account.`,
          { checkNumber: String(txn.checkNumber), transactionId: (r.rows[0] as { id: string }).id });
      }
    }
  }
  if (txn.txnNumber && (txn.txnType === 'invoice' || txn.txnType === 'cash_sale' || txn.txnType === 'credit_memo')) {
    const r = await tx.execute(sql`SELECT id FROM transactions WHERE tenant_id = ${tenantId} AND id <> ${txn.id}
      AND txn_type = ${txn.txnType} AND txn_number = ${txn.txnNumber} AND status <> 'deleted'
      ${txn.companyId ? sql`AND (company_id = ${txn.companyId} OR company_id IS NULL)` : sql``} LIMIT 1`);
    if (r.rows.length > 0) {
      throw refuse('REINSTATE_NUMBER_TAKEN', `Number "${txn.txnNumber}" is now used by another document.`,
        { txnNumber: txn.txnNumber, transactionId: (r.rows[0] as { id: string }).id });
    }
  }
}

/** Sales tax paid (or marked paid) through the rows' date after the void: their period was filed without them. */
async function assertTaxNotPaidSince(tx: Tx, tenantId: string, txn: TxnRow, voidedAt: Date): Promise<void> {
  const r = await tx.execute(sql`
    WITH rows AS (
      SELECT agency_id, MIN(event_date) AS first_date FROM transaction_tax_lines
      WHERE tenant_id = ${tenantId} AND transaction_id = ${txn.id} AND tax <> 0
      GROUP BY agency_id
    )
    SELECT EXISTS (
      SELECT 1 FROM rows
      JOIN sales_tax_payments p ON p.tenant_id = ${tenantId} AND p.through_date >= rows.first_date
        AND (rows.agency_id IS NULL OR p.agency_id = rows.agency_id) AND p.created_at > ${voidedAt.toISOString()}::timestamptz
        ${txn.companyId ? sql`AND p.company_id = ${txn.companyId}` : sql``}
      JOIN transactions pt ON pt.id = p.transaction_id AND pt.tenant_id = p.tenant_id AND pt.status = 'posted'
    ) OR EXISTS (
      SELECT 1 FROM rows
      JOIN sales_tax_mark_paid_runs m ON m.tenant_id = ${tenantId} AND m.through_date >= rows.first_date
        AND (rows.agency_id IS NULL OR m.agency_id = rows.agency_id) AND m.undone_at IS NULL
        AND m.created_at > ${voidedAt.toISOString()}::timestamptz
        ${txn.companyId ? sql`AND m.company_id = ${txn.companyId}` : sql``}
    ) AS paid`);
  if ((r.rows[0] as { paid?: boolean } | undefined)?.paid) {
    throw refuse('REINSTATE_TAX_PAID', 'Sales tax was paid through this date after it was voided, so it can’t be reinstated. Enter it again instead.', { reason: 'tax_paid' });
  }
}

// ── Side effects back ────────────────────────────────────────────────

/**
 * A deposit's links (U-52, U-54) back: each source still posted, in no
 * posted deposit, and unchanged since the void; a vendor credit with the
 * open amount. Returns the count relinked.
 */
async function relinkDeposit(tx: Tx, tenantId: string, txn: TxnRow, links: Json[], removedAt: Date): Promise<number> {
  const sourceIds = [...new Set(links.map((l) => String(l['sourceTransactionId'])))].sort();
  const src = await tx.execute(sql`SELECT id, txn_type, status, updated_at, total, balance_due FROM transactions
    WHERE tenant_id = ${tenantId} AND id IN (${sql.join(sourceIds.map((i) => sql`${i}::uuid`), sql`, `)})
    ORDER BY id FOR UPDATE`);
  const byId = new Map((src.rows as Array<{ id: string; txn_type: string; status: string; updated_at: Date | string }>).map((r) => [r.id, r]));
  const linked = () => refuse('REINSTATE_LINKED', 'Items of this deposit were deposited again, changed or voided since, so it can’t be reinstated.', { reason: 'deposit' });
  for (const id of sourceIds) {
    const s = byId.get(id);
    if (!s || s.status !== 'posted') throw linked();
    if ((await liveDepositsForSource(tx, tenantId, id, txn.id)).length > 0 && s.txn_type !== 'vendor_credit') throw linked();
    if (s.txn_type !== 'vendor_credit' && new Date(s.updated_at) > removedAt) throw linked();
  }
  // A vendor credit may be refunded in several deposits, never past its open balance.
  for (const id of sourceIds) {
    const s = byId.get(id)!;
    if (s.txn_type !== 'vendor_credit') continue;
    const want = links.filter((l) => String(l['sourceTransactionId']) === id).reduce((a, l) => a.plus(money(l['amount'])), new Decimal(0));
    const open = await tx.execute(sql`SELECT t.total
        - COALESCE((SELECT SUM(amount) FROM vendor_credit_applications WHERE tenant_id = ${tenantId} AND credit_id = ${id}), 0)
        - COALESCE((SELECT SUM(dl.amount) FROM deposit_lines dl JOIN transactions d ON d.id = dl.deposit_id
            WHERE dl.source_transaction_id = ${id} AND d.tenant_id = ${tenantId} AND d.status = 'posted'), 0) AS open
      FROM transactions t WHERE t.tenant_id = ${tenantId} AND t.id = ${id}`);
    if (money((open.rows[0] as { open?: string } | undefined)?.open).lessThan(want)) throw linked();
  }
  for (const [i, l] of links.entries()) {
    await tx.execute(sql`INSERT INTO deposit_lines (id, deposit_id, source_transaction_id, amount, sort_order)
      VALUES (${String(l['id'])}::uuid, ${txn.id}, ${String(l['sourceTransactionId'])}::uuid, ${money(l['amount']).toFixed(4)}, ${i})`);
  }
  for (const id of sourceIds) {
    if (byId.get(id)!.txn_type === 'vendor_credit') await recomputeVendorCreditBalance(tx, tenantId, id);
  }
  return links.length;
}

/**
 * A bill payment's applications back (its void deleted them; the image keeps
 * them): every bill and credit still posted with the open balance, else
 * REINSTATE_LINKED. Bills and credits are locked in id order.
 */
async function relinkBillPayment(tx: Tx, tenantId: string, txn: TxnRow, image: Json): Promise<{ bills: number; credits: number }> {
  const billApps = Array.isArray(image['billApplications']) ? image['billApplications'] as Json[] : [];
  const creditApps = Array.isArray(image['creditApplications']) ? image['creditApplications'] as Json[] : [];
  if (billApps.length + creditApps.length === 0) return { bills: 0, credits: 0 };
  const billIds = [...new Set([...billApps, ...creditApps].map((a) => String(a['billId'])))];
  const creditIds = [...new Set(creditApps.map((a) => String(a['creditId'])))];
  const all = [...new Set([...billIds, ...creditIds])].sort();
  const rows = await tx.execute(sql`SELECT id, status, total FROM transactions
    WHERE tenant_id = ${tenantId} AND id IN (${sql.join(all.map((i) => sql`${i}::uuid`), sql`, `)}) ORDER BY id FOR UPDATE`);
  const byId = new Map((rows.rows as Array<{ id: string; status: string; total: string | null }>).map((r) => [r.id, r]));
  const linked = () => refuse('REINSTATE_LINKED', 'Bills or credits this payment settled were paid or changed since, so it can’t be reinstated.', { reason: 'applications' });
  for (const id of all) if (byId.get(id)?.status !== 'posted') throw linked();

  for (const id of billIds) {
    const want = billApps.filter((a) => String(a['billId']) === id).reduce((s, a) => s.plus(money(a['amount'])).plus(money(a['discountAmount'])), new Decimal(0))
      .plus(creditApps.filter((a) => String(a['billId']) === id).reduce((s, a) => s.plus(money(a['amount'])), new Decimal(0)));
    const r = await tx.execute(sql`SELECT
        COALESCE((SELECT SUM(amount + discount_amount) FROM bill_payment_applications WHERE tenant_id = ${tenantId} AND bill_id = ${id}), 0)
        + COALESCE((SELECT SUM(amount) FROM vendor_credit_applications WHERE tenant_id = ${tenantId} AND bill_id = ${id}), 0) AS used`);
    const open = money(byId.get(id)!.total).minus(money((r.rows[0] as { used?: string } | undefined)?.used));
    if (open.lessThan(want)) throw linked();
  }
  for (const id of creditIds) {
    const want = creditApps.filter((a) => String(a['creditId']) === id).reduce((s, a) => s.plus(money(a['amount'])), new Decimal(0));
    const r = await tx.execute(sql`SELECT
        COALESCE((SELECT SUM(amount) FROM vendor_credit_applications WHERE tenant_id = ${tenantId} AND credit_id = ${id}), 0)
        + COALESCE((SELECT SUM(dl.amount) FROM deposit_lines dl JOIN transactions d ON d.id = dl.deposit_id
            WHERE dl.source_transaction_id = ${id} AND d.tenant_id = ${tenantId} AND d.status = 'posted'), 0) AS used`);
    const open = money(byId.get(id)!.total).minus(money((r.rows[0] as { used?: string } | undefined)?.used));
    if (open.lessThan(want)) throw linked();
  }

  if (billApps.length > 0) {
    await tx.insert(billPaymentApplications).values(billApps.map((a) => ({
      id: String(a['id']), tenantId, companyId: (a['companyId'] as string | null) ?? txn.companyId ?? null, paymentId: txn.id,
      billId: String(a['billId']), amount: money(a['amount']).toFixed(4), discountAmount: money(a['discountAmount']).toFixed(4),
    })));
  }
  if (creditApps.length > 0) {
    await tx.insert(vendorCreditApplications).values(creditApps.map((a) => ({
      id: String(a['id']), tenantId, companyId: (a['companyId'] as string | null) ?? txn.companyId ?? null, paymentId: txn.id,
      creditId: String(a['creditId']), billId: String(a['billId']), amount: money(a['amount']).toFixed(4),
    })));
  }
  const billService = await import('./bill.service.js');
  for (const id of billIds) await billService.recomputeBillStatus(tx, tenantId, id);
  for (const id of creditIds) await billService.recomputeVendorCreditBalance(tx, tenantId, id);
  return { bills: billApps.length, credits: creditApps.length };
}

/**
 * Bank-feed items the void flagged "Entry voided" (U-166) are unflagged.
 * An item linked to the entry that is no longer flagged, or a flagged item
 * the void named that now points elsewhere, changed since: REINSTATE_CONFLICT.
 */
async function unflagFeedItems(tx: Tx, tenantId: string, txnId: string, flaggedByVoid: string[], userId?: string): Promise<string[]> {
  const items = await tx.select({ id: bankFeedItems.id, status: bankFeedItems.status, entryVoidedAt: bankFeedItems.entryVoidedAt })
    .from(bankFeedItems)
    .where(and(eq(bankFeedItems.tenantId, tenantId), eq(bankFeedItems.matchedTransactionId, txnId)))
    .orderBy(bankFeedItems.id)
    .for('update');
  const linkedNow = new Set(items.map((i) => i.id));
  if (items.some((i) => i.entryVoidedAt === null) || flaggedByVoid.some((id) => !linkedNow.has(id))) {
    throw refuse('REINSTATE_CONFLICT', 'A bank line linked to this entry was reviewed again since it was voided.', { reason: 'changed' });
  }
  for (const i of items) {
    await tx.update(bankFeedItems).set({ entryVoidedAt: null, updatedAt: new Date() })
      .where(and(eq(bankFeedItems.tenantId, tenantId), eq(bankFeedItems.id, i.id)));
    await auditLog(tenantId, 'update', 'bank_feed', i.id, { status: i.status, matchedTransactionId: txnId, entryVoided: true },
      { action: 'entry_reinstated', status: i.status, matchedTransactionId: txnId }, userId, tx);
  }
  return items.map((i) => i.id);
}

/** Lines the void made not billable (U-50) are billable again, unbilled, as in the image. */
async function restoreBillableLines(tx: Tx, tenantId: string, live: LineRow[], image: Json): Promise<number> {
  const imgLines = Array.isArray(image['lines']) ? (image['lines'] as Json[]) : [];
  const wasBillable = new Set(imgLines.filter((l) => l['isBillable'] === true && l['isVoidReversal'] !== true).map((l) => String(l['id'])));
  const ids = live.filter((l) => wasBillable.has(l.id) && !l.isBillable).map((l) => l.id);
  for (const id of ids) {
    await tx.update(journalLines).set({ isBillable: true, billedStatus: 'unbilled' })
      .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.id, id)));
  }
  return ids.length;
}

/** GET /transactions/reinstate-support. */
export function reinstateSupport() {
  return { unsupportedTypes: reinstateUnsupportedTypes(), conditions: REINSTATE_CONDITIONS };
}
