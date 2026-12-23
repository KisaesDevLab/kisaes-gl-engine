// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Practice -> Uncategorized: one screen for everything not yet classified.
//
//   1. "Not posted"      bank-feed rows still at status='pending'
//   2. "In suspense"     posted transactions with a line on the suspense account
//   3. "Client suggested" categories portal contacts proposed (Phase C)
//
// A row travels 1 -> 2 when staff post it to suspense, and leaves 2 when
// staff pick a real category. Nothing here posts on its own.
//
// Guard stack is the practice-router convention plus one extra step:
// requireResource('banking'). The flag gate alone would let a bookkeeper
// whose permission matrix denies banking move money from this page, and
// every action here writes to the general ledger.
//
// Two audiences share this router (services/suggestion-review-mode.service):
//   * REVIEWERS — staff of the firm managing the books, or the owner of
//     self-managed books — reach every route.
//   * everyone else on the tenant (Banking → Uncategorized) may only READ
//     the lists and SUGGEST via /team/*; the posting and approval routes
//     carry requireSuggestionReviewer and answer 403 SUGGEST_ONLY_MODE.

import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import { companyContext } from '../middleware/company.js';
import { requirePracticeAccess, requireSuggestionReviewer } from '../middleware/practice-access.js';
import { requireResource } from '../middleware/permission.js';
import { validate } from '../middleware/validate.js';
import { auditLog } from '../middleware/audit.js';
import { closingPasswordLimiter, countOnlyWrongClosingPassword } from '../middleware/closing-password-limiter.js';
import { lockContextMiddleware, getLockContext } from '../services/lock-context.js';
import { precheckClosingPassword } from '../services/closing-password.service.js';
import * as suspenseService from '../services/suspense.service.js';
import * as bankFeedService from '../services/bank-feed.service.js';
import * as suggestionReview from '../services/client-suggestion-review.service.js';
import * as helpRequest from '../services/categorize-help-request.service.js';
import * as categorization from '../services/portal-categorization.service.js';
import { resolveReviewMode } from '../services/suggestion-review-mode.service.js';
import { db } from '../db/index.js';
import { sql } from 'drizzle-orm';
import { pickEnum } from '../utils/list-query.js';

export const uncategorizedRouter = Router();
uncategorizedRouter.use(authenticate);
uncategorizedRouter.use(companyContext);
uncategorizedRouter.use(requirePracticeAccess('UNCATEGORIZED_REVIEW_V1'));
uncategorizedRouter.use(requireResource('banking'));

/**
 * Attachment counts keyed by record id, for one page of rows.
 *
 * `attachableType` is the caller's business: bank-feed rows use
 * 'bank_feed_items', while a POSTED transaction's attachments live under its
 * own txn_type ('expense', 'deposit', ...), which is the convention
 * TransactionDetail uses. Passing the wrong one silently returns zeroes.
 */
async function attachmentCountsFor(
  tenantId: string, attachableType: string, ids: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const rows = await db.execute<{ attachable_id: string; n: string }>(sql`
    SELECT attachable_id, COUNT(*)::text AS n
    FROM attachments
    WHERE tenant_id = ${tenantId}
      AND attachable_type = ${attachableType}
      AND attachable_id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
    GROUP BY attachable_id
  `);
  for (const r of rows.rows as Array<{ attachable_id: string; n: string }>) {
    out.set(r.attachable_id, Number(r.n));
  }
  return out;
}

// Column sorts are whitelisted here and again in the services; an unknown key
// falls back to the default order rather than erroring.
const SORT_DIRS = ['asc', 'desc'] as const;
const UNPOSTED_SORT_KEYS = ['feedDate', 'checkNumber', 'payee', 'description', 'amount'] as const;
const SUSPENSE_SORT_KEYS = ['txnDate', 'checkNumber', 'payee', 'memo', 'amount'] as const;
const SUGGESTION_SORT_KEYS = ['date', 'description', 'amount', 'suggested', 'payee', 'note', 'from'] as const;

function optionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function optionalInt(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

// GET /summary — the header strip: suspense balance + both backlog counts.
// Deliberately read-only; opening the page must never mint the account.
uncategorizedRouter.get('/summary', async (req, res) => {
  const summary = await suspenseService.getSuspenseSummary(req.tenantId, req.companyId);
  res.json(summary);
});

// GET /mode — which audience the caller is (see the header). The web reads
// this to decide between the Practice page and Banking → Uncategorized, and
// to show the owner's Suggested tab on self-managed books.
uncategorizedRouter.get('/mode', async (req, res) => {
  res.json(await resolveReviewMode(req.tenantId, req.userId, req.userRole, !!req.isSuperAdmin));
});

// ── Who gets the "client categorized N transactions" email ──
// Per client (tenant). Empty = nobody is emailed; suggestions still show as
// unread here. Reviewers only — the same people who act on the suggestions.
const notifySettingsSchema = z.object({
  notifyUserIds: z.array(z.string().uuid()).max(200),
});
uncategorizedRouter.get('/notify-settings', requireSuggestionReviewer, async (req, res) => {
  res.json({ notifyUserIds: await suggestionReview.getSuggestionNotifyList(req.tenantId) });
});
uncategorizedRouter.put('/notify-settings', requireSuggestionReviewer, validate(notifySettingsSchema), async (req, res) => {
  const ids = await suggestionReview.setSuggestionNotifyList(req.tenantId, req.body.notifyUserIds as string[], req.userId);
  res.json({ notifyUserIds: ids });
});

// ── Team members: suggest a category (Banking → Uncategorized) ──
// The same write path the client portal uses, with the tenant user as the
// submitter. Only amounts already in suspense may be answered here; nothing
// posts until a reviewer approves.

// GET /team/categories — the portal's sanitized picker (no AR/AP/system
// accounts), grouped for a plain <select>.
uncategorizedRouter.get('/team/categories', async (req, res) => {
  res.json({ categories: await categorization.listPortalCategories(req.tenantId, req.companyId) });
});

const teamSuggestSchema = z.object({
  items: z.array(z.object({
    targetId: z.string().uuid(),
    categoryId: z.union([z.string().uuid(), z.literal('personal'), z.literal('not_sure')]),
    note: z.string().max(2000).optional(),
    // Same payee answer the portal takes; shares the write path.
    contactId: z.string().uuid().optional(),
    contactLabel: z.string().trim().max(120).optional(),
  })).min(1).max(100),
});
uncategorizedRouter.post('/team/suggest', validate(teamSuggestSchema), async (req, res) => {
  const items = (req.body.items as Array<{ targetId: string; categoryId: string; note?: string; contactId?: string; contactLabel?: string }>)
    .map((i) => ({ ...i, targetKind: 'transaction' as const }));
  const result = await categorization.submitSuggestionsAs(
    req.tenantId, req.companyId, { userId: req.userId }, items, { allowedTargetKinds: ['transaction'] },
  );
  if (result.accepted.length > 0) {
    await auditLog(
      req.tenantId, 'create', 'client_category_suggestion', null, null,
      { accepted: result.accepted.length, failed: result.failed.length, submittedBy: 'team_member' },
      req.userId,
    );
    // Fire and forget: an SMTP outage must never fail the submission.
    void suggestionReview.notifyStaffOfSuggestions(
      req.tenantId, req.companyId, { userId: req.userId }, result.accepted.length,
    ).catch(() => { /* the notifier logs */ });
  }
  res.status(201).json(result);
});

// DELETE /team/suggest/:id — withdraw your own still-pending answer.
uncategorizedRouter.delete('/team/suggest/:id', async (req, res) => {
  await categorization.withdrawSuggestionAs(
    req.tenantId, { userId: req.userId }, req.params['id']!, req.companyId,
  );
  res.json({ withdrawn: true });
});

// GET /unposted — tab 1. Bank-feed rows nobody has dealt with yet.
// Reuses the bank feed's own list query so this page and /banking/feed can
// never disagree about what "actionable" means.
uncategorizedRouter.get('/unposted', async (req, res) => {
  const result = await bankFeedService.list(req.tenantId, {
    status: 'pending',
    actionableOnly: true,
    bankConnectionId: optionalString(req.query['bankConnectionId']),
    startDate: optionalString(req.query['startDate']),
    endDate: optionalString(req.query['endDate']),
    search: optionalString(req.query['search']),
    sortBy: pickEnum(req.query['sortBy'], UNPOSTED_SORT_KEYS),
    sortDir: pickEnum(req.query['sortDir'], SORT_DIRS),
    limit: Math.min(Math.max(optionalInt(req.query['limit'], 50), 1), 500),
    offset: optionalInt(req.query['offset'], 0),
    ruleOnly: false,
  });

  // Attachment counts for the rows on THIS page only — one extra query rather
  // than one per row, and bankFeedService.list stays untouched so the main
  // Bank Feed page is unaffected.
  //
  // `list()` returns { data, total }, NOT { items }. Reading `.items` here
  // silently yielded [] and then overwrote the response with it, so this tab
  // rendered nothing however many rows existed — and a receipt a client
  // attached from the portal showed a count nobody could see. Typing did not
  // catch it because the cast invented the key it was looking for.
  const items = result.data;
  const counts = await attachmentCountsFor(
    req.tenantId, 'bank_feed_items', items.map((i) => i.id),
  );
  res.json({
    total: result.total,
    items: items.map((i) => ({ ...i, attachmentCount: counts.get(i.id) ?? 0 })),
  });
});

// GET /in-suspense — tab 2. Posted transactions still sitting in suspense.
uncategorizedRouter.get('/in-suspense', async (req, res) => {
  const result = await suspenseService.listInSuspense(req.tenantId, {
    companyId: req.companyId,
    startDate: optionalString(req.query['startDate']),
    endDate: optionalString(req.query['endDate']),
    search: optionalString(req.query['search']),
    sortBy: pickEnum(req.query['sortBy'], SUSPENSE_SORT_KEYS),
    sortDir: pickEnum(req.query['sortDir'], SORT_DIRS),
    limit: Math.min(optionalInt(req.query['limit'], 50), 500),
    offset: optionalInt(req.query['offset'], 0),
  });
  // ?includeSuggestions=true — decorate each row with the live suggestion
  // (if any), so Banking → Uncategorized can show "Sent · awaiting review"
  // and the Practice tab can show "a teammate already suggested X".
  if (req.query['includeSuggestions'] === 'true' && result.rows.length > 0) {
    const live = await categorization.liveSuggestionsFor(req.tenantId, result.rows.map((r) => r.transactionId));
    const names = await suggestionReview.submitterNames(live.values(), req.tenantId);
    const rows = result.rows.map((r) => {
      const l = live.get(r.transactionId);
      const pendingSuggestion = l ? {
        id: l.id,
        label: l.label,
        note: l.note,
        payeeLabel: l.payeeLabel,
        isPersonal: l.isPersonal,
        submittedBy: l.submittedByUserId ? 'team_member' : 'portal_contact',
        submittedByUserId: l.submittedByUserId,
        submittedByName: l.submittedByUserId
          ? (names.users.get(l.submittedByUserId) ?? 'a former team member')
          : (l.submittedByContactId ? (names.contacts.get(l.submittedByContactId) ?? 'a client') : 'a client'),
      } : null;
      return { ...r, pendingSuggestion };
    });
    res.json({ ...result, rows });
    return;
  }
  res.json(result);
});

// POST /post-to-suspense — move tab 1 rows into tab 2 so the bank
// reconciles. The destination is resolved by role server-side.
// Closed period: the same handshake as POST /banking/feed/bulk-post-to-suspense
// (feed-closing-date-v1). Optional `closingPassword` (taken out of the body
// by lockContextMiddleware, after the limiter has counted it) or a staff
// `overrideConfirmed: true` when the company has no closing date password.
// A wrong password is 403 CLOSING_PASSWORD_INVALID before anything posts; a
// closed-period line without an answer comes back in `failures` with code
// TB_PERIOD_LOCKED and its details.
const postToSuspenseSchema = z.object({
  feedItemIds: z.array(z.string().uuid()).min(1).max(500),
  overrideConfirmed: z.boolean().optional(),
});
uncategorizedRouter.post('/post-to-suspense', requireSuggestionReviewer, closingPasswordLimiter, lockContextMiddleware, validate(postToSuspenseSchema), async (req, res) => {
  await precheckClosingPassword(req.tenantId, req.companyId, getLockContext());
  const result = await suspenseService.postFeedItemsToSuspense(
    req.tenantId, req.body.feedItemIds, req.userId, req.companyId,
  );
  await auditLog(
    req.tenantId, 'update', 'bank_feed_post_to_suspense', null, null,
    { posted: result.posted, skipped: result.skipped.length, failed: result.failures.length },
    req.userId,
  );
  res.json(result);
});

// POST /clear — tab 2's bulk action. Moves every suspense line on each
// transaction onto a real category account.
// Closed period (suspense-closed-period-v1, owner decision 2026-12-22): the
// same handshake as /post-to-suspense above. A transaction dated on or
// before the closing date is left alone and reported in `skipped` as
// {id, reason: 'locked', code: 'TB_PERIOD_LOCKED', details: {lockDate,
// canOverride, closingPasswordRequired}} (when nothing moved at all, in the
// 422 SUSPENSE_CLEAR_SKIPPED details.skipped). Sent again with
// `closingPassword`, or a staff `overrideConfirmed: true` when the company
// has no closing date password, it moves and the override is audited. A
// wrong password is 403 CLOSING_PASSWORD_INVALID before anything moves.
const clearSchema = z.object({
  transactionIds: z.array(z.string().uuid()).min(1).max(500),
  accountId: z.string().uuid(),
  overrideConfirmed: z.boolean().optional(),
});
uncategorizedRouter.post('/clear', requireSuggestionReviewer, closingPasswordLimiter, lockContextMiddleware, validate(clearSchema), async (req, res) => {
  // Only a wrong password is a strike for the limiter: the other refusals
  // here (422 nothing moved, a bad category) say nothing about the password.
  const result = await countOnlyWrongClosingPassword(res, async () => {
    await precheckClosingPassword(req.tenantId, req.companyId, getLockContext());
    return suspenseService.clearSuspense(
      req.tenantId, req.body.transactionIds, req.body.accountId, req.userId, req.companyId,
    );
  });
  await auditLog(
    req.tenantId, 'update', 'suspense_clear', null, null,
    { updated: result.updated, skipped: result.skipped.length, accountId: req.body.accountId },
    req.userId,
  );
  res.json(result);
});

// POST /set-payee — tab 2's "Set payee" and the payee half of a row's Save:
// the header payee of transactions that have an amount in suspense
// (`contactId` null clears it). Answers 200 {updated, skipped} like
// POST /transactions/bulk-update, which the screen used before and which
// still skips a closed-period transaction whatever the request carries.
// Closed period (suspense-payee-closed-period-v1, owner decision
// 2026-12-23): the same handshake as /clear above. A transaction dated on
// or before the closing date comes back in `skipped` as {id, reason:
// 'locked', code: 'TB_PERIOD_LOCKED', details}; sent again with
// `closingPassword`, or a staff `overrideConfirmed: true` when the company
// has no closing date password, its payee is set and the override is
// audited. A wrong password is 403 CLOSING_PASSWORD_INVALID before anything
// changes. Only transactions with a line on the suspense account are
// touched; any other id is skipped as `not_in_suspense`.
const setPayeeSchema = z.object({
  transactionIds: z.array(z.string().uuid()).min(1).max(500),
  contactId: z.string().uuid().nullable(),
  overrideConfirmed: z.boolean().optional(),
});
uncategorizedRouter.post('/set-payee', requireSuggestionReviewer, closingPasswordLimiter, lockContextMiddleware, validate(setPayeeSchema), async (req, res) => {
  const result = await countOnlyWrongClosingPassword(res, async () => {
    await precheckClosingPassword(req.tenantId, req.companyId, getLockContext());
    return suspenseService.setSuspensePayee(
      req.tenantId, req.body.transactionIds, req.body.contactId, req.userId, req.companyId,
    );
  });
  await auditLog(
    req.tenantId, 'update', 'suspense_set_payee', null, null,
    { updated: result.updated, skipped: result.skipped.length, contactId: req.body.contactId },
    req.userId,
  );
  res.json(result);
});

// ── Asking the client for help ──────────────────────────────────
// Sends the portal contacts who may suggest categories for this company an
// email and/or text asking them to log in and answer "What was this?". A
// notice only — nothing here touches the ledger. Lives on this router so it
// carries the same flag + banking guards as the screen it is pressed from.

// GET /help-request/recipients — who would receive it, and whether they
// would find anything when they log in (queue count, portal flag, SMS).
uncategorizedRouter.get('/help-request/recipients', async (req, res) => {
  const view = await helpRequest.listHelpRecipients(req.tenantId, req.companyId);
  res.json(view);
});

const helpRequestSchema = z.object({
  contactIds: z.array(z.string().uuid()).min(1).max(100),
  channels: z.array(z.enum(['email', 'sms'])).min(1).max(2),
  note: z.string().max(1000).optional(),
  confirmEmpty: z.boolean().optional(),
  // Same send, reminder wording (POST /help-request stays one route so the
  // flag, company scope and audit trail cannot drift apart).
  reminder: z.boolean().optional(),
});
uncategorizedRouter.post('/help-request', validate(helpRequestSchema), async (req, res) => {
  const result = await helpRequest.sendHelpRequest(
    req.tenantId, req.companyId, req.userId, req.body,
  );
  res.json(result);
});

// ── Tab 3: categories clients suggested ─────────────────────────
// Nothing here posted on its own. Approving runs the same primitives the
// rest of the app uses, so lock dates and reconciliation safety apply.

// GET /suggestions?companyId&status&unread=true&limit&offset
// `unread=true` is the same param name and predicate as
// /practice/document-requests, so the deep links match.
uncategorizedRouter.get('/suggestions', requireSuggestionReviewer, async (req, res) => {
  const result = await suggestionReview.listSuggestions(req.tenantId, {
    companyId: req.companyId,
    status: optionalString(req.query['status']),
    unread: req.query['unread'] === 'true',
    sortBy: pickEnum(req.query['sortBy'], SUGGESTION_SORT_KEYS),
    sortDir: pickEnum(req.query['sortDir'], SORT_DIRS),
    limit: Math.min(optionalInt(req.query['limit'], 50), 500),
    offset: optionalInt(req.query['offset'], 0),
  });
  res.json(result);
});

// POST /suggestions/approve — accept the client's pick, or override it.
// A row whose amount or date moved since the client answered comes back in
// `failed` as 'drifted' unless confirmDrift is set, so a bulk approve can
// never quietly post an amount nobody reviewed.
const approveSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
  overrideAccountId: z.string().uuid().optional(),
  overrideContactId: z.string().uuid().optional(),
  confirmDrift: z.boolean().optional(),
  overrideConfirmed: z.boolean().optional(),
});
// Closed period (suspense-closed-period-v1): as /clear. A refused row comes
// back in `failed` with code TB_PERIOD_LOCKED and its details; optional
// `closingPassword` / `overrideConfirmed` open it.
uncategorizedRouter.post('/suggestions/approve', requireSuggestionReviewer, closingPasswordLimiter, lockContextMiddleware, validate(approveSchema), async (req, res) => {
  await precheckClosingPassword(req.tenantId, req.companyId, getLockContext());
  const result = await suggestionReview.approveSuggestions(
    req.tenantId, req.body.ids,
    { overrideAccountId: req.body.overrideAccountId, overrideContactId: req.body.overrideContactId, confirmDrift: req.body.confirmDrift },
    req.userId,
  );
  res.json(result);
});

const rejectSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
  reason: z.string().min(1).max(1000),
});
uncategorizedRouter.post('/suggestions/reject', requireSuggestionReviewer, validate(rejectSchema), async (req, res) => {
  const result = await suggestionReview.rejectSuggestions(
    req.tenantId, req.body.ids, req.body.reason, req.userId,
  );
  res.json(result);
});

// POST /suggestions/dismiss — retire without posting or telling the client
// (staff already recorded it by hand).
const dismissSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
});
uncategorizedRouter.post('/suggestions/dismiss', requireSuggestionReviewer, validate(dismissSchema), async (req, res) => {
  const result = await suggestionReview.dismissSuggestions(req.tenantId, req.body.ids, req.userId);
  res.json(result);
});

// POST /suggestions/mark-reviewed — clear the unread badge without posting.
const markReviewedSchema = z.object({
  ids: z.array(z.string().uuid()).max(500).optional(),
});
uncategorizedRouter.post('/suggestions/mark-reviewed', requireSuggestionReviewer, validate(markReviewedSchema), async (req, res) => {
  const result = await suggestionReview.markReviewed(
    req.tenantId, req.body.ids ?? null, req.companyId ?? null, req.userId,
  );
  res.json(result);
});
