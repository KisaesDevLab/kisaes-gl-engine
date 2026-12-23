// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// PORTAL_CATEGORIZE_V1 — the STAFF half. Approve, override or reject the
// categories clients suggested.
//
// Approval reuses the existing posting primitives and writes no ledger code
// of its own:
//   * an unposted bank line -> bankFeedService.categorize, exactly what
//     practice-classification.approveSelected does;
//   * an amount already in suspense -> suspenseService.clearSuspense, which
//     runs ledger.bulkUpdateTransactions.
// Lock dates, void/AJE skips and reconciliation safety therefore come for
// free — that is the whole argument for the reuse.

import { isEquityRoleTag } from '@kis-books/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  clientCategorySuggestions, accounts, bankFeedItems, transactions,
  tenants, companies, portalContacts, users, userTenantAccess, contacts,
  suggestionNotifySettings } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { env } from '../config/env.js';
import * as systemEmail from './system-email.service.js';
import { recordStaffEmail } from './staff-email-audit.service.js';
import { assertNotifyUsersInTenant } from './recurring-doc-request.service.js';
import * as bankFeedService from './bank-feed.service.js';
import * as suspenseService from './suspense.service.js';
import * as classificationService from './practice-classification.service.js';
import type { Submitter, LiveSuggestion } from './portal-categorization.service.js';
import { resolveReviewMode } from './suggestion-review-mode.service.js';
import { sortDirSql } from '../utils/list-query.js';
import { userDisplayNames } from '../utils/user-display-name.js';

export interface SuggestionRow {
  id: string;
  targetKind: string;
  targetId: string;
  suggestedAccountId: string | null;
  suggestedLabel: string | null;
  clientNote: string | null;
  isPersonal: boolean;
  /** The payee the client picked (null for free text or a since-removed contact). */
  suggestedContactId: string | null;
  /** The payee as shown or typed; set whenever there is any payee answer. */
  suggestedContactLabel: string | null;
  /** Live display name of the picked contact, null when free text or gone. */
  suggestedContactName: string | null;
  resolvedContactId: string | null;
  status: string;
  submittedAt: string;
  reviewedAt: string | null;
  /** Display name of whoever answered — a portal contact or a team member. */
  contactName: string;
  submittedBy: 'portal_contact' | 'team_member';
  submittedByUserId: string | null;
  snapshotAmount: string;
  snapshotDate: string;
  snapshotDescription: string | null;
  /** Fields that changed since the client answered. Blocks bulk approval. */
  driftedFields: string[];
  /** The target no longer exists or was handled elsewhere. */
  isStale: boolean;
}

// ── Listing ─────────────────────────────────────────────────────

/**
 * Close pending answers whose target was already handled another way — the
 * bank line was categorized/excluded, or the amount was moved out of suspense
 * by someone other than this approval flow. They used to linger on Client
 * suggested as "Already handled" until someone pressed Dismiss. Closed the
 * same way Dismiss does (status 'stale', so the client is not told it was
 * declined) with resolution 'handled_elsewhere' so the audit trail shows the
 * system did it. Runs before the list and the badge count.
 */
export async function closeHandledSuggestions(tenantId: string, companyId?: string): Promise<number> {
  const conds = [eq(clientCategorySuggestions.tenantId, tenantId), eq(clientCategorySuggestions.status, 'pending')];
  if (companyId) conds.push(eq(clientCategorySuggestions.companyId, companyId));
  const pending = await db.select().from(clientCategorySuggestions).where(and(...conds));
  const staleIds: string[] = [];
  for (const s of pending) {
    if ((await driftFor(tenantId, s)).stale) staleIds.push(s.id);
  }
  if (staleIds.length === 0) return 0;
  const closed = await db.update(clientCategorySuggestions)
    .set({ status: 'stale', resolution: 'handled_elsewhere', reviewedAt: new Date(), updatedAt: new Date() })
    .where(and(
      eq(clientCategorySuggestions.tenantId, tenantId),
      inArray(clientCategorySuggestions.id, staleIds),
      eq(clientCategorySuggestions.status, 'pending'),
    ))
    .returning({ id: clientCategorySuggestions.id });
  for (const r of closed) {
    await auditLog(tenantId, 'update', 'client_category_suggestion', r.id,
      { status: 'pending' }, { status: 'stale', resolution: 'handled_elsewhere' });
  }
  return closed.length;
}

export type SuggestionSortKey = 'date' | 'description' | 'amount' | 'suggested' | 'payee' | 'note' | 'from';

export async function listSuggestions(
  tenantId: string,
  opts: {
    companyId?: string; status?: string; unread?: boolean;
    sortBy?: SuggestionSortKey; sortDir?: 'asc' | 'desc';
    limit?: number; offset?: number;
    /** Do not retire handled answers first (they come back with isStale). For callers that may only read. */
    readOnly?: boolean;
    /** Only these suggestions. */
    ids?: string[];
  } = {},
): Promise<{ rows: SuggestionRow[]; total: number }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);
  if (!opts.readOnly) await closeHandledSuggestions(tenantId, opts.companyId);

  const conds = [eq(clientCategorySuggestions.tenantId, tenantId)];
  if (opts.companyId) conds.push(eq(clientCategorySuggestions.companyId, opts.companyId));
  if (opts.status) conds.push(eq(clientCategorySuggestions.status, opts.status));
  if (opts.ids) conds.push(inArray(clientCategorySuggestions.id, opts.ids));
  // Same predicate and param name as /practice/document-requests?unread=true.
  if (opts.unread) {
    conds.push(eq(clientCategorySuggestions.status, 'pending'));
    conds.push(sql`${clientCategorySuggestions.reviewedAt} IS NULL`);
  }
  const where = and(...conds);

  const counted = await db.select({ n: sql<number>`count(*)::int` })
    .from(clientCategorySuggestions).where(where);

  // Column sort runs in SQL because the list paginates. The display-name
  // expressions mirror how each row is labelled below (contactName etc.).
  const s = clientCategorySuggestions;
  let sortExpr: ReturnType<typeof sql> | null = null;
  switch (opts.sortBy) {
    case 'date': sortExpr = sql`${s.snapshotDate}`; break;
    case 'description': sortExpr = sql`LOWER(${s.snapshotDescription})`; break;
    case 'amount': sortExpr = sql`CAST(${s.snapshotAmount} AS DECIMAL)`; break;
    case 'suggested': sortExpr = sql`LOWER(${s.suggestedLabel})`; break;
    case 'payee': sortExpr = sql`LOWER(COALESCE(${contacts.displayName}, ${s.suggestedContactLabel}))`; break;
    case 'note': sortExpr = sql`LOWER(${s.clientNote})`; break;
    case 'from': sortExpr = sql`LOWER(CASE WHEN ${s.submittedByUserId} IS NOT NULL
        THEN COALESCE(NULLIF(${users.displayName}, ''), ${users.email},
          (SELECT n.display_name || ' (ClientLedger)' FROM transfer_user_names n WHERE n.tenant_id = ${s.tenantId} AND n.user_id = ${s.submittedByUserId}))
        ELSE COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ${portalContacts.firstName}, ${portalContacts.lastName})), ''), ${portalContacts.email}) END)`; break;
  }
  const orderBy = sortExpr
    ? sql`${sortExpr} ${sortDirSql(opts.sortDir, 'asc')} NULLS LAST, ${s.submittedAt} DESC, ${s.id}`
    // Unread first, then newest — the doc-request queue's ordering.
    : sql`(${s.reviewedAt} IS NOT NULL), ${s.submittedAt} DESC, ${s.id}`;

  const rows = await db.select({
    s: clientCategorySuggestions,
    contactEmail: portalContacts.email,
    contactFirst: portalContacts.firstName,
    contactLast: portalContacts.lastName,
    userName: sql<string | null>`COALESCE(${users.displayName}, (SELECT n.display_name || ' (ClientLedger)' FROM transfer_user_names n WHERE n.tenant_id = ${clientCategorySuggestions.tenantId} AND n.user_id = ${clientCategorySuggestions.submittedByUserId}))`,
    userEmail: users.email,
    payeeName: contacts.displayName,
  })
    .from(clientCategorySuggestions)
    .leftJoin(portalContacts, eq(portalContacts.id, clientCategorySuggestions.submittedByContactId))
    .leftJoin(users, eq(users.id, clientCategorySuggestions.submittedByUserId))
    .leftJoin(contacts, and(eq(contacts.id, clientCategorySuggestions.suggestedContactId), eq(contacts.tenantId, clientCategorySuggestions.tenantId)))
    .orderBy(orderBy)
    .where(where)
    .limit(limit).offset(offset);

  const out: SuggestionRow[] = [];
  for (const r of rows) {
    const drift = await driftFor(tenantId, r.s);
    out.push({
      id: r.s.id,
      targetKind: r.s.targetKind,
      targetId: (r.s.bankFeedItemId ?? r.s.transactionId)!,
      suggestedAccountId: r.s.suggestedAccountId,
      suggestedLabel: r.s.suggestedLabel,
      clientNote: r.s.clientNote,
      isPersonal: r.s.isPersonal,
      suggestedContactId: r.s.suggestedContactId ?? null,
      suggestedContactLabel: r.s.suggestedContactLabel ?? null,
      suggestedContactName: r.s.suggestedContactId ? (r.payeeName ?? null) : null,
      resolvedContactId: r.s.resolvedContactId ?? null,
      status: r.s.status,
      submittedAt: r.s.submittedAt.toISOString(),
      reviewedAt: r.s.reviewedAt ? r.s.reviewedAt.toISOString() : null,
      contactName: r.s.submittedByUserId
        ? (r.userName || r.userEmail || 'a former team member')
        : ([r.contactFirst, r.contactLast].filter(Boolean).join(' ') || (r.contactEmail ?? 'a client')),
      submittedBy: r.s.submittedByUserId ? 'team_member' : 'portal_contact',
      submittedByUserId: r.s.submittedByUserId ?? null,
      snapshotAmount: String(r.s.snapshotAmount),
      snapshotDate: r.s.snapshotDate,
      snapshotDescription: r.s.snapshotDescription,
      driftedFields: drift.fields,
      isStale: drift.stale,
    });
  }
  return { rows: out, total: counted[0]?.n ?? 0 };
}

type SuggestionDb = typeof clientCategorySuggestions.$inferSelect;

/**
 * Has the target moved since the client answered?
 *
 * Plaid rewrites amounts as a row goes pending -> posted, so an answer given
 * against $42.50 must not be swept through once the row reads $58.10. Staleness
 * is separate: the target vanished, was excluded, or someone else already
 * categorized it.
 */
async function driftFor(tenantId: string, s: SuggestionDb): Promise<{ fields: string[]; stale: boolean }> {
  const fields: string[] = [];
  if (s.targetKind === 'bank_feed_item' && s.bankFeedItemId) {
    const [item] = await db.select({
      amount: bankFeedItems.amount, feedDate: bankFeedItems.feedDate,
      description: bankFeedItems.description, status: bankFeedItems.status,
    })
      .from(bankFeedItems)
      .where(and(eq(bankFeedItems.tenantId, tenantId), eq(bankFeedItems.id, s.bankFeedItemId)))
      .limit(1);
    if (!item) return { fields, stale: true };
    if (item.status !== 'pending') return { fields, stale: true };
    if (Number(item.amount) !== Number(s.snapshotAmount)) fields.push('amount');
    if (item.feedDate !== s.snapshotDate) fields.push('date');
    return { fields, stale: false };
  }

  if (s.transactionId) {
    const [txn] = await db.select({ status: transactions.status, txnDate: transactions.txnDate })
      .from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, s.transactionId)))
      .limit(1);
    if (!txn || txn.status === 'void') return { fields, stale: true };
    // Someone already moved it out of suspense — not the client's fault.
    if (!(await suspenseService.hasSuspenseLine(tenantId, s.transactionId))) {
      return { fields, stale: true };
    }
    if (txn.txnDate !== s.snapshotDate) fields.push('date');
  }
  return { fields, stale: false };
}

// ── Review actions ──────────────────────────────────────────────

export interface ApproveResult {
  approved: string[];
  /**
   * `reason` is a short key (drifted, stale, no_category...) or the error
   * text. A row refused for the closed period also has
   * `code: 'TB_PERIOD_LOCKED'` and the `details` a single request gets with
   * its 423 (suspense-closed-period-v1), so the caller can ask for the
   * closing date password or the staff confirmation and send it again.
   */
  failed: Array<{ id: string; reason: string; code?: string; details?: Record<string, unknown> }>;
}

/** The closed-period refusal inside an approval error, if that is what it is. */
function closedPeriodRefusal(err: unknown): { code: 'TB_PERIOD_LOCKED'; details?: Record<string, unknown> } | null {
  if (!(err instanceof AppError)) return null;
  const withDetails = (d: unknown) => ({
    code: 'TB_PERIOD_LOCKED' as const,
    ...(d && typeof d === 'object' ? { details: d as Record<string, unknown> } : {}),
  });
  // A feed row: the posting itself answered 423.
  if (err.code === 'TB_PERIOD_LOCKED') return withDetails(err.details);
  // An amount in suspense: clearSuspense reports its one transaction as skipped.
  if (err.code === 'SUSPENSE_CLEAR_SKIPPED') {
    const skipped = (err.details as { skipped?: Array<{ code?: string; details?: unknown }> } | undefined)?.skipped;
    const locked = Array.isArray(skipped) ? skipped.find((s) => s.code === 'TB_PERIOD_LOCKED') : undefined;
    if (locked) return withDetails(locked.details);
  }
  return null;
}

/**
 * Approve suggestions, optionally overriding the client's pick.
 *
 * A drifted row is never posted without `confirmDrift`; it comes back in
 * `failed` with reason 'drifted' so a bulk approve can't silently post an
 * amount the client never saw.
 */
export async function approveSuggestions(
  tenantId: string,
  ids: string[],
  opts: {
    overrideAccountId?: string; overrideContactId?: string; confirmDrift?: boolean;
    /** What to post, by bank line, when the caller showed it first. A line without one is then refused. */
    postings?: ReadonlyMap<string, bankFeedService.ExactPosting>;
  } = {},
  userId?: string,
): Promise<ApproveResult> {
  if (ids.length === 0) throw AppError.badRequest('Select at least one suggestion.');
  if (ids.length > 200) throw AppError.badRequest('Approve at most 200 at a time.');

  if (opts.overrideAccountId) await assertUsableCategory(tenantId, opts.overrideAccountId);
  if (opts.overrideContactId) await assertUsableContact(tenantId, opts.overrideContactId);

  const approved: string[] = [];
  const failed: ApproveResult['failed'] = [];

  for (const id of ids) {
    // Atomic claim. The posting services open their own transactions, so the
    // row cannot be held under FOR UPDATE across the post; this is the same
    // trick bankFeedService.categorize uses on a feed item.
    const claimed = await db.update(clientCategorySuggestions)
      .set({ status: 'approving', updatedAt: new Date() })
      .where(and(
        eq(clientCategorySuggestions.tenantId, tenantId),
        eq(clientCategorySuggestions.id, id),
        eq(clientCategorySuggestions.status, 'pending'),
      ))
      .returning();
    const s = claimed[0];
    if (!s) { failed.push({ id, reason: 'not_pending_or_not_found' }); continue; }

    try {
      const accountId = opts.overrideAccountId ?? s.suggestedAccountId;
      if (!accountId) {
        // "Not sure" and "personal" carry no account: they route the client's
        // note to a human, who overrides with a real one.
        throw new ReviewError(s.isPersonal ? 'personal_needs_account' : 'no_category');
      }

      const drift = await driftFor(tenantId, s);
      if (drift.stale) throw new ReviewError('stale');
      if (drift.fields.length > 0 && !opts.confirmDrift) throw new ReviewError('drifted');

      // The payee: staff override, else the contact the client picked. A
      // free-text name has no id and applies nothing until staff resolve it
      // through the override (quick-add lives in that picker).
      const posting = s.bankFeedItemId ? opts.postings?.get(s.bankFeedItemId) : undefined;
      if (opts.postings && s.bankFeedItemId && posting?.accountId !== accountId) throw new ReviewError('not_shown');
      const contactId = posting ? posting.contactId ?? undefined : opts.overrideContactId ?? s.suggestedContactId ?? undefined;

      let postedTransactionId: string;
      if (s.targetKind === 'bank_feed_item' && s.bankFeedItemId) {
        const txn = posting ? await bankFeedService.postExactly(
          tenantId, s.bankFeedItemId, posting, userId, s.companyId,
        ) : await bankFeedService.categorize(
          tenantId, s.bankFeedItemId, { accountId, contactId }, userId, s.companyId,
          // The account on the screen wins over a split a bank rule staged.
          { ownerChoice: true },
        );
        // Keep Close Review's audit trail consistent, exactly as
        // approveSelected does after categorize.
        await classificationService.stampTransactionId(tenantId, s.bankFeedItemId, txn.id)
          .catch(() => { /* no state row is fine — the posting already happened */ });
        postedTransactionId = txn.id;
      } else {
        // The payee rides in the same bulk update as the move, so the two
        // land in one DB transaction or not at all.
        await suspenseService.clearSuspense(
          tenantId, [s.transactionId!], accountId, userId, s.companyId,
          contactId ? { payeeContactId: contactId } : {},
        );
        // No new transaction and no new number: the money moved in place.
        postedTransactionId = s.transactionId!;
      }

      const accountOverridden = !!opts.overrideAccountId && opts.overrideAccountId !== s.suggestedAccountId;
      const payeeOverridden = !!opts.overrideContactId && opts.overrideContactId !== s.suggestedContactId;
      await db.update(clientCategorySuggestions).set({
        status: 'approved',
        resolution: accountOverridden || payeeOverridden ? 'overridden' : 'accepted_as_suggested',
        resolvedAccountId: accountId,
        resolvedContactId: contactId ?? null,
        postedTransactionId,
        reviewedAt: new Date(), reviewedBy: userId ?? null, updatedAt: new Date(),
      }).where(eq(clientCategorySuggestions.id, id));

      await auditLog(tenantId, 'update', 'client_category_suggestion', id,
        { status: 'pending' },
        { status: 'approved', accountId, contactId: contactId ?? null, postedTransactionId }, userId);
      approved.push(id);
    } catch (err) {
      const reason = err instanceof ReviewError
        ? err.reason
        : err instanceof Error ? err.message : 'unknown_error';
      // Release the claim so the row stays actionable, unless it is genuinely
      // stale, in which case it retires with its own status.
      await db.update(clientCategorySuggestions)
        .set({ status: reason === 'stale' ? 'stale' : 'pending', updatedAt: new Date() })
        .where(eq(clientCategorySuggestions.id, id));
      failed.push({ id, reason, ...(closedPeriodRefusal(err) ?? {}) });
    }
  }
  return { approved, failed };
}

class ReviewError extends Error {
  constructor(public reason: string) { super(reason); }
}

/** The destination must be a real category, never a control/system account. */
export async function assertUsableCategory(tenantId: string, accountId: string): Promise<void> {
  const [a] = await db.select({
    id: accounts.id, isActive: accounts.isActive, systemTag: accounts.systemTag,
  })
    .from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, accountId)))
    .limit(1);
  if (!a) throw AppError.badRequest('Category account not found.', 'ACCOUNT_NOT_FOUND');
  if (!a.isActive) throw AppError.badRequest('That category account is inactive.', 'ACCOUNT_INACTIVE');
  // Equity roles (owner's draw…) are ordinary categories despite their tag (U-55).
  if (a.systemTag && !isEquityRoleTag(a.systemTag)) {
    throw AppError.badRequest('A system account cannot be a category here.', 'SYSTEM_ACCOUNT_TARGET');
  }
}

/** An override payee must be a live contact of this tenant. */
export async function assertUsableContact(tenantId: string, contactId: string): Promise<void> {
  const [c] = await db.select({ id: contacts.id, isActive: contacts.isActive })
    .from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId)))
    .limit(1);
  if (!c) throw AppError.badRequest('Payee contact not found.', 'CONTACT_NOT_FOUND');
  if (!c.isActive) throw AppError.badRequest('That payee contact is inactive.', 'CONTACT_INACTIVE');
}

export async function rejectSuggestions(
  tenantId: string, ids: string[], reason: string, userId?: string,
): Promise<{ rejected: string[] }> {
  if (!reason.trim()) throw AppError.badRequest('Give the client a reason.', 'REASON_REQUIRED');
  const res = await db.update(clientCategorySuggestions)
    .set({
      status: 'rejected', rejectionReason: reason.trim(), resolution: 'rejected',
      reviewedAt: new Date(), reviewedBy: userId ?? null, updatedAt: new Date(),
    })
    .where(and(
      eq(clientCategorySuggestions.tenantId, tenantId),
      inArray(clientCategorySuggestions.id, ids),
      eq(clientCategorySuggestions.status, 'pending'),
    ))
    .returning({ id: clientCategorySuggestions.id });
  for (const r of res) {
    await auditLog(tenantId, 'update', 'client_category_suggestion', r.id,
      { status: 'pending' }, { status: 'rejected', reason }, userId);
  }
  return { rejected: res.map((r) => r.id) };
}

/**
 * Retire suggestions without posting anything and without telling the client.
 * For answers staff already recorded by hand: it is not the client's fault, so
 * it reuses 'stale' (no "declined" message) and marks the resolution so the
 * audit trail shows a person chose it.
 */
export async function dismissSuggestions(
  tenantId: string, ids: string[], userId?: string,
): Promise<{ dismissed: string[] }> {
  if (ids.length === 0) throw AppError.badRequest('Select at least one suggestion.');
  const res = await db.update(clientCategorySuggestions)
    .set({
      status: 'stale', resolution: 'dismissed',
      reviewedAt: new Date(), reviewedBy: userId ?? null, updatedAt: new Date(),
    })
    .where(and(
      eq(clientCategorySuggestions.tenantId, tenantId),
      inArray(clientCategorySuggestions.id, ids),
      eq(clientCategorySuggestions.status, 'pending'),
    ))
    .returning({ id: clientCategorySuggestions.id });
  for (const r of res) {
    await auditLog(tenantId, 'update', 'client_category_suggestion', r.id,
      { status: 'pending' }, { status: 'stale', resolution: 'dismissed' }, userId);
  }
  return { dismissed: res.map((r) => r.id) };
}

/**
 * Clear the unread badge without approving. A bookkeeper who has looked but
 * is not ready to post should not keep seeing a red count.
 */
export async function markReviewed(
  tenantId: string, ids: string[] | null, companyId: string | null, userId?: string,
): Promise<{ marked: number }> {
  const conds = [
    eq(clientCategorySuggestions.tenantId, tenantId),
    eq(clientCategorySuggestions.status, 'pending'),
    sql`${clientCategorySuggestions.reviewedAt} IS NULL`,
  ];
  if (ids && ids.length > 0) conds.push(inArray(clientCategorySuggestions.id, ids));
  if (companyId) conds.push(eq(clientCategorySuggestions.companyId, companyId));

  const res = await db.update(clientCategorySuggestions)
    .set({ reviewedAt: new Date(), reviewedBy: userId ?? null, updatedAt: new Date() })
    .where(and(...conds))
    .returning({ id: clientCategorySuggestions.id });
  return { marked: res.length };
}

/** Count for the dashboard badge — the partial-index predicate exactly. */
export async function countUnread(tenantId: string, companyId?: string): Promise<number> {
  await closeHandledSuggestions(tenantId, companyId);
  const conds = [
    eq(clientCategorySuggestions.tenantId, tenantId),
    eq(clientCategorySuggestions.status, 'pending'),
    sql`${clientCategorySuggestions.reviewedAt} IS NULL`,
  ];
  if (companyId) conds.push(eq(clientCategorySuggestions.companyId, companyId));
  const [row] = await db.select({ n: sql<number>`count(*)::int` })
    .from(clientCategorySuggestions).where(and(...conds));
  return row?.n ?? 0;
}

// ── Notification ────────────────────────────────────────────────

function idsOf(v: unknown): string[] {
  return Array.isArray(v) ? (v as unknown[]).filter((x): x is string => typeof x === 'string') : [];
}

/**
 * The per-client notify list for the "client categorized N transactions"
 * email (migration 0203). No row = empty = no email.
 */
export async function getSuggestionNotifyList(tenantId: string): Promise<string[]> {
  const row = await db.query.suggestionNotifySettings.findFirst({
    where: eq(suggestionNotifySettings.tenantId, tenantId),
  });
  return idsOf(row?.notifyUserIds);
}

/**
 * Replace the notify list. Every id must be an active STAFF user with active
 * access to this client (same rule as the doc-request notify list), so the
 * email can never be pointed at a client-type user or an unrelated firm.
 */
export async function setSuggestionNotifyList(
  tenantId: string, userIds: string[], actorUserId: string,
): Promise<string[]> {
  const ids = await assertNotifyUsersInTenant(tenantId, userIds);
  const before = await db.query.suggestionNotifySettings.findFirst({
    where: eq(suggestionNotifySettings.tenantId, tenantId),
  });
  const now = new Date();
  await db.insert(suggestionNotifySettings)
    .values({ tenantId, notifyUserIds: ids, updatedBy: actorUserId, updatedAt: now })
    .onConflictDoUpdate({
      target: suggestionNotifySettings.tenantId,
      set: { notifyUserIds: ids, updatedBy: actorUserId, updatedAt: now },
    });
  await auditLog(
    tenantId, before ? 'update' : 'create', 'suggestion_notify_settings', tenantId,
    before ? { notifyUserIds: idsOf(before.notifyUserIds) } : null,
    { notifyUserIds: ids },
    actorUserId,
  );
  return ids;
}

/**
 * Tell staff a client (or a team member) suggested categories. Goes ONLY to
 * the client's notify list (getSuggestionNotifyList); an empty list sends
 * nothing — the suggestions still show as unread on Uncategorized. Contract
 * copied from notifyStaffOfSubmission: never throws, re-validates recipients
 * (active staff with active access) at send time, logs structured JSON.
 * One email per batch, not per answer; never to the team member who
 * submitted.
 */
export async function notifyStaffOfSuggestions(
  tenantId: string,
  companyId: string,
  submitter: Submitter,
  count: number,
): Promise<{ sent: number; skipped: string | null }> {
  const contactId = 'contactId' in submitter ? submitter.contactId : null;
  const submitterUserId = 'userId' in submitter ? submitter.userId : null;
  const log = (event: string, extra: Record<string, unknown> = {}) => {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      level: event === 'error' ? 'warn' : 'info',
      component: 'client-suggestion-notify',
      event, tenantId, companyId, contactId, submitterUserId, count, ...extra,
    }));
  };
  try {
    const listed = (await getSuggestionNotifyList(tenantId)).filter((id) => id !== submitterUserId);
    if (listed.length === 0) return { sent: 0, skipped: 'no_recipients' };
    if (!(await systemEmail.isSmtpConfigured())) return { sent: 0, skipped: 'smtp_not_configured' };

    // Membership is re-checked HERE, not when the list was saved: a staffer
    // removed from the client since then must stop receiving their data.
    const recipients = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .innerJoin(userTenantAccess, eq(userTenantAccess.userId, users.id))
      .where(and(
        eq(userTenantAccess.tenantId, tenantId),
        eq(userTenantAccess.isActive, true),
        inArray(users.id, listed),
        eq(users.isActive, true),
        sql`${users.userType} NOT IN ('client', 'agent')`,
      ));
    if (recipients.length === 0) return { sent: 0, skipped: 'no_eligible_recipients' };
    // Only used to word the link (Practice vs Banking), not to pick people.
    const { managedByFirm } = await resolveReviewMode(tenantId, recipients[0]!.id, undefined, false);

    const [tenant, company, contact, submitterUser] = await Promise.all([
      db.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { name: true } }),
      db.query.companies.findFirst({ where: eq(companies.id, companyId), columns: { businessName: true } }),
      contactId ? db.query.portalContacts.findFirst({ where: eq(portalContacts.id, contactId) }) : Promise.resolve(null),
      submitterUserId ? db.query.users.findFirst({ where: eq(users.id, submitterUserId), columns: { displayName: true, email: true } }) : Promise.resolve(null),
    ]);
    const isTeam = !!submitterUserId;
    const contactName = isTeam
      ? (submitterUser?.displayName || submitterUser?.email || 'a team member')
      : ([contact?.firstName, contact?.lastName].filter(Boolean).join(' ') || contact?.email || 'a client contact');
    const clientName = tenant?.name ?? 'a client';
    const plural = count === 1 ? '' : 's';
    const subject = isTeam
      ? `${clientName}: team member ${contactName} suggested categories for ${count} transaction${plural}`
      : `${clientName}: ${contactName} categorized ${count} transaction${plural}`;
    const base = env.PUBLIC_URL.replace(/\/+$/, '');
    const reviewSpot = managedByFirm ? 'Practice → Uncategorized → Client suggested' : 'Banking → Uncategorized → Suggested';
    const url = managedByFirm
      ? `${base}/practice/uncategorized?tab=client-suggested&filter=unread`
      : `${base}/banking/uncategorized?tab=suggested`;
    const lines = [
      isTeam
        ? `${contactName} suggested categories from Banking → Uncategorized.`
        : `${contactName} suggested categories through the client portal.`,
      '',
      `Client: ${clientName}${company?.businessName ? ` — ${company.businessName}` : ''}`,
      `Answers: ${count}`,
      `Received: ${new Date().toLocaleString('en-US', { timeZone: 'UTC' })} UTC`,
      '',
      `Nothing has posted. Open ${reviewSpot} to approve,`,
      'override or send them back.',
      'If you are signed in to a different client, switch to this client first.',
    ];

    let sent = 0;
    const sentTo: string[] = [];
    for (const u of recipients) {
      try {
        await systemEmail.sendActionEmail({
          to: u.email, subject, bodyText: lines.join('\n'),
          cta: { label: 'Review suggestions', url },
        });
        sent += 1;
        sentTo.push(u.id);
      } catch (e) {
        log('error', { userId: u.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    await recordStaffEmail({
      tenantId, kind: 'client_suggestions', subject, recipientUserIds: sentTo,
      sourceEntityType: contactId ? 'portal_contact' : 'user',
      sourceEntityId: contactId ?? submitterUserId,
      ...(submitterUserId ? { actorUserId: submitterUserId } : {}),
    });
    log('sent', { sent, recipients: recipients.length });
    return { sent, skipped: null };
  } catch (e) {
    log('error', { error: e instanceof Error ? e.message : String(e) });
    return { sent: 0, skipped: 'error' };
  }
}

/**
 * Display names for the submitters of a set of live suggestions — one users
 * query + one portal_contacts query, never per row. Used to decorate the
 * in-suspense list with "a teammate already suggested X".
 */
export async function submitterNames(
  live: Iterable<LiveSuggestion>,
  /** The suggestions' tenant: names-only people of a transfer file show as "Name (ClientLedger)" (U-284). */
  tenantId?: string,
): Promise<{ users: Map<string, string>; contacts: Map<string, string> }> {
  const userIds = new Set<string>();
  const contactIds = new Set<string>();
  for (const l of live) {
    if (l.submittedByUserId) userIds.add(l.submittedByUserId);
    if (l.submittedByContactId) contactIds.add(l.submittedByContactId);
  }
  const out = { users: new Map<string, string>(), contacts: new Map<string, string>() };
  if (userIds.size > 0 && tenantId) {
    out.users = await userDisplayNames(tenantId, userIds);
  } else if (userIds.size > 0) {
    const rows = await db.select({ id: users.id, displayName: users.displayName, email: users.email })
      .from(users).where(inArray(users.id, [...userIds]));
    for (const r of rows) out.users.set(r.id, r.displayName || r.email);
  }
  if (contactIds.size > 0) {
    const rows = await db.select({
      id: portalContacts.id, first: portalContacts.firstName, last: portalContacts.lastName, email: portalContacts.email,
    }).from(portalContacts).where(inArray(portalContacts.id, [...contactIds]));
    for (const r of rows) out.contacts.set(r.id, [r.first, r.last].filter(Boolean).join(' ') || r.email || 'a client');
  }
  return out;
}
