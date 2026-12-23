// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Suspense: posting into the holding account, and clearing back out of it.
//
// The suspense account is resolved by ROLE (accounts.system_tag='suspense'),
// never by name — see system-accounts.service.ts.
//
// NOTHING here writes posting code. Posting an unposted bank-feed line goes
// through bankFeedService.categorize/bulkCategorize; moving an already-posted
// amount out of suspense goes through ledger.bulkUpdateTransactions. Both
// already enforce lock dates, void/AJE skips, reconciliation safety, and the
// denormalised accounts.balance bookkeeping, and re-implementing any of that
// here would be a second source of truth for the ledger.

import { isEquityRoleTag } from '@kis-books/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, journalLines, transactions } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { getSuspenseAccountId, findSystemAccountId, SUSPENSE_TAG } from './system-accounts.service.js';
import { bulkUpdateTransactions } from './ledger.service.js';
import * as bankFeedService from './bank-feed.service.js';

export { getSuspenseAccountId, SUSPENSE_TAG };

// ── Posting in ──────────────────────────────────────────────────

export interface PostToSuspenseResult {
  suspenseAccountId: string;
  posted: number;
  /** Rows that were not in `pending` status, so bulkCategorize ignored them. */
  skipped: Array<{ id: string; reason: string }>;
  /** `details` is sent for a closed period only (see BulkPostFailure). */
  failures: Array<{ id: string; error: string; code?: string; details?: Record<string, unknown> }>;
}

/**
 * Post pending bank-feed rows to suspense so the bank reconciles even though
 * nobody has classified them yet.
 *
 * bulkCategorize silently ignores any row that is not `pending` and does not
 * record it as a failure, so its count can come back lower than the selection
 * with no explanation. We resolve the statuses up front and report the skips
 * ourselves — a bookkeeper who selected rows already staged as `assigned`
 * needs to be told why they did not move.
 */
export async function postFeedItemsToSuspense(
  tenantId: string,
  feedItemIds: string[],
  userId?: string,
  companyId?: string,
  /** What each line posts besides the account, when the caller showed it first. A line without one is then refused. */
  postings?: ReadonlyMap<string, Omit<bankFeedService.ExactPosting, 'accountId'>>,
): Promise<PostToSuspenseResult> {
  if (feedItemIds.length === 0) throw AppError.badRequest('Select at least one bank line.');

  const suspenseAccountId = await getSuspenseAccountId(tenantId, companyId, userId);

  const rows = await db.execute<{ id: string; status: string }>(sql`
    SELECT id, status FROM bank_feed_items
    WHERE tenant_id = ${tenantId}
      AND id IN (${sql.join(feedItemIds.map((id) => sql`${id}::uuid`), sql`, `)})
  `);
  const statusById = new Map(
    (rows.rows as Array<{ id: string; status: string }>).map((r) => [r.id, r.status]),
  );

  const skipped: PostToSuspenseResult['skipped'] = [];
  const eligible: string[] = [];
  for (const id of feedItemIds) {
    const status = statusById.get(id);
    if (!status) skipped.push({ id, reason: 'not_found_or_wrong_tenant' });
    else if (status !== 'pending') skipped.push({ id, reason: `already_${status}` });
    else eligible.push(id);
  }

  if (eligible.length === 0) {
    return { suspenseAccountId, posted: 0, skipped, failures: [] };
  }

  if (postings) {
    const failures: PostToSuspenseResult['failures'] = [];
    let posted = 0;
    for (const id of eligible) {
      const posting = postings.get(id);
      if (!posting) { skipped.push({ id, reason: 'not_shown' }); continue; }
      try {
        await bankFeedService.postExactly(tenantId, id, { ...posting, accountId: suspenseAccountId }, userId, companyId);
        posted++;
      } catch (err) {
        failures.push(bankFeedService.bulkPostFailure(id, err));
      }
    }
    return { suspenseAccountId, posted, skipped, failures };
  }

  const res = await bankFeedService.bulkCategorize(
    tenantId, eligible, suspenseAccountId,
    undefined, undefined, null, userId, companyId,
  );
  return { suspenseAccountId, posted: res.categorized, skipped, failures: res.failures };
}

// ── Listing what is sitting there ───────────────────────────────

export interface SuspenseSummary {
  suspenseAccountId: string | null;
  /** Denormalised account balance, debit-positive. '0' when unassigned. */
  balance: string;
  /** Distinct posted, non-void transactions with a line in suspense. */
  transactionCount: number;
  /** Bank-feed rows still unposted (the pre-suspense backlog). */
  unpostedCount: number;
}

export async function getSuspenseSummary(tenantId: string, companyId?: string): Promise<SuspenseSummary> {
  // Read-only: never mint the account just because someone opened the page.
  const suspenseAccountId = await findSystemAccountId(tenantId, SUSPENSE_TAG);

  const companyClause = companyId ? sql`AND t.company_id = ${companyId}` : sql``;
  const feedCompanyClause = companyId ? sql`AND b.company_id = ${companyId}` : sql``;

  let balance = '0';
  let transactionCount = 0;
  if (suspenseAccountId) {
    const [acct] = await db.select({ balance: accounts.balance }).from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, suspenseAccountId)))
      .limit(1);
    balance = acct?.balance ?? '0';

    const counted = await db.execute<{ n: string }>(sql`
      SELECT COUNT(DISTINCT t.id)::text AS n
      FROM transactions t
      JOIN journal_lines jl ON jl.transaction_id = t.id AND jl.tenant_id = t.tenant_id
      WHERE t.tenant_id = ${tenantId}
        AND jl.account_id = ${suspenseAccountId}
        AND t.status NOT IN ('void', 'deleted')
        ${companyClause}
    `);
    transactionCount = Number((counted.rows as Array<{ n: string }>)[0]?.n ?? '0');
  }

  const unposted = await db.execute<{ n: string }>(sql`
    SELECT COUNT(*)::text AS n FROM bank_feed_items b
    WHERE b.tenant_id = ${tenantId} AND b.status = 'pending' ${feedCompanyClause}
  `);

  return {
    suspenseAccountId,
    balance,
    transactionCount,
    unpostedCount: Number((unposted.rows as Array<{ n: string }>)[0]?.n ?? '0'),
  };
}

export interface SuspenseRow {
  transactionId: string;
  txnDate: string;
  txnType: string;
  txnNumber: string | null;
  memo: string | null;
  /** Linked payee (transactions.contact_id); the row's Payee picker edits it. */
  contactId: string | null;
  contactName: string | null;
  /**
   * Check number stamped on the posted transaction — from the bank feed's
   * parsed "CHECK ####" descriptor, or from a check written in-system. The
   * Ref column shows this, falling back to txnNumber.
   */
  checkNumber: number | null;
  /**
   * Payee read off the statement's check image (STATEMENT_CHECK_PAYEE_V1).
   * Shown in the Payee column when no contact was linked, so a payee the
   * bookkeeper already confirmed on Bank Feeds is not invisible here.
   */
  payeeNameOnCheck: string | null;
  /**
   * The bank's raw descriptor for the feed line this transaction posted
   * from (`bank_feed_items.original_description`). Null when the entry did
   * not come from a feed. Surfaced as the Memo column's hover text — the
   * memo reads cleanly, the raw text is what identifies the payment.
   */
  bankDescription: string | null;
  /** Signed suspense amount for this transaction: debit positive. */
  amount: string;
  /** >1 means a split with several suspense lines; they clear together. */
  suspenseLineCount: number;
  /** True when any suspense line on this transaction is a split sibling. */
  isSplit: boolean;
  source: string | null;
  /**
   * Receipts and documents already attached. Counted server-side so the list
   * does not fire a request per row.
   *
   * NOTE the key: attachments on a posted transaction are stored under the
   * transaction's OWN txn_type ('expense', 'deposit', ...), not a generic
   * 'transaction'. That is the convention TransactionDetail uses, so anything
   * attached here is visible there and vice versa. Do not "tidy" this into a
   * constant — the files would disappear from one of the two screens.
   */
  attachmentCount: number;
  /** The attachableType to use for this row. See attachmentCount. */
  attachableType: string;
  /**
   * The bank-feed row this transaction was posted from, when there is one.
   *
   * A receipt attached BEFORE posting is keyed to the feed item and nothing
   * relinks it when the transaction is created, so without this the file
   * would look lost the moment a line moves into suspense. The count above
   * includes both, and the UI offers both. Deliberately not migrating the
   * rows: the receipt-amount-mismatch review check reads feed-item
   * attachments for posted items too, and moving them would quietly narrow
   * its coverage.
   */
  bankFeedItemId: string | null;
}

/**
 * Posted transactions carrying at least one line in suspense. Ordered newest
 * first. Offset/limit with a total, per the list-endpoint convention.
 */
export type SuspenseSortKey = 'txnDate' | 'checkNumber' | 'payee' | 'memo' | 'amount';

export async function listInSuspense(
  tenantId: string,
  opts: {
    companyId?: string; startDate?: string; endDate?: string; search?: string;
    limit?: number; offset?: number;
    sortBy?: SuspenseSortKey; sortDir?: 'asc' | 'desc';
  } = {},
): Promise<{ rows: SuspenseRow[]; total: number; suspenseAccountId: string | null }> {
  const suspenseAccountId = await findSystemAccountId(tenantId, SUSPENSE_TAG);
  if (!suspenseAccountId) return { rows: [], total: 0, suspenseAccountId: null };

  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);

  const companyClause = opts.companyId ? sql`AND t.company_id = ${opts.companyId}` : sql``;
  const startClause = opts.startDate ? sql`AND t.txn_date >= ${opts.startDate}` : sql``;
  const endClause = opts.endDate ? sql`AND t.txn_date <= ${opts.endDate}` : sql``;
  const searchClause = opts.search
    ? sql`AND (t.memo ILIKE ${'%' + opts.search + '%'}
              OR c.display_name ILIKE ${'%' + opts.search + '%'}
              OR t.payee_name_on_check ILIKE ${'%' + opts.search + '%'}
              OR t.check_number::text ILIKE ${'%' + opts.search + '%'})`
    : sql``;

  const base = sql`
    FROM transactions t
    LEFT JOIN contacts c ON c.id = t.contact_id AND c.tenant_id = t.tenant_id
    WHERE t.tenant_id = ${tenantId}
      AND t.status NOT IN ('void', 'deleted')
      AND EXISTS (
        SELECT 1 FROM journal_lines jl
        WHERE jl.transaction_id = t.id AND jl.tenant_id = t.tenant_id
          AND jl.account_id = ${suspenseAccountId}
      )
      ${companyClause} ${startClause} ${endClause} ${searchClause}
  `;

  const counted = await db.execute<{ n: string }>(sql`SELECT COUNT(*)::text AS n ${base}`);
  const total = Number((counted.rows as Array<{ n: string }>)[0]?.n ?? '0');

  // Signed suspense amount, debit positive. Used for the column and, when
  // asked, the sort — ORDER BY cannot reference the text-cast alias.
  const amountExpr = sql`(SELECT COALESCE(SUM(jl.debit), 0) - COALESCE(SUM(jl.credit), 0)
         FROM journal_lines jl
        WHERE jl.transaction_id = t.id AND jl.tenant_id = t.tenant_id
          AND jl.account_id = ${suspenseAccountId})`;
  const dir = opts.sortDir === 'asc' ? sql`ASC` : sql`DESC`;
  const sortExpr = (() => {
    switch (opts.sortBy) {
      case 'checkNumber': return sql`t.check_number`;
      // The name the Payee column shows: linked contact, else the check image.
      case 'payee': return sql`COALESCE(c.display_name, t.payee_name_on_check)`;
      case 'memo': return sql`t.memo`;
      case 'amount': return amountExpr;
      case 'txnDate':
      default: return sql`t.txn_date`;
    }
  })();
  // Stable tiebreaker so pages never overlap or skip.
  const orderBy = sql`${sortExpr} ${dir} NULLS LAST, t.txn_date DESC, t.created_at DESC, t.id`;

  const res = await db.execute(sql`
    SELECT
      t.id                AS transaction_id,
      t.txn_date          AS txn_date,
      t.txn_type          AS txn_type,
      t.txn_number        AS txn_number,
      t.memo              AS memo,
      t.source            AS source,
      t.check_number      AS check_number,
      t.payee_name_on_check AS payee_name_on_check,
      t.contact_id        AS contact_id,
      c.display_name      AS contact_name,
      ${amountExpr}::text AS amount,
      (SELECT COUNT(*) FROM journal_lines jl
        WHERE jl.transaction_id = t.id AND jl.tenant_id = t.tenant_id
          AND jl.account_id = ${suspenseAccountId})::int AS suspense_line_count,
      (SELECT COUNT(*) FROM journal_lines jl
        WHERE jl.transaction_id = t.id AND jl.tenant_id = t.tenant_id)::int AS total_line_count,
      (SELECT b.id FROM bank_feed_items b
        WHERE b.tenant_id = t.tenant_id AND b.matched_transaction_id = t.id
        LIMIT 1) AS bank_feed_item_id,
      -- The bank's own wording for the line this posted from. The memo is
      -- cleaned up for reading; this is what actually came off the
      -- statement, and it is often what identifies the payment.
      (SELECT b.original_description FROM bank_feed_items b
        WHERE b.tenant_id = t.tenant_id AND b.matched_transaction_id = t.id
          AND b.original_description IS NOT NULL
        ORDER BY b.created_at
        LIMIT 1) AS bank_description,
      (SELECT COUNT(*) FROM attachments a
        WHERE a.tenant_id = t.tenant_id
          AND (
            (a.attachable_id = t.id AND a.attachable_type = t.txn_type)
            OR (a.attachable_type = 'bank_feed_items' AND a.attachable_id IN (
                  SELECT b2.id FROM bank_feed_items b2
                  WHERE b2.tenant_id = t.tenant_id AND b2.matched_transaction_id = t.id))
          ))::int AS attachment_count
    ${base}
    ORDER BY ${orderBy}
    LIMIT ${limit} OFFSET ${offset}
  `);

  const rows: SuspenseRow[] = (res.rows as Array<Record<string, unknown>>).map((r) => ({
    transactionId: String(r['transaction_id']),
    txnDate: String(r['txn_date']),
    txnType: String(r['txn_type']),
    txnNumber: (r['txn_number'] as string | null) ?? null,
    memo: (r['memo'] as string | null) ?? null,
    contactId: (r['contact_id'] as string | null) ?? null,
    contactName: (r['contact_name'] as string | null) ?? null,
    checkNumber: r['check_number'] == null ? null : Number(r['check_number']),
    payeeNameOnCheck: (r['payee_name_on_check'] as string | null) ?? null,
    amount: String(r['amount'] ?? '0'),
    suspenseLineCount: Number(r['suspense_line_count'] ?? 0),
    // A plain feed posting is 2 lines (bank + category). More than that means
    // the entry was split, which the UI flags because clearing sends every
    // suspense line to the SAME account.
    isSplit: Number(r['total_line_count'] ?? 0) > 2,
    source: (r['source'] as string | null) ?? null,
    attachmentCount: Number(r['attachment_count'] ?? 0),
    attachableType: String(r['txn_type']),
    bankFeedItemId: (r['bank_feed_item_id'] as string | null) ?? null,
    bankDescription: (r['bank_description'] as string | null) ?? null,
  }));

  return { rows, total, suspenseAccountId };
}

// ── Clearing out ────────────────────────────────────────────────

export interface ClearSuspenseResult {
  updated: number;
  /**
   * A transaction in the closed period that the request did not open
   * (suspense-closed-period-v1) has reason `locked`, code TB_PERIOD_LOCKED
   * and the `details` a single request gets with its 423
   * ({lockDate, canOverride, closingPasswordRequired}).
   */
  skipped: Array<{ id: string; reason: string; code?: string; details?: Record<string, unknown> }>;
  targetAccountId: string;
}

/**
 * Move posted amounts out of suspense into a real category account.
 *
 * Uses bulkUpdateTransactions' SOURCE-MOVE arguments (moveFrom/moveTo), not
 * setCategoryAccountId. That matters: the category path only fires when a
 * transaction has exactly one category line and skips splits with
 * reason 'split', whereas the move path re-points every line sitting on the
 * from-account and is explicitly split-safe. Suspense lines are category
 * lines, so a split entry with two suspense lines clears in one call.
 *
 * Consequence to surface in the UI: one call sends EVERY suspense line on a
 * transaction to the same account. Splitting one suspense amount across
 * several categories needs the transaction editor.
 *
 * Modelled on acceptRuleException: the target is validated server-side and a
 * batch that moves nothing raises rather than reporting a silent success.
 */
export async function clearSuspense(
  tenantId: string,
  txnIds: string[],
  targetAccountId: string,
  userId?: string,
  companyId?: string,
  /**
   * Set the header payee in the SAME bulk update as the move, so the two
   * commit together (client-suggestion approval). bulkUpdateTransactions
   * validates the contact belongs to the tenant before touching any row.
   */
  opts: { payeeContactId?: string } = {},
): Promise<ClearSuspenseResult> {
  if (txnIds.length === 0) throw AppError.badRequest('Select at least one transaction.');
  if (txnIds.length > 500) throw AppError.badRequest('Clear at most 500 transactions at a time.');

  const suspenseAccountId = await findSystemAccountId(tenantId, SUSPENSE_TAG);
  if (!suspenseAccountId) {
    throw AppError.badRequest('This company has no suspense account.', 'SUSPENSE_NOT_CONFIGURED');
  }
  if (targetAccountId === suspenseAccountId) {
    throw AppError.badRequest('Pick a category other than the suspense account.', 'SUSPENSE_SELF_TARGET');
  }

  // Never trust the client's account id: it must belong to this tenant, be
  // active, and not be another system role (moving money onto A/R, A/P or a
  // clearing account from this screen is always a mistake).
  const [target] = await db.select({
    id: accounts.id, isActive: accounts.isActive,
    systemTag: accounts.systemTag, detailType: accounts.detailType,
  })
    .from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, targetAccountId)))
    .limit(1);
  if (!target) throw AppError.badRequest('Category account not found.', 'ACCOUNT_NOT_FOUND');
  if (!target.isActive) throw AppError.badRequest('That category account is inactive.', 'ACCOUNT_INACTIVE');
  // Equity roles (owner's draw…) are ordinary categories despite their tag (U-55).
  if (target.systemTag && !isEquityRoleTag(target.systemTag)) {
    throw AppError.badRequest(
      `"${target.systemTag}" is a system account and cannot be a category here.`,
      'SYSTEM_ACCOUNT_TARGET',
    );
  }

  const res = await bulkUpdateTransactions(
    tenantId,
    {
      txnIds, moveFromAccountId: suspenseAccountId, moveToAccountId: targetAccountId,
      ...(opts.payeeContactId ? { setPayeeContactId: opts.payeeContactId } : {}),
    },
    userId,
    companyId,
    // The request's closing date password, or a staff confirmation when the
    // company has none, opens a closed-period transaction here. Both callers
    // (POST /practice/uncategorized/clear and /suggestions/approve) run
    // inside lockContextMiddleware; with no answer the row is skipped.
    { closedPeriodAnswer: true },
  );

  if (res.updated === 0) {
    const reason = res.skipped[0]?.reason ?? 'unknown';
    throw AppError.unprocessableEntity(
      `Nothing could be moved out of suspense (${reason}).`,
      'SUSPENSE_CLEAR_SKIPPED',
      { skipped: res.skipped },
    );
  }

  return { updated: res.updated, skipped: res.skipped, targetAccountId };
}

/** True when this transaction still has a line in suspense. */
export async function hasSuspenseLine(tenantId: string, transactionId: string): Promise<boolean> {
  const suspenseAccountId = await findSystemAccountId(tenantId, SUSPENSE_TAG);
  if (!suspenseAccountId) return false;
  const [row] = await db.select({ id: journalLines.id })
    .from(journalLines)
    .innerJoin(transactions, eq(transactions.id, journalLines.transactionId))
    .where(and(
      eq(journalLines.tenantId, tenantId),
      eq(journalLines.transactionId, transactionId),
      eq(journalLines.accountId, suspenseAccountId),
    ))
    .limit(1);
  return Boolean(row);
}

// ── Payee on an amount in suspense ──────────────────────────────

export interface SetSuspensePayeeResult {
  updated: number;
  /**
   * As ClearSuspenseResult.skipped: a transaction in the closed period that
   * the request did not open has reason `locked`, code TB_PERIOD_LOCKED and
   * `details`. A transaction with no line on the suspense account is
   * `not_in_suspense` and is never touched, whatever the request carries.
   */
  skipped: Array<{ id: string; reason: string; code?: string; details?: Record<string, unknown> }>;
}

/**
 * Set (or clear, with null) the header payee of transactions that have an
 * amount in suspense: tab 2's "Set payee" and a row's Save
 * (suspense-payee-closed-period-v1, owner decision 2026-12-23).
 *
 * The same bulk update as the Transactions list's payee edit, with one
 * difference: like clearSuspense, it lets the request's closed-period answer
 * (the closing date password, or a staff confirmation when the company has
 * none) open a transaction dated on or before the closing date. That answer
 * must not become a way to edit any closed-period entry, so only
 * transactions that really have a line on the suspense account are passed
 * on; the rest are skipped here. Callers run inside lockContextMiddleware.
 */
export async function setSuspensePayee(
  tenantId: string,
  txnIds: string[],
  contactId: string | null,
  userId?: string,
  companyId?: string,
): Promise<SetSuspensePayeeResult> {
  if (txnIds.length === 0) throw AppError.badRequest('Select at least one transaction.');
  if (txnIds.length > 500) throw AppError.badRequest('Change at most 500 transactions at a time.');

  const suspenseAccountId = await findSystemAccountId(tenantId, SUSPENSE_TAG);
  if (!suspenseAccountId) {
    throw AppError.badRequest('This company has no suspense account.', 'SUSPENSE_NOT_CONFIGURED');
  }

  const ids = [...new Set(txnIds)];
  const held = await db.selectDistinct({ id: journalLines.transactionId }).from(journalLines)
    .where(and(
      eq(journalLines.tenantId, tenantId),
      inArray(journalLines.transactionId, ids),
      eq(journalLines.accountId, suspenseAccountId),
    ));
  const inSuspense = new Set(held.map((r) => r.id));
  const skipped: SetSuspensePayeeResult['skipped'] = ids
    .filter((id) => !inSuspense.has(id))
    .map((id) => ({ id, reason: 'not_in_suspense' }));
  if (inSuspense.size === 0) return { updated: 0, skipped };

  const res = await bulkUpdateTransactions(
    tenantId,
    { txnIds: ids.filter((id) => inSuspense.has(id)), setPayeeContactId: contactId },
    userId,
    companyId,
    { closedPeriodAnswer: true },
  );
  return { updated: res.updated, skipped: [...skipped, ...res.skipped] };
}
