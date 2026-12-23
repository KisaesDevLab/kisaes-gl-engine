// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router, type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  bankFeedFiltersSchema, categorizeSchema, matchSchema, assignSchema, bulkAssignSchema, bulkSetContactSchema,
  startReconciliationSchema, updateReconciliationLinesSchema, updateReconciliationSchema, bankImportSchema,
  refreshReconciliationSchema, undoReconciliationSchema, reconciliationViewQuerySchema,
  bulkApproveSchema, bulkCategorizeSchema, bulkExcludeSchema, bulkRecleanseSchema,
  bulkPostToSuspenseSchema,
  bulkReprocessRulesSchema,
  createManualConnectionSchema, updateFeedItemSchema, bankStatementFiltersSchema,
  confirmStatementLineSchema, createFromStatementLineSchema, importOfxStatementSchema,
  feedDuplicateDecisionSchema, bankFeedCountsQuerySchema, feedSplitsSchema,
  feedPostDateSchema, feedPostCheckNumberSchema, bulkSetTagSchema, fillPayeesSchema, cleanNamesSchema,
  can,
} from '@kis-books/shared';
import { AppError } from '../utils/errors.js';
import { isHiddenAccount } from '../services/visibility.js';
import { authenticate } from '../middleware/auth.js';
import { requirePermission, requireResource, resolvePermissionsForRequest } from '../middleware/permission.js';
import { companyContext } from '../middleware/company.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { idempotent } from '../middleware/idempotent.js';
import * as importBatchService from '../services/bank-import/import-batch.service.js';
import { bankIdentityOf, IDENTITY_FIELD_MAX, type RawBankIdentity } from '../services/bank-import/link-key.js';
import { db as bankImportDb } from '../db/index.js';
import type { Request as ExpressRequest, Response as ExpressResponse, NextFunction as ExpressNext } from 'express';
import * as bankConnectionService from '../services/bank-connection.service.js';
import * as bankFeedService from '../services/bank-feed.service.js';
import * as ledgerService from '../services/ledger.service.js';
import * as depositSuggestions from '../services/deposit-suggestions.service.js';
import * as feedTransfer from '../services/bank-feed-transfer.service.js';
import * as feedDeposit from '../services/bank-feed-deposit.service.js';
import * as feedAccept from '../services/bank-feed-accept.service.js';
import { fillPayees } from '../services/bank-feed-fill-payees.service.js';
import { cleanNamesWithAi } from '../services/bank-feed-clean-names.service.js';
import * as suspenseService from '../services/suspense.service.js';
import * as reconciliationService from '../services/reconciliation.service.js';
import * as reconciliationSignoffService from '../services/reconciliation-signoff.service.js';
import { buildReconciliationProof } from '../services/reconciliation-proof.service.js';
import * as bankStatementsService from '../services/bank-statements.service.js';
import * as statementMatchService from '../services/statement-match.service.js';
import { closingPasswordLimiter } from '../middleware/closing-password-limiter.js';
import { requireFeedAcceptDraftPermission, draftAttachPermissionsOf } from '../middleware/document-draft-permission.js';
import { DUPLICATE_WINDOW_DAYS, DUPLICATE_WINDOW_DAYS_NO_VENDOR } from '../services/document-draft.service.js';
import { lockContextMiddleware, getLockContext } from '../services/lock-context.js';
import { precheckClosingPassword } from '../services/closing-password.service.js';
import { backfillCheckPayees, backfillFeedItemCheckPayees } from '../services/check-payee-backfill.service.js';
// Reuses the batch categorizer's contact→account resolver (contact default
// → most-recently-used category account) so the feed and batch entry share
// one source of truth. Exposed under /banking so it rides the 'banking'
// permission the feed already requires (batch's route needs 'batch_entry').
import { suggestAccountForContact } from '../services/batch.service.js';
import { agentNotAllowed, isAgentPrincipal } from '../services/principal-context.js';
import { ownerOnlyGates } from '../services/owner-only-gates.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

export const bankingRouter = Router();
bankingRouter.use(authenticate);
bankingRouter.use(companyContext);
// Banking permission from the method (requireResource), except two POSTs
// that only read (owner Q-P25ab): a bank file import dry run (dryRun: true
// exactly; a commit is a write) and the connection lookup, which take raw
// account numbers in the body rather than the query string (Q-P25u).
const bankingWrite = requireResource('banking');
const bankingRead = requirePermission('banking', 'read');
// The wrapper carries requireResource's tag: the MCP accept check (U-300,
// assertTargetPermissions) finds a person's permission guards by it, and
// without it refused every /banking step (accept, reject, claim, stop). The
// tag asks banking by method, so the two read-only POSTs need update there:
// stricter, never looser.
bankingRouter.use(Object.assign((req: Request, res: Response, next: NextFunction) => {
  const body = req.body as { dryRun?: unknown } | undefined;
  const readOnlyPost = req.method === 'POST'
    && (req.path === '/connections/lookup' || (req.path === '/feed/import-batch' && body?.dryRun === true));
  return (readOnlyPost ? bankingRead : bankingWrite)(req, res, next);
}, { resourceGuard: bankingWrite.resourceGuard }));

// company-scope-v2: every route under a reconciliation or a statement line
// by id keeps to the request's company (proof, statement matches, sign-offs,
// match runs, confirm ...), for people and AI connections alike: another
// company's is 404 before the handler runs. The reconciliation service checks
// again in its own calls.
const UUID_PARAM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
bankingRouter.use('/reconciliations/:id', async (req, _res, next) => {
  const id = req.params['id'] ?? '';
  if (UUID_PARAM.test(id)) await reconciliationService.assertReconciliationInCompany(req.tenantId, id, req.companyId);
  next();
});
bankingRouter.use('/statement-lines/:lineId', async (req, _res, next) => {
  const id = req.params['lineId'] ?? '';
  if (UUID_PARAM.test(id)) await reconciliationService.assertStatementLineInCompany(req.tenantId, id, req.companyId);
  next();
});

// ─── Bank Connections ────────────────────────────────────────────

bankingRouter.get('/connections', async (req, res) => {
  const connections = await bankConnectionService.list(req.tenantId);
  res.json({ connections });
});

bankingRouter.post('/connections/link-token', async (req, res) => {
  const result = await bankConnectionService.createLinkToken(req.tenantId);
  res.json(result);
});

bankingRouter.post('/connections', validate(createManualConnectionSchema), async (req, res) => {
  const conn = await bankConnectionService.createManualConnection(
    req.tenantId, req.body.accountId, req.body.institutionName || 'Manual Import',
  );
  res.status(201).json({ connection: conn });
});

bankingRouter.delete('/connections/:id', async (req, res) => {
  await bankConnectionService.disconnect(req.tenantId, req.params['id']!);
  res.json({ message: 'Disconnected' });
});

bankingRouter.post('/connections/:id/sync', async (req, res) => {
  const result = await bankConnectionService.sync(req.tenantId, req.params['id']!);
  res.json(result);
});

// ─── Bank Feed ───────────────────────────────────────────────────

bankingRouter.get('/feed', describe({
  summary: 'List bank feed items (paged)',
  description: 'Response {data, total}. Filters: status = pending | assigned | matched | categorized | excluded, or accepted '
    + '(feed-accept-v1: categorized and matched rows, entryVoided included, the same rows as GET /banking/feed/counts accepted); '
    + 'bucket = ready | review | matches; possibleDuplicate, entryVoided, entryChanged, actionableOnly, ruleOnly; bankConnectionId, startDate, '
    + 'endDate, search; sortBy, sortDir; limit (1-500, default 50), offset. Rows carry, among others, bucket, matchCandidateCount, '
    + 'duplicateOf, suggestedRule, hasStagedSplit (a split is staged: assign or categorize without splits posts one line and drops it), '
    + 'entryVoided, entryVoidedAt, entryChanged, entryChangedAt (feed-entry-changed-v1: an edit of the '
    + 'entry changed the amount or account of this accepted row’s line; the row stays accepted with its entry, is never a reconcile '
    + 'pre-check source and holds no line unless matchedJournalLineId names the new one; Review again puts it back to waiting), '
    + 'matchedJournalLineId and transferCandidate (feed-accept-v1): on a '
    + 'waiting, unmatched row, {feedItemId, accountId, accountName} of the other side of a transfer when exactly one exists (a waiting '
    + 'row on another GL account of the company with the exact opposite amount within 3 days, the rule of GET '
    + '/banking/feed/:id/transfer-candidates and of the matches bucket), else null. transferWindowDays (1-10, default 3; '
    + 'feed-transfer-window-v1) sets that window for transferCandidate, bucket and the matches filter (send the same value to '
    + '/banking/feed/counts). acceptKind (feed-accept-kind-v1): post | match | transfer | deposit | payment, what the live '
    + 'accept record of the row did (the record POST /banking/feed/undo acts on), null when the row has no entry or no live record. '
    + 'categoryAccount and categoryAccountSplit (bank-feed-account-v1): on a categorized or matched row, the account its entry posted '
    + 'against besides the bank line, {id, accountNumber, name} (number and name null when the account is hidden from the caller), '
    + 'read from the entry; null with categoryAccountSplit true when that side is several accounts; null and false on any other row. Amounts '
    + 'are decimal strings in the feed sign (positive = money out).',
  query: bankFeedFiltersSchema,
}), async (req, res) => {
  const filters = bankFeedFiltersSchema.parse(req.query);
  const result = await bankFeedService.list(req.tenantId, filters);
  res.json(result);
});

bankingRouter.put('/feed/:id', validate(updateFeedItemSchema), async (req, res) => {
  const item = await bankFeedService.updateFeedItem(req.tenantId, req.params['id']!, req.body);
  res.json({ item });
});

// Prefill the category account when a name (contact) is picked in the feed's
// expanded editor: the contact's configured default expense account, else the
// most-recently-used category account from a prior transaction with that
// contact. Returns { accountId, source } — accountId null when neither exists.
const suggestAccountQuery = z.object({ contact_id: z.string() });
bankingRouter.get('/feed/suggest-account', describe({
  summary: 'The account a payee usually goes to (for the bank feed\'s payee pick)',
  description: 'Query contact_id (required, else 400). Response {accountId, source}: source default = the contact\'s default '
    + 'expense account, recent = the category account of the contact\'s latest posted entry (by date, then entry order; active '
    + 'income, expense and cost of goods accounts), both null when there is neither or the contact is not this tenant\'s. Reads '
    + 'only. bulk-set-contact with allWaiting (feed-fields-v1) fills empty accounts from the same answer.',
  query: suggestAccountQuery,
  response: z.object({ accountId: z.string().uuid().nullable(), source: z.enum(['default', 'recent']).nullable() }),
}), async (req, res) => {
  const contactId = typeof req.query['contact_id'] === 'string' ? req.query['contact_id'] : '';
  if (!contactId) { res.status(400).json({ error: { message: 'contact_id is required' } }); return; }
  const result = await suggestAccountForContact(req.tenantId, contactId);
  res.json(result);
});

// U-174 (feed-review-v1): counts per review bucket and state, the same
// predicates as the list filters (one SQL builder), so they always agree.
bankingRouter.get('/feed/counts', describe({
  summary: 'Bank feed counts per review bucket and state (feed-review-v1)',
  description: 'Response {waiting, ready, review, matches, possibleDuplicate, accepted, entryVoided, entryChanged, excluded, inProgress}. '
    + 'waiting = ready + review + matches (pending and assigned rows), each equal to the total of GET /banking/feed?bucket=<b>. '
    + 'Buckets, first match wins: a possible duplicate is review; any match signal (a candidate journal line on the bank account, '
    + 'payroll lines included, one Payments Clearing item for exactly a money-in amount within 10 days, or the other side of a '
    + 'transfer within transferWindowDays, 1-10, default 3, feed-transfer-window-v1) is matches; no account, '
    + 'a non-rule suggestion under 0.80 confidence, a rule mark_for_review, or a staged split that cannot post is review; the rest '
    + 'is ready. accepted = categorized and matched rows (entryVoided and entryChanged included: Accepted, Entry voided / Entry '
    + 'changed, never waiting); entryChanged (feed-entry-changed-v1) = rows the list filter entryChanged=true returns; inProgress = '
    + 'rows being posted. Scope: bankConnectionId, startDate, endDate.',
  query: bankFeedCountsQuerySchema,
}), async (req, res) => {
  const q = bankFeedCountsQuerySchema.parse(req.query);
  res.json(await bankFeedService.counts(req.tenantId, q));
});

// U-172: payroll entries this money-out line may already be, one row per
// bank line of the entry (exact, the U-166 line predicate).
bankingRouter.get('/feed/:id/payroll-overlap', describe({
  summary: 'Payroll bank lines a money-out feed item may already be (feed-match-v2)',
  description: 'Response {overlaps: [{txnId, journalLineId, memo, date, amount}]}: posted payroll-import entries within 5 days with a '
    + 'credit line on the bank account for exactly the amount (feed sign; money in has none), not held by another feed item. Each '
    + 'bank line of an entry (net pay, taxes) is its own row; match it with PUT /banking/feed/:id/match {transactionId, journalLineId}.',
}), async (req, res) => {
  const item = await bankFeedService.getFeedItem(req.tenantId, req.params['id']!);
  if (!item) { res.json({ overlaps: [] }); return; }
  const conn = await bankFeedService.getConnectionForItem(req.tenantId, item.bankConnectionId);
  if (!conn) { res.json({ overlaps: [] }); return; }
  const overlaps = await bankFeedService.checkPayrollOverlap(req.tenantId, item, conn.accountId);
  res.json({ overlaps });
});

// Closed period (U-165, feed-closing-date-v1): the routes that post a feed
// item take the same `closingPassword` (or a staff `overrideConfirmed`) as
// POST /transactions. closingPasswordLimiter runs before lockContextMiddleware
// takes the password out of the body. The bulk routes check the password
// once up front (a wrong one is 403 before anything posts, so the limiter
// counts it) and report a closed-period item as a failure with its code.
const FEED_CLOSED_PERIOD_NOTE = 'An item dated on or before the closing date needs `closingPassword` in the body (or a staff '
  + '`overrideConfirmed: true` when the company has no closing-date password): 423 TB_PERIOD_LOCKED (details: lockDate, '
  + 'canOverride, closingPasswordRequired), 403 CLOSING_PASSWORD_INVALID, 429 CLOSING_PASSWORD_RATE_LIMIT; an allowed one writes a '
  + 'closing_date_override audit row (feed-closing-date-v1).';
// feed-fields-v1: the entry's own date and check number, and clearing a payee.
const FEED_FIELDS_NOTE = 'feed-fields-v1: optional `date` (YYYY-MM-DD, a real calendar day) and `checkNumber` (1-9 digits; null = '
  + 'none) set the posted entry\'s date and check number; omitted, the bank line\'s own are used. They change the entry only: the '
  + 'bank line keeps the bank\'s date and check number (matching, possible duplicates, reconcile and re-import read those). The '
  + 'closing date is checked on the date the entry posts on (a date moved into a closed period needs closingPassword; one moved '
  + 'out of it does not), and Undo checks the entry as posted. `contactId: null` posts the entry with no payee (a staged or '
  + 'suggested payee is not used); omitted uses the staged, else the suggested one. Not allowed with matchTransactionId.';
const FEED_BULK_CLOSED_PERIOD_NOTE = 'Closed period (feed-closing-date-v1): optional `closingPassword` (or a staff `overrideConfirmed: true`). '
  + 'A wrong password is 403 CLOSING_PASSWORD_INVALID before any item posts (429 CLOSING_PASSWORD_RATE_LIMIT after repeated failures). '
  + 'An item dated on or before the closing date without it is reported in `failures` as {id, error, code: "TB_PERIOD_LOCKED", '
  + 'details: {lockDate, canOverride, closingPasswordRequired}} (feed-bulk-closed-details-v1: the same details a single request gets '
  + 'with its 423, so the caller knows whether to ask for the password or the staff confirmation before sending those items again); '
  + 'every failure carries the error `code` when there is one.';

async function bulkClosingPasswordPrecheck(req: Request, _res: Response, next: NextFunction) {
  await precheckClosingPassword(req.tenantId, req.companyId, getLockContext());
  next();
}

// Exact splits (U-164, feed-exact-v1).
const FEED_SPLITS_NOTE = 'Optional `splits`: 2-50 lines {accountId, amount (^\\d{1,12}(\\.\\d{1,2})?$, more than 0), tagId?|null, memo? '
  + '(at most 500)} that must add up exactly to the item amount (absolute value), else 400 SPLITS_DONT_BALANCE (details {kind: '
  + '"fixed", difference, splitTotal, amount}; difference = |amount| - the lines). An item amount with more than 2 decimals cannot '
  + 'be split: 400 AMOUNT_NOT_CENTS. Sending accountId without `splits` means one line on accountId: a split a rule staged on the '
  + 'item is not used. A staged rule percentage split (used by bulk approve) must total exactly 100 (else 400 SPLITS_DONT_BALANCE {kind: '
  + '"percentage", percentTotal}) and is allocated in cents by largest remainder, equal remainders settled by line order '
  + '(100.00 at 33.334 / 33.333 / 33.333% = 33.34 / 33.33 / 33.33; 0.03 at 50 / 50% = 0.02 / 0.01); a staged fixed split is rounded to cents half away from zero and must '
  + 'add up exactly. Amounts post exactly as stored (no floating point).';

// Idempotency-Key (feed-idempotency-v1, U-173): optional on the single-item
// posting and matching routes, required on the review decisions. Each route
// claims the key in its one database transaction; a retry with the key
// replays the stored response. Not on the bulk routes (the desktop doesn't
// post through them).
const FEED_NOT_PENDING_NOTE = 'An item that is not waiting for this action is 409 FEED_ITEM_NOT_PENDING {status} (feed-idempotency-v1; '
  + 'was 400).';
const FEED_POSSIBLE_DUPLICATE_NOTE = 'feed-guards-v1: an item still flagged as a possible duplicate is 409 '
  + 'FEED_ITEM_POSSIBLE_DUPLICATE {id, possibleDuplicateOf}, as the transfer and deposit routes: keep or remove it first with '
  + 'POST /banking/feed/:id/duplicate (keep clears the flag).';
const feedKeyedTxn = idempotent({
  successStatus: 200,
  replay: async (req, entity) => ({
    transaction: entity ? await ledgerService.getTransaction(req.tenantId, entity.id, req.companyId) : null,
  }),
});
const feedKeyed = idempotent({ successStatus: 200 });

/** The review decisions take an Idempotency-Key always (400 IDEMPOTENCY_KEY_REQUIRED). */
function requireIdempotencyKey(req: Request, _res: Response, next: NextFunction) {
  if (req.get('Idempotency-Key') === undefined) {
    throw AppError.badRequest('This action needs an Idempotency-Key header.', 'IDEMPOTENCY_KEY_REQUIRED');
  }
  next();
}

// ─── Accept and Undo (U-170 feed-accept-v1, U-169 feed-undo-v1) ───
// One route each for Accept, Accept selected, Accept all from this rule, and
// Undo of one row, a selection or a group. Validate, then post, in ONE
// database transaction under one required Idempotency-Key (review B1).
feedAccept.registerPriorStateRestorer();

const feedAcceptItemSchema = z.object({
  id: z.string().uuid(),
  accountId: z.string().uuid().optional(),
  contactId: z.string().uuid().nullable().optional(),
  tagId: z.string().uuid().nullable().optional(),
  memo: z.string().max(500).nullable().optional(),
  splits: feedSplitsSchema.optional(),
  matchTransactionId: z.string().uuid().optional(),
  journalLineId: z.string().uuid().optional(),
  // feed-fields-v1: the entry's date and check number (the bank line keeps its own).
  date: feedPostDateSchema.optional(),
  checkNumber: feedPostCheckNumberSchema.nullable().optional(),
  // feed-accept-draft-v1 (U-181): file this document draft on the row's entry.
  documentDraft: z.object({
    id: z.string().uuid(),
    expectedUpdatedAt: z.string().min(1).max(64),
    // feed-accept-draft-duplicates-v1 (U-185): as convert's acknowledgeDuplicateOf.
    acknowledgeDuplicateOf: z.array(z.string().uuid()).max(50).optional(),
  }).strict().optional(),
}).strict().refine((i) => !i.journalLineId || !!i.matchTransactionId, {
  message: 'journalLineId goes with matchTransactionId',
}).refine((i) => !i.matchTransactionId || (!i.accountId && !i.splits), {
  message: 'Send either a match or values to post, not both',
}).refine((i) => !i.matchTransactionId || (i.date === undefined && i.checkNumber === undefined), {
  message: 'date and checkNumber go with values to post, not with a match',
});
const feedAcceptSchema = z.object({
  items: z.array(feedAcceptItemSchema).min(1).max(feedAccept.FEED_ACCEPT_MAX).optional(),
  ruleId: z.string().uuid().optional(),
  ruleKind: z.enum(['conditional', 'legacy']).optional(),
  ruleUpdatedAt: z.string().min(1).max(64).optional(),
  bankConnectionId: z.string().uuid().optional(),
  afterId: z.string().uuid().optional(),
  closingPassword: z.string().optional(),
  overrideConfirmed: z.boolean().optional(),
  // feed-guards-v1 (U-200): the transfer window of the has_match signal (default 3).
  transferWindowDays: z.number().int().min(1).max(10).optional(),
}).strict().superRefine((b, ctx) => {
  const ruleMode = b.ruleId !== undefined;
  if (ruleMode === (b.items !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Send exactly one of items or ruleId' });
  }
  if (ruleMode && (!b.ruleKind || !b.ruleUpdatedAt)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ruleId needs ruleKind and ruleUpdatedAt' });
  }
  if (!ruleMode && (b.ruleKind || b.ruleUpdatedAt || b.bankConnectionId || b.afterId)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ruleKind, ruleUpdatedAt, bankConnectionId and afterId go with ruleId' });
  }
  if (ruleMode && b.ruleUpdatedAt && Number.isNaN(Date.parse(b.ruleUpdatedAt))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ruleUpdatedAt must be a timestamp', path: ['ruleUpdatedAt'] });
  }
});
const feedUndoSchema = z.object({
  feedItemIds: z.array(z.string().uuid()).min(1).max(feedAccept.FEED_ACCEPT_MAX).optional(),
  undoGroupId: z.string().uuid().optional(),
  force: z.boolean().optional(),
  // feed-undo-void-v1: 'void' voids a posted entry instead of deleting it.
  mode: z.enum(['delete', 'void']).optional(),
  closingPassword: z.string().optional(),
  overrideConfirmed: z.boolean().optional(),
}).strict().refine((b) => (b.feedItemIds ? 1 : 0) + (b.undoGroupId ? 1 : 0) === 1, {
  message: 'Send exactly one of feedItemIds or undoGroupId',
});

const feedFailureDoc = z.object({
  id: z.string().uuid(), code: z.string(), error: z.string(), details: z.record(z.string(), z.unknown()).optional(),
});
const feedAcceptResultDoc = z.object({
  undoGroupId: z.string().uuid(),
  posted: z.number().int(),
  matched: z.number().int(),
  skipped: z.array(z.object({
    id: z.string().uuid(),
    reason: z.enum(['not_found', 'in_use', 'not_pending', 'possible_duplicate', 'has_match', 'incomplete', 'staging_differs']),
  })),
  failures: z.array(feedFailureDoc),
  remaining: z.number().int(),
  nextAfterId: z.string().uuid().nullable(),
});

const feedAcceptGroupReplay = idempotent({
  successStatus: 200,
  replay: async (req, entity) => {
    if (!entity || entity.type !== 'bank_feed_accept_group') throw AppError.notFound('Accept group not found');
    return feedAccept.getAcceptGroup(req.tenantId, req.companyId, entity.id);
  },
});

bankingRouter.post('/feed/accept', requireIdempotencyKey, closingPasswordLimiter, lockContextMiddleware,
  bulkClosingPasswordPrecheck, requireFeedAcceptDraftPermission, feedAcceptGroupReplay, validate(feedAcceptSchema), describe({
    summary: 'Accept bank feed rows: one, a selection, or all from one rule (feed-accept-v1)',
    description: 'Body {items: [{id, accountId?, contactId?, tagId?, memo?, splits?, date?, checkNumber?, matchTransactionId?, journalLineId?}] (1-500) '
      + '| ruleId + ruleKind (conditional | legacy) + ruleUpdatedAt + bankConnectionId? + afterId?, closingPassword?, transferWindowDays?}. One database '
      + 'transaction: every row is validated first, then the rows that pass post together (all or nothing on an unexpected error). '
      + 'A row posts the owner’s values when sent (accountId without splits is one line), else its staged assignment, else its '
      + 'suggestion; matchTransactionId (+ journalLineId) matches it to an existing entry instead (as PUT /feed/:id/match). '
      + 'skipped[] {id, reason}: not_found, in_use (another request still holds the row after a short look, up to 2 s, never a lock wait; refresh it), not_pending (already accepted, '
      + 'excluded, or its entry was voided), possible_duplicate, has_match (a candidate entry line, a waiting payment or the other '
      + 'side of a transfer: matches are never posted over unless the row carries values or a match), incomplete (no account), '
      + 'staging_differs (rule mode: the row’s suggestion is not what the rule stages now). failures[] {id, code, error, '
      + 'details?}: TB_PERIOD_LOCKED (send closingPassword and retry those rows), SPLITS_DONT_BALANCE, AMOUNT_NOT_CENTS, '
      + 'MATCH_MISMATCH, LINE_REQUIRED, LINE_ALREADY_MATCHED. Rule mode ("Accept all from this rule"): the rule must allow it '
      + '(conditional auto_accept / legacy auto_confirm; else 409 RULE_NOT_AUTO_ACCEPT), ruleUpdatedAt must be the rule’s '
      + 'updatedAt as listed (else 409 RULE_CHANGED {updatedAt}; 404 RULE_NOT_FOUND), and only pending rows the rule staged are '
      + 'taken, 500 per call in id order: remaining counts the rule’s rows after this batch; send afterId = nextAfterId to go '
      + 'on. Rules never post on their own. Response {undoGroupId, posted, matched, skipped, failures, remaining, nextAfterId}; '
      + 'POST /banking/feed/undo {undoGroupId} takes the whole group back. Idempotency-Key required (400 '
      + 'IDEMPOTENCY_KEY_REQUIRED); a replay returns the same body (GET /banking/feed/accept-groups/:id when it was over 512 KB). '
      + 'A wrong closingPassword is 403 CLOSING_PASSWORD_INVALID before anything posts (429 CLOSING_PASSWORD_RATE_LIMIT). '
      + 'Audited per row. feed-accept-draft-v1: an item may carry documentDraft {id, expectedUpdatedAt}: after the row posts or '
      + 'matches, the draft is filed on its entry in the same database transaction exactly as POST /document-drafts/:id/attach '
      + '(every file on the draft key moves to the entry, the draft becomes converted onto it, audited attached: true with the '
      + 'feed item and undoGroupId). A draft that can\'t be attached fails its row and nothing is posted or matched for it: '
      + 'failures DOCUMENT_DRAFT_CLOSED (converted or discarded, details.transactionId), STALE (details.updatedAt), '
      + 'DOCUMENT_FILE_MISSING, ATTACHMENT_NOT_DRAFT (the file is filed on a record), INVALID_KIND (a statement draft), '
      + 'TARGET_NOT_ATTACHABLE (a matched entry files can\'t go on), PERMISSION_DENIED, NOT_FOUND (not this company\'s draft). '
      + 'The same draft on two items is 400 VALIDATION_ERROR. Permission: the draft kind\'s resource and the entry\'s (403 for the '
      + 'request, checked before a replay too). A row that is skipped leaves its draft as it was. No closing-date check of its '
      + 'own: the accept\'s applies. feed-accept-draft-duplicates-v1: a row that would post an expense with a document runs '
      + 'the duplicate check of POST /document-drafts/:id/convert before anything posts (vendor: the row\'s contact, else the '
      + 'draft\'s suggestedContactId; the draft\'s reference; the row\'s amount and date): a posted bill or expense of the '
      + 'vendor with the same reference, or the same total within ' + `${DUPLICATE_WINDOW_DAYS}` + ' days, that is '
      + 'not in documentDraft.acknowledgeDuplicateOf (uuid[], max 50) fails the row DOCUMENT_POSSIBLE_DUPLICATE (not the bank '
      + 'line\'s possible_duplicate) with details {draftId, matches: [{source: transaction, id, reason: reference | '
      + 'amount_date, noVendor, txnType, kind: null, date, total, reference}]}; nothing posts and the draft stays as it was. '
      + 'document-duplicates-no-vendor-v1: with no vendor (no row contact and no suggestedContactId) the check still runs, over '
      + 'any vendor\'s posted bills, expenses, card charges and checks (open bills too) with the same reference, or the same '
      + 'total within ' + `${DUPLICATE_WINDOW_DAYS_NO_VENDOR}` + ' days; those matches carry noVendor: true. Send the '
      + 'match ids in acknowledgeDuplicateOf to post it once (recorded on the draft\'s audit row as acknowledgedDuplicates). '
      + 'Matches to an existing entry and money-in rows are not checked. feed-guards-v1: transferWindowDays (integer 1-10, '
      + 'default 3) sets the window of has_match\'s transfer signal (the other side of a transfer waiting on another account), '
      + 'as GET /banking/feed transferWindowDays; send the owner\'s window so both sides of a transfer dated further apart are '
      + 'held, never posted as two transfers. ' + FEED_FIELDS_NOTE,
    body: feedAcceptSchema,
    response: feedAcceptResultDoc,
  }), async (req, res) => {
    const b = req.body as z.infer<typeof feedAcceptSchema>;
    const request: feedAccept.AcceptRequest = b.ruleId
      ? { rule: { ruleId: b.ruleId, ruleKind: b.ruleKind!, ruleUpdatedAt: b.ruleUpdatedAt!, bankConnectionId: b.bankConnectionId, afterId: b.afterId },
        transferWindowDays: b.transferWindowDays }
      : { items: b.items!, transferWindowDays: b.transferWindowDays };
    res.json(await feedAccept.acceptFeedItems(req.tenantId, req.companyId, req.userId, request, draftAttachPermissionsOf(req)));
  });

bankingRouter.get('/feed/accept-groups/:id', describe({
  summary: 'The response of an accept (feed-accept-v1)',
  description: 'Response as POST /banking/feed/accept, for its undoGroupId (a replay whose body was over the 512 KB idempotency '
    + 'cap reads it here). A group written by a single-row route (transfer, deposit, match, categorize) has posted / matched '
    + 'counts only. 404 when not in this company.',
  params: z.object({ id: z.string().uuid() }),
  response: feedAcceptResultDoc,
}), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params['id']);
  if (!id.success) throw AppError.badRequest('Invalid accept group id', 'VALIDATION_ERROR');
  res.json(await feedAccept.getAcceptGroup(req.tenantId, req.companyId, id.data));
});

bankingRouter.post('/feed/undo', requireIdempotencyKey, closingPasswordLimiter, lockContextMiddleware,
  bulkClosingPasswordPrecheck, idempotent({ successStatus: 200 }), validate(feedUndoSchema), describe({
    summary: 'Undo accepted bank feed rows: one, a selection, or an accept group (feed-undo-v1)',
    description: 'Body {feedItemIds (1-500) | undoGroupId, force?, closingPassword?}. Acts only on accept records whose row still '
      + 'points at the recorded entry and that are not undone: a stale Undo (the row was undone and accepted again since) does '
      + 'nothing for that row (failures FEED_ITEM_NOT_ACCEPTED). One database transaction: validate every row, then undo. A '
      + 'posted entry (accept, categorize, approve, transfer, deposit) is deleted, fee lines included, after every row pointing at '
      + 'it is unlinked (both sides of a transfer, also a side matched later); a deposit’s payments go back to Payments Clearing '
      + 'exactly. The entry is deleted whenever the row that posted it is in the request, also when a row matched to it later '
      + 'is selected with it. A request of only matches or received payments unlinks them (the entry is kept); so is an entry '
      + 'that was voided (as Review again; no password). Each row gets back the review state it had before the accept and the '
      + 'categorization history counts an override. 409 FEED_UNDO_CHANGED {ids} when an entry to delete was changed after it '
      + 'was accepted: the check covers the entry’s date, contact (name) and memo, and each line’s account, debit, credit and '
      + 'tag (lines added or removed included). Other edits (the entry type, line descriptions, the reference or number, '
      + 'attachments) are not checked: Undo deletes the entry with them without asking. On 409 nothing is undone; ask the '
      + 'owner, then send again with force: true. An entry another request holds (a Void or an edit in progress) is '
      + 'FEED_ITEM_IN_USE for its rows; Undo never waits for it. failures[] {id, code, error, details?}: '
      + 'FEED_UNDO_RECONCILED (in a completed reconciliation, also for a plain match), TB_PERIOD_LOCKED (deleting an entry dated '
      + 'on or before the closing date needs closingPassword), PAYMENT_BOUNCED (a deposit holding a bounced payment stays), '
      + 'FEED_ITEM_NOT_ACCEPTED, FEED_ITEM_IN_USE. Response {undone: [{id, kind, transactionId, entry: deleted | kept, '
      + 'undoGroupId}], failures, reopenedDrafts}. 404 for an unknown undoGroupId. Idempotency-Key required (400 IDEMPOTENCY_KEY_REQUIRED). '
      + 'Audited per row. reopenedDrafts (document-drafts-reopen-v1): the document drafts entered as or attached to a deleted entry, '
      + 'status ready again with their files moved back onto a draft key in the same transaction (sorted ids); a kept entry keeps its documents. '
      + 'feed-undo-void-v1: optional mode: void (default delete, unchanged). With mode void an entry the feed posted is VOIDED, not '
      + 'deleted: it stays in the books with status void and reversing lines (account balances go back), every row pointing at it is '
      + 'unlinked and put back to review exactly as in delete mode, and undone[].entry is voided. FEED_UNDO_CHANGED is not raised in '
      + 'void mode (the entry is kept with its changes; force is ignored). The same refusals apply as failures[]: FEED_UNDO_RECONCILED, '
      + 'TB_PERIOD_LOCKED (the closing date of the entry’s date), PAYMENT_BOUNCED. A refusal only the ledger void can see (for example '
      + '409 TXN_DEPOSITED, a billed billable line) fails the whole call with that error and nothing is undone. reopenedDrafts is '
      + 'empty in void mode: a voided entry keeps its documents. Matches and received payments are unlinked in both modes.',
    body: feedUndoSchema,
    response: z.object({
      undone: z.array(z.object({
        id: z.string().uuid(), kind: z.string(), transactionId: z.string().uuid(),
        entry: z.enum(['deleted', 'voided', 'kept']), undoGroupId: z.string().uuid(),
      })),
      failures: z.array(feedFailureDoc),
      reopenedDrafts: z.array(z.string().uuid()),
    }),
  }), async (req, res) => {
    const b = req.body as z.infer<typeof feedUndoSchema>;
    res.json(await feedAccept.undoFeedAccepts(req.tenantId, req.companyId, req.userId, {
      feedItemIds: b.feedItemIds, undoGroupId: b.undoGroupId, force: b.force, mode: b.mode,
    }));
  });

bankingRouter.put('/feed/:id/categorize', closingPasswordLimiter, lockContextMiddleware, feedKeyedTxn, validate(categorizeSchema), describe({
  summary: 'Categorize (post) a bank feed item',
  description: 'Response {transaction}. Takes a pending or assigned item (feed-idempotency-v1); the claim, the posting and the '
    + 'status change are one database transaction. ' + FEED_NOT_PENDING_NOTE + ' ' + FEED_POSSIBLE_DUPLICATE_NOTE + ' '
    + FEED_SPLITS_NOTE + ' ' + FEED_CLOSED_PERIOD_NOTE + ' ' + FEED_FIELDS_NOTE,
}), async (req, res) => {
  const txn = await bankFeedService.categorize(req.tenantId, req.params['id']!, req.body, req.userId, req.companyId, { ownerChoice: true });
  res.json({ transaction: txn });
});

// Two-phase workflow: ASSIGN stages a category (no ledger post); APPROVE
// posts the staged assignment.
bankingRouter.put('/feed/:id/assign', validate(assignSchema), describe({
  summary: 'Stage a category (and optional split) on a bank feed item without posting',
  description: 'Response {item}. Approve posts what is staged. ' + FEED_SPLITS_NOTE
    + ' Without `splits`, any staged split is cleared. ' + FEED_NOT_PENDING_NOTE,
}), async (req, res) => {
  const item = await bankFeedService.assign(req.tenantId, req.params['id']!, req.body, req.userId);
  res.json({ item });
});

bankingRouter.post('/feed/:id/approve', closingPasswordLimiter, lockContextMiddleware, feedKeyedTxn, describe({
  summary: 'Approve (post) a bank feed item\'s assigned category',
  description: 'Response {transaction}. Takes an assigned item; the claim, the posting and the status change are one database '
    + 'transaction. ' + FEED_NOT_PENDING_NOTE + ' ' + FEED_POSSIBLE_DUPLICATE_NOTE + ' ' + FEED_CLOSED_PERIOD_NOTE,
}), async (req, res) => {
  const txn = await bankFeedService.approve(req.tenantId, req.params['id']!, req.userId, req.companyId);
  res.json({ transaction: txn });
});

bankingRouter.put('/feed/:id/match', feedKeyed, validate(matchSchema), describe({
  summary: 'Match a bank feed item to a line of a posted entry (feed-match-v2)',
  description: 'Body {transactionId, journalLineId?}. Response {message, item}. The item is pending or assigned; it matches one '
    + 'journal line of the posted entry: on the item\'s bank account, a credit for money out (feed amount > 0) or a debit for money '
    + 'in (< 0), for exactly the amount. journalLineId may be left out when only one line fits (else 400 LINE_REQUIRED '
    + '{journalLineIds}). 400 MATCH_MISMATCH {field: transactionId | journalLineId | account | amount}; 409 LINE_ALREADY_MATCHED '
    + '{journalLineId} when another item holds the line; ' + FEED_NOT_PENDING_NOTE + ' ' + FEED_POSSIBLE_DUPLICATE_NOTE
    + ' Audited. undoGroupId (feed-undo-v1) '
    + 'names the accept record for POST /banking/feed/undo (Undo unlinks a match; the entry stays).',
  body: matchSchema,
}), async (req, res) => {
  let undoGroupId: string | null = null;
  const item = await bankFeedService.match(req.tenantId, req.params['id']!, req.body.transactionId, {
    journalLineId: req.body.journalLineId, userId: req.userId, companyId: req.companyId,
    onRecorded: (g) => { undoGroupId = g; },
  });
  res.json({ message: 'Matched', item, undoGroupId });
});

// U-174 (feed-review-v1): Keep both / Remove this one on a possible duplicate.
bankingRouter.post('/feed/:id/duplicate', requireIdempotencyKey, feedKeyed, validate(feedDuplicateDecisionSchema), describe({
  summary: 'Decide a possible duplicate: keep both or remove this one (feed-review-v1)',
  description: 'Body {decision: keep | remove}. Response {item, decision}. keep clears the possible-duplicate flag (the row waits for '
    + 'review as usual); remove excludes the row with exclusionReason "duplicate" (the flag stays; Restore brings it back undecided). '
    + 'An import Undo counts a row removed as a duplicate as untouched. Only a waiting (pending or assigned) row flagged as a possible '
    + 'duplicate: else 409 NOT_A_POSSIBLE_DUPLICATE {status, possibleDuplicate}. Needs an Idempotency-Key (400 '
    + 'IDEMPOTENCY_KEY_REQUIRED). Audited.',
  body: feedDuplicateDecisionSchema,
}), async (req, res) => {
  res.json(await bankFeedService.decideDuplicate(req.tenantId, req.params['id']!, req.body.decision, req.userId, req.companyId));
});

// Q-P26u (feed-match-v2): a row whose entry was voided goes back to waiting;
// U-199 (feed-entry-changed-v1): so does one whose entry was changed.
bankingRouter.post('/feed/:id/review-again', requireIdempotencyKey, feedKeyed, describe({
  summary: 'Review again a bank feed item whose entry was voided or changed (feed-match-v2, feed-entry-changed-v1)',
  description: 'Response {item}. Voiding an entry a feed item points at is allowed: the item keeps its status and link and is flagged '
    + 'entryVoided (list filter entryVoided=true, /counts entryVoided, audit row). feed-entry-changed-v1: so is an edit of the entry '
    + 'that changes the amount of the item’s line or moves it to another account (Q-PR5a): the item keeps its status and entry and '
    + 'is flagged entryChanged (entryChangedAt; list filter entryChanged=true, /counts entryChanged, audit row bank_feed '
    + 'entry_changed). Its matchedJournalLineId names the entry’s new line when the edit kept one line on the bank account on the '
    + 'same side (no other bank line can take it), else null (the entry’s lines are free to match again). A flagged item is never '
    + 'a reconcile pre-check source and never fromBankFeed. Review again unlinks it (clears the entry, its line and both flags) and '
    + 'puts it back to pending with its suggestion and without staged values, audited. The entry stays as it is (void, or as '
    + 'edited). 409 ENTRY_NOT_VOIDED {status} on any other row (neither voided nor changed). Needs an Idempotency-Key (400 '
    + 'IDEMPOTENCY_KEY_REQUIRED). No closing-date password (nothing in the books changes).',
}), async (req, res) => {
  const item = await bankFeedService.reviewAgain(req.tenantId, req.params['id']!, req.userId, req.companyId);
  res.json({ item });
});

// Deposit suggestions (U-56, feed-deposit-groupings-v1): sets of items
// waiting in Payments Clearing (±10 days) that add up to this feed
// deposit exactly. Read-only; company-scoped; bounded search. The sets
// list customer payments, so the caller also needs receive_payment (read),
// the resource that guards the pending-deposits list itself.
bankingRouter.get('/feed/:id/deposit-groupings', requirePermission('receive_payment', 'read'), describe({
  summary: 'Payments Clearing sets that add up to a bank-feed deposit (feed-deposit-groupings-v1)',
  description: 'Permissions: banking and receive_payment (read).',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({ limit: z.coerce.number().int().min(1).max(20).optional() }),
}), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params['id']);
  if (!id.success) throw AppError.badRequest('Invalid feed item id', 'VALIDATION_ERROR');
  const limit = z.coerce.number().int().min(1).max(20).optional().safeParse(req.query['limit']);
  if (!limit.success) throw AppError.badRequest('limit must be 1 to 20', 'VALIDATION_ERROR');
  res.json(await depositSuggestions.findDepositGroupings(req.tenantId, req.companyId, id.data, { limit: limit.data }));
});

// ─── Transfers and deposits from the feed (U-171, feed-match-post-v1) ───
// One database transaction each: post, then match the feed item(s) to the
// entry. Exact decimals; amounts in the feed sign (positive = money out).
// Feed rows locked in id order FOR UPDATE SKIP LOCKED: a row another request
// still holds after a short look (FEED_ROW_WAIT, U-187) is 409 FEED_ITEM_IN_USE {id}; a row not pending or assigned is 409
// FEED_ITEM_NOT_PENDING {id, status}. Idempotency-Key required on the posts.

const feedItemIdParam = z.object({ id: z.string().uuid() });
const transferCandidatesQuery = z.object({
  windowDays: z.coerce.number().int().min(1).max(feedTransfer.TRANSFER_WINDOW_MAX).optional(),
});
const feedTransferSchema = z.object({
  otherFeedItemId: z.string().uuid().optional(),
  toAccountId: z.string().uuid().optional(),
  // feed-guards-v1 (U-200): record the transfer although the line matches an entry already in the books.
  force: z.boolean().optional(),
  closingPassword: z.string().optional(),
  overrideConfirmed: z.boolean().optional(),
}).strict().refine((b) => (b.otherFeedItemId ? 1 : 0) + (b.toAccountId ? 1 : 0) === 1, {
  message: 'Send exactly one of otherFeedItemId or toAccountId',
});
const feeAmount = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'an amount like 20.54 (at most 12 digits and 2 decimals)')
  .refine((s) => /[1-9]/.test(s), 'must be more than 0');
const feedDepositSchema = z.object({
  sourceTransactionIds: z.array(z.string().uuid()).min(1).max(feedDeposit.MAX_DEPOSIT_PAYMENTS)
    .refine((ids) => new Set(ids).size === ids.length, 'the same payment is listed twice'),
  feeLines: z.array(z.object({
    accountId: z.string().uuid(),
    amount: feeAmount,
    memo: z.string().max(500).optional(),
  }).strict()).max(feedDeposit.MAX_FEE_LINES).optional(),
  closingPassword: z.string().optional(),
  overrideConfirmed: z.boolean().optional(),
}).strict();

function parseFeedItemId(req: Request): string {
  const id = feedItemIdParam.shape.id.safeParse(req.params['id']);
  if (!id.success) throw AppError.badRequest('Invalid feed item id', 'VALIDATION_ERROR');
  return id.data;
}

bankingRouter.get('/feed/:id/transfer-candidates', describe({
  summary: 'Bank lines on another account that could be the other side of a transfer (feed-match-post-v1)',
  description: 'Response {candidates: [{feedItemId, accountId, accountName, date, amount}]}: pending or assigned feed items of '
    + 'this company on another GL account (pairs on the same account are left out, also across two connections) with the exact '
    + 'opposite amount, dated within windowDays (1-10, default 3) of this item, closest date first, at most 50. amount is the other '
    + 'item\'s amount in the feed sign (positive = money out), a decimal string. 404 when the item is not in this company.',
  params: feedItemIdParam,
  query: transferCandidatesQuery,
}), async (req, res) => {
  const id = parseFeedItemId(req);
  const q = transferCandidatesQuery.safeParse(req.query);
  if (!q.success) throw AppError.badRequest('windowDays must be 1 to 10', 'VALIDATION_ERROR');
  const candidates = await feedTransfer.listTransferCandidates(
    req.tenantId, req.companyId, id, q.data.windowDays ?? feedTransfer.TRANSFER_WINDOW_DEFAULT,
  );
  res.json({ candidates });
});

const feedPostedItemsDoc = z.array(z.object({ feedItemId: z.string().uuid(), journalLineId: z.string().uuid() }));
const undoGroupIdDoc = z.string().uuid().describe('feed-undo-v1: POST /banking/feed/undo {undoGroupId} takes it back');

bankingRouter.post('/feed/:id/transfer', requireIdempotencyKey, closingPasswordLimiter, lockContextMiddleware,
  idempotent({ successStatus: 200 }), validate(feedTransferSchema), describe({
    summary: 'Post one transfer for a bank line and its other side, and match it (feed-match-post-v1)',
    description: 'Body {otherFeedItemId | toAccountId, force?, closingPassword?}. Posts ONE transfer (source bank_feed, source id = this '
      + 'item) and matches this item, and otherFeedItemId when sent, to it in one database transaction: both or nothing. The '
      + 'transfer is dated on the money-out side (the item with the positive amount; with toAccountId, this item\'s date) and the '
      + 'closing date is checked against that date. Amounts post exactly as stored. otherFeedItemId must be a pending or assigned '
      + 'item of this company on another GL account with the exact opposite amount, at most 10 days apart; toAccountId a balance '
      + 'sheet account of this company other than this item\'s account, Payments Clearing, A/R and A/P. Otherwise 400 '
      + 'TRANSFER_MISMATCH {field: otherFeedItemId | account | amount | date | toAccountId}. Response {transaction, items: '
      + '[{feedItemId, journalLineId}]} (the transfer line on each item\'s account). 409 FEED_ITEM_NOT_PENDING {id, status}, 409 '
      + 'FEED_ITEM_IN_USE {id}, 409 FEED_ITEM_POSSIBLE_DUPLICATE {id, possibleDuplicateOf} (either item still flagged as a '
      + 'possible duplicate: keep or remove it first with POST /banking/feed/:id/duplicate). feed-guards-v1: with toAccountId, '
      + 'a bank line that matches an entry already in the books (a candidate of GET /banking/feed/:id/match-candidates, e.g. the '
      + 'other side of a transfer accepted from the other account\'s file) is 409 FEED_ITEM_HAS_MATCH {id, candidates: '
      + '[{transactionId, journalLineId, txnType, txnDate}] (closest date first, at most 5)} and nothing posts; match it instead, '
      + 'or send force: true to record the transfer anyway. otherFeedItemId is not checked (both lines are waiting). '
      + 'Idempotency-Key required (400 IDEMPOTENCY_KEY_REQUIRED). Audited per item. '
      + FEED_CLOSED_PERIOD_NOTE,
    params: feedItemIdParam,
    body: feedTransferSchema,
    response: z.object({ transaction: z.record(z.string(), z.unknown()), items: feedPostedItemsDoc, undoGroupId: undoGroupIdDoc }),
  }), async (req, res) => {
    const id = parseFeedItemId(req);
    const body = req.body as z.infer<typeof feedTransferSchema>;
    const target: feedTransfer.TransferRequest = body.otherFeedItemId
      ? { otherFeedItemId: body.otherFeedItemId, force: body.force }
      : { toAccountId: body.toAccountId!, force: body.force };
    res.json(await feedTransfer.postFeedTransfer(req.tenantId, req.companyId, id, target, req.userId));
  });

bankingRouter.post('/feed/:id/deposit', requirePermission('receive_payment', 'read'), requireIdempotencyKey, closingPasswordLimiter,
  lockContextMiddleware, idempotent({ successStatus: 200 }), validate(feedDepositSchema), describe({
    summary: 'Record a bank deposit of waiting payments, net of fees, for a money-in bank line, and match it (feed-match-post-v1)',
    description: 'Body {sourceTransactionIds (1-100, no repeats), feeLines?: [{accountId, amount ^\\d{1,12}(\\.\\d{1,2})?$ more than 0, '
      + 'memo? at most 500}] (at most 10), closingPassword?}. The engine reads each payment\'s live Payments Clearing amount and '
      + 'posts ONE deposit dated on this item\'s date (source bank_feed, source id = this item): Dr the bank account (the bank '
      + 'amount), Cr Payments Clearing per payment (linked to it, so it leaves the waiting list exactly), Dr each fee account. '
      + 'The payments less the fees must equal the bank amount exactly, else 400 FEED_ITEM_MISMATCH {difference = bank amount - '
      + '(payments - fees), paymentsTotal, feesTotal, amount}; a money-out item is 400 FEED_ITEM_MISMATCH {reason: not_money_in}. '
      + 'A fee account must be in this company and not a bank or card account, Payments Clearing, A/R or A/P: 400 '
      + 'FEE_ACCOUNT_INVALID {accountId}. A payment not waiting in Payments Clearing (not found, not posted, already deposited, '
      + 'nothing left) is 400 PAYMENT_NOT_PENDING_DEPOSIT {id}; a bounced one 409 PAYMENT_BOUNCED {paymentId}. Matches this item '
      + 'to the deposit in the same database transaction. Response {transaction, items: [{feedItemId, journalLineId}], payments: '
      + '[{id, amount}]}. Voiding or deleting the deposit puts the payments back in Payments Clearing. 409 FEED_ITEM_NOT_PENDING '
      + '{id, status}, 409 FEED_ITEM_IN_USE {id}, 409 FEED_ITEM_POSSIBLE_DUPLICATE {id, possibleDuplicateOf} (keep or remove '
      + 'it first with POST /banking/feed/:id/duplicate). Permissions: banking and receive_payment (read). Idempotency-Key required (400 '
      + 'IDEMPOTENCY_KEY_REQUIRED). Audited. ' + FEED_CLOSED_PERIOD_NOTE,
    params: feedItemIdParam,
    body: feedDepositSchema,
    response: z.object({
      transaction: z.record(z.string(), z.unknown()),
      items: feedPostedItemsDoc,
      payments: z.array(z.object({ id: z.string().uuid(), amount: z.string() })),
      undoGroupId: undoGroupIdDoc,
    }),
  }), async (req, res) => {
    const id = parseFeedItemId(req);
    const body = req.body as z.infer<typeof feedDepositSchema>;
    res.json(await feedDeposit.postFeedDeposit(req.tenantId, req.companyId, id, {
      sourceTransactionIds: body.sourceTransactionIds,
      feeLines: body.feeLines,
    }, req.userId));
  });

bankingRouter.get('/feed/:id/match-candidates', describe({
  summary: 'Journal lines a bank feed item may match (feed-match-v2)',
  description: 'Response {candidates: [{id (the entry), journalLineId, txnType, txnNumber, txnDate, total, amount (feed sign), memo, '
    + 'lineDescription, checkNumber, printStatus, source, contactName}]}: lines on the item\'s bank account, a credit for money out '
    + 'or a debit for money in, for exactly the amount, on posted entries within 15 days, not held by another feed item. One row per '
    + 'line (a payroll entry with two bank lines is two rows). Bill payments first, then by date distance.',
}), async (req, res) => {
  const candidates = await bankFeedService.findMatchCandidates(req.tenantId, req.params['id']!);
  res.json({ candidates });
});

bankingRouter.put('/feed/:id/exclude', describe({
  summary: 'Exclude a bank feed item',
  description: 'A pending or assigned item only: ' + FEED_NOT_PENDING_NOTE + ' Audited.',
}), async (req, res) => {
  await bankFeedService.exclude(req.tenantId, req.params['id']!, req.userId);
  res.json({ message: 'Excluded' });
});

// Undo an exclusion. The confirm dialog has always promised this was possible;
// until now nothing implemented it.
bankingRouter.put('/feed/:id/unexclude', describe({
  summary: 'Restore an excluded bank feed item',
  description: 'An excluded item goes back to pending (a row removed as a duplicate comes back still flagged). Any other item: '
    + FEED_NOT_PENDING_NOTE + ' Audited.',
}), async (req, res) => {
  await bankFeedService.unexclude(req.tenantId, req.params['id']!, req.userId);
  res.json({ message: 'Restored' });
});


bankingRouter.post('/feed/bulk-unexclude', validate(bulkExcludeSchema), async (req, res) => {
  const result = await bankFeedService.bulkUnexclude(req.tenantId, req.body.feedItemIds, req.userId);
  res.json(result);
});

bankingRouter.post('/feed/bulk-approve', closingPasswordLimiter, lockContextMiddleware, validate(bulkApproveSchema), describe({
  summary: 'Approve (post) many bank feed items',
  description: 'Response {approved, skipped, failed, failures: [{id, error, code?}]}. ' + FEED_BULK_CLOSED_PERIOD_NOTE,
}), bulkClosingPasswordPrecheck, async (req, res) => {
  // Now posts STAGED ('assigned') items (two-phase workflow); items not yet
  // assigned are skipped, never posted.
  const result = await bankFeedService.bulkApprove(req.tenantId, req.body.feedItemIds, req.userId, req.companyId);
  res.json(result);
});

// Bulk ASSIGN — stage the same category across many pending/assigned items.
bankingRouter.post('/feed/bulk-assign', validate(bulkAssignSchema), async (req, res) => {
  const { feedItemIds, accountId, contactId, tagId, memo } = req.body;
  const result = await bankFeedService.bulkAssign(
    req.tenantId, feedItemIds, { accountId, contactId, tagId, memo }, req.userId,
  );
  res.json(result);
});

bankingRouter.post('/feed/bulk-categorize', closingPasswordLimiter, lockContextMiddleware, validate(bulkCategorizeSchema), describe({
  summary: 'Categorize (post) many bank feed items to one account',
  description: 'Response {categorized, failures: [{id, error, code?}]}. ' + FEED_BULK_CLOSED_PERIOD_NOTE,
}), bulkClosingPasswordPrecheck, async (req, res) => {
  const { feedItemIds, accountId, contactId, memo, tagId } = req.body;
  const result = await bankFeedService.bulkCategorize(req.tenantId, feedItemIds, accountId, contactId, memo, tagId, req.userId, req.companyId);
  res.json(result);
});

// Post selected PENDING rows to the suspense account. The books stay
// complete (the bank reconciles) while the classification work moves to
// Practice -> Uncategorized. The destination account is resolved by role
// server-side; the request carries no account id.
bankingRouter.post('/feed/bulk-post-to-suspense', closingPasswordLimiter, lockContextMiddleware, validate(bulkPostToSuspenseSchema), describe({
  summary: 'Post many pending bank feed items to the suspense account',
  description: 'Response {suspenseAccountId, posted, skipped, failures: [{id, error, code?}]}. ' + FEED_BULK_CLOSED_PERIOD_NOTE,
}), bulkClosingPasswordPrecheck, async (req, res) => {
  const result = await suspenseService.postFeedItemsToSuspense(
    req.tenantId, req.body.feedItemIds, req.userId, req.companyId,
  );
  res.json(result);
});

// Bank Feed bulk "set name": overwrite the displayed description for selected items.
// Bulk "Set payee" from the Uncategorized page: one contact onto many
// still-pending lines, without staging them (see bankFeedService.bulkSetContact).
const feedSkippedDoc = z.array(z.object({ id: z.string().uuid(), reason: z.string() }));
bankingRouter.post('/feed/bulk-set-contact', validate(bulkSetContactSchema), describe({
  summary: 'Set one payee on many bank feed lines',
  description: 'Body {feedItemIds (1-500), contactId (uuid | null = clear), allWaiting?}. Response {updated, skipped: [{id, reason}], '
    + 'accountsFilled?}. Without allWaiting: pending lines only get the suggested contact (status unchanged); every other line is '
    + 'skipped (reason already_<status>, not_found_or_wrong_tenant). allWaiting: true (feed-fields-v1) sets the payee on every '
    + 'waiting line: a pending line gets the suggested contact, an assigned (staged) line the staged contact (what approve and '
    + 'accept post); any account already chosen is kept; a pending line with no account and no staged split gets the payee\'s '
    + 'account as GET /banking/feed/suggest-account answers it (matchType history, confidence 0.95 for the contact\'s default '
    + 'account, 0.80 for the account of its latest entry), listed in accountsFilled [{id, accountId, source: default | recent}]. '
    + 'Posted, matched and excluded lines are skipped (already_<status>); a line that changed meanwhile is skipped (changed). '
    + 'contactId null clears the payee and keeps the account. 400 when the contact is not this tenant\'s.',
  body: bulkSetContactSchema,
  response: z.object({
    updated: z.number().int(), skipped: feedSkippedDoc,
    accountsFilled: z.array(z.object({ id: z.string().uuid(), accountId: z.string().uuid(), source: z.enum(['default', 'recent']) })).optional(),
  }),
}), async (req, res) => {
  const { feedItemIds, contactId, allWaiting } = req.body as { feedItemIds: string[]; contactId: string | null; allWaiting?: boolean };
  const result = await bankFeedService.bulkSetContact(req.tenantId, feedItemIds, contactId, { allWaiting });
  res.json(result);
});

bankingRouter.post('/feed/bulk-set-name', async (req, res) => {
  const { feedItemIds, name } = req.body as { feedItemIds?: string[]; name?: string };
  if (!Array.isArray(feedItemIds) || feedItemIds.length === 0) {
    res.status(400).json({ error: { message: 'feedItemIds array required' } });
    return;
  }
  if (typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: { message: 'name required' } });
    return;
  }
  const result = await bankFeedService.bulkSetName(req.tenantId, feedItemIds, name);
  res.json(result);
});

// ADR 0XX §7 — Bank Feed bulk "set tag" on already-categorized feed items.
bankingRouter.post('/feed/bulk-set-tag', validate(bulkSetTagSchema), describe({
  summary: 'Set one tag on many bank feed lines',
  description: 'Body {feedItemIds (1-500), tagId (uuid | null = untagged; omitted = null), waitingOnly?}. Response {updated, '
    + 'failures: [{id, error}], skipped?}. Without waitingOnly: a waiting line gets the staged tag (assigned_tag_id) and a posted '
    + 'line\'s entry is re-tagged (every journal line); other lines are failures. waitingOnly: true (feed-fields-v1) tags waiting '
    + 'lines only, where accept reads the tag: a pending line\'s suggested tag, an assigned line\'s staged tag; posted, matched '
    + 'and excluded lines are never re-tagged and are listed in skipped [{id, reason: already_<status> | not_found_or_wrong_tenant '
    + '| changed}]. 400 when the tag is not this tenant\'s.',
  body: bulkSetTagSchema,
  response: z.object({
    updated: z.number().int(),
    failures: z.array(z.object({ id: z.string(), error: z.string() })),
    skipped: feedSkippedDoc.optional(),
  }),
}), async (req, res) => {
  const { feedItemIds, tagId, waitingOnly } = req.body as { feedItemIds: string[]; tagId?: string | null; waitingOnly?: boolean };
  const result = await bankFeedService.bulkSetTag(req.tenantId, feedItemIds, tagId ?? null, { waitingOnly });
  res.json(result);
});

// feed-fields-v1: payees from the bank text, never a new contact.
bankingRouter.post('/feed/fill-payees', validate(fillPayeesSchema), describe({
  summary: 'Fill payees from the bank text (feed-fields-v1)',
  description: 'Body {feedItemIds (1-500) | allPending: true, bankConnectionId?, dryRun?}. Looks at waiting (pending or assigned) '
    + 'lines of the active company that have no payee (no suggested and no staged contact). A line gets a payee from trusted '
    + 'categorization history for its bank text (the import\'s history key; 3+ confirmations, under 20% overridden), else when '
    + 'its cleaned name equals exactly one active contact\'s name (case-insensitive; two or more = skipped). Response '
    + '{proposals: [{id, contactId, contactName, source: history | name}], filled, scanned, truncated}. dryRun: true writes '
    + 'nothing (filled 0). Otherwise a pending line gets the suggested contact, an assigned line the staged contact, only while it '
    + 'still has none. No contact is created; no account, tag, memo, date or amount changes. allPending reads 500 lines a page, '
    + 'up to 10,000 (truncated: true when it stopped there).',
  body: fillPayeesSchema,
  response: z.object({
    proposals: z.array(z.object({
      id: z.string().uuid(), contactId: z.string().uuid(), contactName: z.string(), source: z.enum(['history', 'name']),
    })),
    filled: z.number().int(), scanned: z.number().int(), truncated: z.boolean(),
  }),
}), async (req, res) => {
  const b = req.body as { feedItemIds?: string[]; allPending?: boolean; bankConnectionId?: string; dryRun?: boolean };
  res.json(await fillPayees(req.tenantId, req.companyId, b, { dryRun: b.dryRun }));
});

// feed-fields-v1: AI name clean-up, only when asked.
bankingRouter.post('/feed/clean-names', validate(cleanNamesSchema), describe({
  summary: 'Clean up bank line names with AI, on request (feed-fields-v1)',
  description: 'Body {feedItemIds (1-500) | allPending: true, bankConnectionId?, afterId?}. Waiting (pending or assigned) lines of '
    + 'the active company; at most 500 a call (allPending: send afterId = nextAfterId to go on). The configured categorization '
    + 'provider reads each line\'s bank text and only its cleaned name is used: the line\'s description is rewritten; '
    + 'original_description keeps the bank\'s text, and POST /banking/feed/bulk-recleanse puts the built-in name back. No payee, '
    + 'account, tag, memo or amount changes and no contact is created. A name equal to an active contact\'s takes that spelling. '
    + 'Response {cleaned: [{id, description}], unchanged: [id], failures: [{id, code: AI_FAILED, error}], nextAfterId}. '
    + '409 AI_OFF {reason} when AI is off (ai_disabled_globally, ai_no_provider_configured, ai_function_disabled, '
    + 'ai_consent_blocked); nothing is sent. 502 AI_UNAVAILABLE when every line failed; nothing is written. Imports and '
    + 're-cleans never call AI for names on a desktop install.',
  body: cleanNamesSchema,
  response: z.object({
    cleaned: z.array(z.object({ id: z.string().uuid(), description: z.string() })),
    unchanged: z.array(z.string().uuid()),
    failures: z.array(z.object({ id: z.string().uuid(), code: z.string(), error: z.string() })),
    nextAfterId: z.string().uuid().nullable(),
  }),
}), async (req, res) => {
  res.json(await cleanNamesWithAi(req.tenantId, req.companyId, req.body));
});

bankingRouter.post('/feed/bulk-recleanse', validate(bulkRecleanseSchema), async (req, res) => {
  const result = await bankFeedService.bulkRecleanse(req.tenantId, req.body.feedItemIds);
  res.json(result);
});

// "Reprocess Rules" — re-run the rules stages (conditional + legacy bank
// rules; NOT the AI or potential-match stages) over pending feed items so
// a rule created after import applies to the backlog.
bankingRouter.post('/feed/bulk-reprocess-rules', validate(bulkReprocessRulesSchema), async (req, res) => {
  const { feedItemIds, allPending, bankConnectionId } = req.body;
  const result = await bankFeedService.reprocessRules(
    req.tenantId,
    { feedItemIds, allPending, bankConnectionId },
    req.userId,
    req.companyId,
  );
  res.json(result);
});

bankingRouter.post('/feed/bulk-exclude', validate(bulkExcludeSchema), async (req, res) => {
  const result = await bankFeedService.bulkExclude(req.tenantId, req.body.feedItemIds, req.userId);
  res.json(result);
});

bankingRouter.post('/feed/import', upload.single('file'), async (req, res) => {
  if (!req.file) { res.status(400).json({ error: { message: 'No file' } }); return; }

  // Validate the multipart form body. Multer parses into req.body as plain
  // strings/Buffers, so we run a Zod check here rather than via the route
  // middleware (which assumes application/json bodies).
  const { accountId, mapping } = req.body as { accountId?: unknown; mapping?: unknown };
  if (typeof accountId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) {
    res.status(400).json({ error: { message: 'accountId must be a UUID', code: 'VALIDATION_ERROR' } });
    return;
  }

  // mapping may arrive as a JSON string (when the form encodes it), as an
  // object (rare — depends on client), or absent. A bad JSON payload used to
  // crash the handler with an unhandled SyntaxError → generic 500.
  let parsedMapping: { date: number; description: number; amount: number } = { date: 0, description: 1, amount: 2 };
  if (mapping !== undefined) {
    try {
      const raw = typeof mapping === 'string' ? JSON.parse(mapping) : mapping;
      const d = Number(raw?.date);
      const desc = Number(raw?.description);
      const amt = Number(raw?.amount);
      if (!Number.isInteger(d) || !Number.isInteger(desc) || !Number.isInteger(amt) || d < 0 || desc < 0 || amt < 0) {
        throw new Error('mapping must have integer date/description/amount columns');
      }
      parsedMapping = { date: d, description: desc, amount: amt };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'invalid mapping';
      res.status(400).json({ error: { message: `Invalid mapping: ${msg}`, code: 'VALIDATION_ERROR' } });
      return;
    }
  }

  // Ensure we have a bank connection for this account
  let connections = await bankConnectionService.list(req.tenantId);
  let conn = connections.find((c) => c.accountId === accountId);
  if (!conn) {
    const created = await bankConnectionService.createManualConnection(req.tenantId, accountId, 'CSV Import');
    if (!created) { res.status(500).json({ error: { message: 'Failed to create connection' } }); return; }
    connections = await bankConnectionService.list(req.tenantId);
    conn = connections.find((c) => c.accountId === accountId);
  }
  if (!conn) { res.status(500).json({ error: { message: 'Failed to create connection' } }); return; }

  const content = req.file.buffer.toString('utf-8');
  const ext = req.file.originalname.toLowerCase();

  // Optional import date range (YYYY-MM-DD). Rows outside [startDate, endDate]
  // are skipped. Either bound may be omitted; a bad format is rejected.
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const { startDate, endDate } = req.body as { startDate?: unknown; endDate?: unknown };
  for (const [k, v] of [['startDate', startDate], ['endDate', endDate]] as const) {
    if (v !== undefined && v !== '' && !(typeof v === 'string' && dateRe.test(v))) {
      res.status(400).json({ error: { message: `${k} must be YYYY-MM-DD`, code: 'VALIDATION_ERROR' } });
      return;
    }
  }
  const dateRange = {
    start: typeof startDate === 'string' && startDate ? startDate : null,
    end: typeof endDate === 'string' && endDate ? endDate : null,
  };

  // bank-csv-sign-v1: how a CSV's amount column writes money out. Omitted
  // keeps the amounts as written (money out positive), as before.
  const { moneyOut } = req.body as { moneyOut?: unknown };
  if (moneyOut !== undefined && moneyOut !== '' && moneyOut !== 'negative' && moneyOut !== 'positive') {
    res.status(400).json({ error: { message: 'moneyOut must be "negative" or "positive"', code: 'VALIDATION_ERROR' } });
    return;
  }
  const csvMoneyOut = moneyOut === 'negative' || moneyOut === 'positive' ? moneyOut : undefined;

  const isOfx = ext.endsWith('.ofx') || ext.endsWith('.qfx');
  const ofxResult = isOfx ? await bankFeedService.importFromOfx(req.tenantId, conn.id, content, dateRange) : null;
  const result = ofxResult ?? await bankFeedService.importFromCsv(req.tenantId, conn.id, content, parsedMapping, dateRange, csvMoneyOut);

  // Cleansing + categorization pipelines are handled inside the service;
  // `cleansing` (additive) reports whether the AI cleanup step degraded.
  // `repeatedFitids` (OFX only, additive): bank ids that more than one
  // different line carried, in this file or against an earlier import; every
  // such line was imported, so the user should check them for a bank-side
  // double listing.
  const repeatedFitids: string[] = ofxResult?.repeatedFitids ?? [];
  // `skippedRows` (CSV only, additive): rows left out because the date or the
  // amount could not be read. 0 for OFX.
  const skippedRows = 'skippedRows' in result && typeof result.skippedRows === 'number' ? result.skippedRows : 0;
  res.status(201).json({
    imported: result.items.length, items: result.items, cleansing: result.cleansing,
    repeatedFitids,
    skippedRows,
    // Only when this import added lines: a re-import of the same file adds
    // none, and "all lines were imported" would be untrue.
    ...(repeatedFitids.length > 0 && result.items.length > 0 ? {
      warning: `${repeatedFitids.length === 1 ? 'One bank transaction id was' : `${repeatedFitids.length} bank transaction ids were`} also used by a different line, in this file or an earlier import (${repeatedFitids.slice(0, 5).join(', ')}${repeatedFitids.length > 5 ? ', ...' : ''}). Those lines were imported too; check them for a line the bank listed twice.`,
    } : {}),
  });
});

// ─── Bank file import batches (U-06, bank-import-batch-v1) ───────

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const CSV_MAPPING_MAX = 16_384;
const identityField = z.string().max(IDENTITY_FIELD_MAX);
const rawBankIdentitySchema = z.object({
  bankId: identityField.nullish().describe('OFX BANKID (routing number); optional'),
  acctId: identityField.refine((s) => s.trim() !== '', 'acctId is empty').describe('OFX ACCTID (account number)'),
}).strict();

/**
 * Takes the raw BANKID / ACCTID out of the request body before anything
 * else reads it (Q-P25u): the Idempotency-Key request hash, validation
 * errors and logs never see them. They wait in res.locals for the handler;
 * the body keeps an HMAC under the company's link key (when the company
 * has one) so a retry with another account is still a different request.
 */
async function takeBankIdentity(req: ExpressRequest, res: ExpressResponse, next: ExpressNext): Promise<void> {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || !('bankIdentity' in body)) { next(); return; }
  const raw = body['bankIdentity'];
  delete body['bankIdentity'];
  if (raw == null) { next(); return; }
  const parsed = rawBankIdentitySchema.safeParse(raw);
  if (!parsed.success) {
    // No input values in the message or details.
    throw AppError.badRequest('bankIdentity needs acctId (and optionally bankId), each at most 64 characters.', 'VALIDATION_ERROR', {
      field: 'bankIdentity',
    });
  }
  res.locals['bankIdentity'] = parsed.data;
  if (body['dryRun'] === false && req.companyId) {
    const ident = await bankIdentityOf(bankImportDb, req.tenantId, req.companyId, parsed.data, true);
    body['bankIdentityRef'] = ident.accountKeyHash;
  }
  next();
}
const importBatchRowSchema = z.object({
  line: z.number().int().min(1).describe('line (or entry) number in the source file, echoed in results and errors'),
  date: isoDate,
  amount: z.string().describe('decimal string, feed sign (positive = money out), at most 12 integer digits and 2 decimals, not zero'),
  description: z.string().describe('bank description (OFX/QFX: NAME only; MEMO goes in memo, dedupe_v1.json), at most 500 characters'),
  memo: z.string().nullish().describe('at most 1,000 characters; not part of any key'),
  checkNumber: z.number().int().min(0).max(999_999_999).nullish(),
  fitid: z.string().max(255).nullish().describe('the bank transaction id (OFX FITID)'),
  include: z.boolean().optional().describe('false skips a new or possible_duplicate row (both are inserted by default)'),
  changedAction: z.enum(['replace', 'add']).optional().describe('for a changed row: replace the existing pending item, or add the row as new'),
});
const importBatchSchema = z.object({
  accountId: z.string().uuid(),
  format: z.enum(['ofx', 'qfx', 'qif', 'csv']),
  fileName: z.string().min(1).max(255).describe('base file name only'),
  sourceFileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  sectionIndex: z.number().int().min(0),
  sectionStart: isoDate.nullish(),
  sectionEnd: isoDate.nullish(),
  amountsFlipped: z.boolean(),
  csvMapping: z.record(z.unknown()).nullish()
    .refine((m) => m == null || JSON.stringify(m).length <= CSV_MAPPING_MAX, `at most ${CSV_MAPPING_MAX} characters as JSON`)
    .describe(`the CSV column mapping, kept with the batch; at most ${CSV_MAPPING_MAX} characters as JSON`),
  dryRun: z.boolean(),
  relinkIdentity: z.boolean().optional(),
  bankIdentity: rawBankIdentitySchema.nullish().describe(
    'the file\'s raw OFX BANKID and ACCTID (loopback only, Q-P25u). The engine keeps only the last 4 characters of ACCTID '
    + 'and an HMAC of "v1|" + trim(bankId or "") + "|" + trim(acctId) under the company\'s link key; the raw values are never '
    + 'stored, logged, audited or kept with an Idempotency-Key',
  ),
  fileEndingBalance: z.string().regex(importBatchService.AMOUNT_RE, 'at most 12 digits before and 2 after the decimal point').nullish()
    .describe("decimal string in the holder's sign (after any flip)"),
  fileEndingDate: isoDate.nullish(),
  rows: z.array(importBatchRowSchema),
});

const importRowResultSchema = z.object({
  line: z.number().int(),
  status: z.enum(['new', 'duplicate', 'possible_duplicate', 'changed']),
  reason: z.enum(['same_bank_id', 'same_row', 'repeated_bank_id', 'bank_id_reused', 'similar_existing']).optional(),
  existingItemId: z.string().uuid().optional(),
  existingImportedAt: z.string().optional(),
  existingPending: z.boolean().optional(),
  existingReplaceable: z.boolean().optional()
    .describe('feed-guards-v1: changedAction replace would update the existing item (pending, nothing staged, not matched); '
      + 'existingPending stays true for an assigned item, which replace leaves alone'),
  existingAmount: z.string().optional()
    .describe('changed rows only (Q-P25af): the existing item\'s amount before this batch, decimal string in the feed sign, at least 2 decimals'),
  existingDate: z.string().optional().describe('changed rows only (Q-P25af): the existing item\'s date (YYYY-MM-DD) before this batch'),
  closedPeriod: z.boolean(),
  inserted: z.boolean(),
  replaced: z.boolean().optional(),
  replaceRefused: z.enum(['not_waiting', 'staged']).optional()
    .describe('feed-guards-v1, commit only, with replaced false: not_waiting (the existing item was accepted, excluded or is '
      + 'being posted: it may already be in the books) or staged (an account or split was staged on it, or it is matched)'),
});
const importBatchResponseSchema = z.object({
  batchId: z.string().uuid().optional().describe('commit only'),
  sameFileImportedAt: z.string().optional(),
  identityLinkedElsewhere: z.object({ accountName: z.string(), mask: z.string() }).optional().describe('dry run only'),
  insertedItemIds: z.array(z.string().uuid()),
  postProcessing: z.enum(['scheduled', 'done', 'failed', 'cancelled']).optional(),
  rows: z.array(importRowResultSchema),
  counts: z.object({
    inFile: z.number().int(), new: z.number().int(), duplicate: z.number().int(), possibleDuplicate: z.number().int(),
    changed: z.number().int(), closedPeriod: z.number().int(), inserted: z.number().int(),
  }),
  insertedTotal: z.string(),
  balanceCheck: z.object({
    fileBalance: z.string(), fileDate: z.string(), booksAtDate: z.string(), pendingTotal: z.string(), newTotal: z.string(),
    likelyInBooks: z.object({ count: z.number().int(), total: z.string() }), projected: z.string(), difference: z.string(),
  }).optional(),
});

const IMPORT_BATCH_DESCRIPTION = 'bank-import-batch-v1 (U-06). One account section of a parsed bank file. The engine computes the '
  + 'dedupe keys v1 (dedupe_v1.json), every row\'s status, the closed-period flag and the balance check; it never posts and never '
  + 'calls AI. dryRun:true previews and changes nothing (an Idempotency-Key is 400 IDEMPOTENCY_KEY_NOT_ALLOWED); dryRun:false commits '
  + 'and requires an Idempotency-Key (400 IDEMPOTENCY_KEY_REQUIRED). A commit always records a batch, inserts the new rows, the '
  + 'possible duplicates (flagged possibleDuplicate with possibleDuplicateOf on the feed item; include:false skips a row) and changed '
  + 'rows with changedAction "add" into the account\'s manual bank connection (exact duplicates are never inserted), and schedules '
  + 'post-processing (cleansing without AI; a matching rule is staged as a suggestion, never posted). The account is an asset with a '
  + 'bank register detail type (bank, checking, savings, cash, petty_cash; bank-import-account-types-v1) or a credit_card liability. '
  + 'Errors: 422 account_not_bank_or_card, '
  + 'account_not_in_company, invalid_row (details {line, field}), too_many_rows (over 20,000), batch_total_too_large; 409 '
  + 'identity_linked_elsewhere (details {accountName, mask}) unless relinkIdentity; 400 VALIDATION_ERROR; 413 over the 10 MB body '
  + 'limit; Idempotency-Key: 422 IDEMPOTENCY_KEY_REUSED, 409 IDEMPOTENCY_IN_PROGRESS, 400 IDEMPOTENCY_KEY_INVALID. Balance check '
  + '(when fileEndingBalance and fileEndingDate are sent): bank projected = booksAtDate - pendingTotal - newTotal; card (amounts owed) '
  + 'projected = booksAtDate + pendingTotal + newTotal, difference = -fileBalance - projected. Permission: a dry run needs read on '
  + 'banking, a commit needs write (Q-P25ab). bankIdentity {bankId?, acctId} is raw (loopback only, Q-P25u): the engine links '
  + 'the account by an HMAC under the company link key (made on the first commit) and the last 4 characters of acctId, and keeps '
  + 'neither raw value. A replay (Idempotency-Key) shows the live postProcessing state (scheduled, done, failed, or cancelled when '
  + 'an undo stopped it); GET /feed/import-batches shows its progress (processed of total). A changed row carries the existing item\'s '
  + 'amount and date before this batch (existingAmount, existingDate; dry run and commit) so old and new can be shown side by side.';

const importBatchListSchema = z.object({
  batches: z.array(z.object({
    id: z.string().uuid(), accountId: z.string().uuid(), bankConnectionId: z.string().uuid(), format: z.enum(['ofx', 'qfx', 'qif', 'csv']),
    fileName: z.string(), sourceFileSha256: z.string(), sectionIndex: z.number().int(), sectionStart: z.string().nullable(),
    sectionEnd: z.string().nullable(), amountsFlipped: z.boolean(), csvMapping: z.record(z.unknown()).nullable(),
    fileEndingBalance: z.string().nullable(), fileEndingDate: z.string().nullable(),
    counts: z.object({
      inFile: z.number().int(), new: z.number().int(), duplicate: z.number().int(), possibleDuplicate: z.number().int(),
      changed: z.number().int(), closedPeriod: z.number().int(), inserted: z.number().int(),
    }),
    insertedTotal: z.string(),
    postProcessing: z.enum(['scheduled', 'done', 'failed', 'cancelled'])
      .describe('scheduled while suggestions are prepared; cancelled when an undo stopped it'),
    processed: z.number().int().describe('items post-processed so far (Q-P25ad)'),
    total: z.number().int().nullable().describe('items to post-process; null until post-processing starts'),
    undoneAt: z.string().nullable(), createdAt: z.string(),
  })),
});

bankingRouter.post('/feed/import-batch', takeBankIdentity, idempotent({
  successStatus: 200,
  liveReplay: true,
  replay: async (req, entity) => importBatchService.readBatchResult(req.tenantId, entity!.id),
}), validate(importBatchSchema), describe({
  summary: 'Import a bank file section: preview (dry run) or commit',
  description: IMPORT_BATCH_DESCRIPTION,
  body: importBatchSchema,
  response: importBatchResponseSchema,
}), async (req, res) => {
  const input: importBatchService.BatchInput = {
    ...(req.body as importBatchService.BatchInput),
    bankIdentity: (res.locals['bankIdentity'] as RawBankIdentity | undefined) ?? null,
  };
  const hasKey = req.get('Idempotency-Key') !== undefined;
  if (input.dryRun && hasKey) {
    throw AppError.badRequest('A dry run takes no Idempotency-Key.', 'IDEMPOTENCY_KEY_NOT_ALLOWED');
  }
  if (!input.dryRun && !hasKey) {
    throw AppError.badRequest('Committing an import needs an Idempotency-Key header.', 'IDEMPOTENCY_KEY_REQUIRED');
  }
  const actor = { tenantId: req.tenantId, companyId: req.companyId, userId: req.userId };
  if (input.dryRun) {
    res.json(await importBatchService.previewBatch(actor, input));
    return;
  }
  const result = await importBatchService.commitBatch(actor, input);
  res.json(result);
  if (result.batchId && result.postProcessing === 'scheduled') {
    importBatchService.schedulePostProcessing(req.tenantId, result.batchId);
  }
});

bankingRouter.get('/feed/import-batches', describe({
  summary: 'List bank file import batches, newest first (bank-import-batch-v1)',
  description: 'Response {batches: [{id, accountId, bankConnectionId, format, fileName, sourceFileSha256, sectionIndex, sectionStart, '
    + 'sectionEnd, amountsFlipped, csvMapping, fileEndingBalance, fileEndingDate, counts, insertedTotal, postProcessing, processed, total, '
    + 'undoneAt, createdAt}]}. Amounts are decimal strings. processed of total is the post-processing progress, raised after each chunk '
    + '(total is null until it starts); postProcessing is scheduled, done, failed or cancelled (an undo stopped it).',
  query: z.object({
    accountId: z.string().uuid().optional(),
    format: z.enum(['ofx', 'qfx', 'qif', 'csv']).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }),
  response: importBatchListSchema,
}), async (req, res) => {
  const q = z.object({
    accountId: z.string().uuid().optional(),
    format: z.enum(['ofx', 'qfx', 'qif', 'csv']).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }).safeParse(req.query);
  if (!q.success) throw AppError.badRequest('Invalid query', 'VALIDATION_ERROR');
  res.json({ batches: await importBatchService.listBatches({ tenantId: req.tenantId, companyId: req.companyId }, q.data) });
});

bankingRouter.delete('/feed/import-batches/:id', idempotent({ successStatus: 200 }), describe({
  summary: 'Undo a bank file import batch (bank-import-batch-v1)',
  description: 'Removes the batch\'s untouched pending rows (never assigned, matched or posted) and gives the items its changed rows '
    + 'replaced their values back while they are pending, untouched and as the batch left them. Response {batchId, removed, restored, '
    + 'kept, undoneAt}. A replaced item already used counts as used (its line in this batch\'s file). '
    + '409 rows_already_used (details {lines}) when some rows were already used, unless ?pendingOnly=true (then only the untouched rows '
    + 'go); 409 already_undone; 404 NOT_FOUND. Audited. Idempotency-Key optional. While post-processing runs, the undo stops it after '
    + 'its current chunk and then undoes (postProcessing becomes cancelled); when the undo does not go through, post-processing goes '
    + 'on. 409 still_preparing only when post-processing did not stop within 20 s: nothing was undone, try again.',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({ pendingOnly: z.enum(['true', 'false']).optional() }),
}), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params['id']);
  if (!id.success) throw AppError.badRequest('Invalid batch id', 'VALIDATION_ERROR');
  const pendingOnly = req.query['pendingOnly'] === 'true';
  res.json(await importBatchService.undoBatch({ tenantId: req.tenantId, companyId: req.companyId, userId: req.userId }, id.data, pendingOnly));
});

const connectionLookupSchema = z.object({
  bankId: identityField.nullish().describe('OFX BANKID; optional'),
  acctId: identityField.optional().describe('OFX ACCTID: matched through the company link key; never kept'),
  mask: z.string().min(1).max(10).optional().describe('a masked number (at most 4 digits); default: the last 4 of acctId'),
}).strict();

bankingRouter.post('/connections/lookup', describe({
  summary: 'Find the bank connection a bank file belongs to (bank-import-batch-v1)',
  description: 'Body {bankId?, acctId?, mask?} (raw numbers travel in the body, never the query string; Q-P25u). First the '
    + 'connections whose identity saved by an earlier import matches bankId/acctId (an HMAC under the company link key; never '
    + 'creates the key), else the connections with the mask (default: the last 4 characters of acctId). Company-scoped. Needs '
    + 'read permission on banking (Q-P25ab). Response {matches: [{connectionId, accountId, accountName, mask, via: "hash"|"mask"}]}. '
    + '400 VALIDATION_ERROR when neither acctId nor mask is given, or the mask shows more than 4 digits. Nothing is stored.',
  body: connectionLookupSchema,
}), async (req, res) => {
  const q = connectionLookupSchema.safeParse(req.body ?? {});
  if (!q.success || (!q.data.acctId?.trim() && !q.data.mask)) {
    throw AppError.badRequest('Give acctId or mask', 'VALIDATION_ERROR');
  }
  res.json({ matches: await importBatchService.lookupConnections({ tenantId: req.tenantId, companyId: req.companyId }, q.data) });
});

// ─── Bank Statements (statement-driven reconciliation) ───────────

bankingRouter.get('/statements', async (req, res) => {
  const filters = bankStatementFiltersSchema.parse({
    accountId: req.query['account_id'] || undefined,
    limit: req.query['limit'] || undefined,
    offset: req.query['offset'] || undefined,
  });
  // Lazy, idempotent backfill of statement records from historical
  // completed parse jobs (at most one scan per tenant per process).
  await bankStatementsService.ensureBackfill(req.tenantId);
  // company-scope-v2: an AI connection lists its company's and shared statements; people keep the whole file.
  const result = await bankStatementsService.listStatements(req.tenantId, {
    ...filters, companyId: isAgentPrincipal(req) ? req.companyId : undefined,
  });
  res.json(result);
});

// Account auto-suggest for the statement upload flow: given the parsed
// masked account number, return the account the most recent statement with
// the same masked number was imported into.
bankingRouter.get('/statements/suggest-account', async (req, res) => {
  const masked = String(req.query['masked'] ?? '');
  const suggestion = masked ? await bankStatementsService.suggestAccountForMasked(req.tenantId, masked) : null;
  res.json({ suggestion });
});

// Reconcile-only import of an OFX/QFX/QBO bank download: parses the file
// synchronously (no OCR/AI) into a bank_statements row + statement lines
// for the match engine. Nothing lands in the bank feed. When accountId is
// omitted and the file's masked account number has no prior statement to
// infer from, responds { needsAccount: true, summary } and the client
// re-posts with the user's account choice.
bankingRouter.post('/statements/import-ofx', validate(importOfxStatementSchema), async (req, res) => {
  const result = await bankStatementsService.importStatementFromOfx(req.tenantId, {
    content: req.body.content,
    accountId: req.body.accountId,
    fileName: req.body.fileName,
    userId: req.userId,
  });
  res.status('needsAccount' in result && result.needsAccount ? 200 : 201).json(result);
});

// Dismiss / restore "no statement on file for YYYY-MM" gap warnings.
const statementGapsSchema = z.object({
  accountId: z.string().uuid(),
  months: z.array(z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)).max(240).optional(),
});
bankingRouter.post('/statements/gaps/dismiss', validate(statementGapsSchema), async (req, res) => {
  const result = await bankStatementsService.dismissStatementGaps(
    req.tenantId, req.userId, req.body.accountId, req.body.months ?? [],
  );
  res.json(result);
});
bankingRouter.post('/statements/gaps/restore', validate(statementGapsSchema), async (req, res) => {
  const result = await bankStatementsService.restoreStatementGaps(
    req.tenantId, req.userId, req.body.accountId, req.body.months,
  );
  res.json(result);
});

// Explicit backfill trigger (the statements list also runs it lazily).
bankingRouter.post('/statements/backfill', async (req, res) => {
  const result = await bankStatementsService.backfillBankStatements(req.tenantId);
  res.json(result);
});

// ─── Reconciliation ──────────────────────────────────────────────

bankingRouter.get('/reconciliations', async (req, res) => {
  const history = await reconciliationService.getHistory(req.tenantId, req.query['account_id'] as string, req.companyId);
  // Electronic sign-off badges (migration 0214); staleness evaluated here.
  const signoffs = await reconciliationSignoffService.getReconSignoffsForMany(
    req.tenantId, history.map((r) => ({ id: r.id, status: r.status })),
  );
  res.json({ reconciliations: history.map((r) => ({ ...r, signoffs: signoffs.get(r.id) })) });
});

// Worksheet response, shared by the reconciliation routes below (U-188,
// U-189). Documented once here; each route links to it.
const RECON_RESPONSE_DOC = 'The reconciliation: its stored columns (beginningBalance, statementEndingBalance as decimal strings '
  + 'in the account\'s books sign, a card or other liability negative when owed; serviceChargeAmount/Date/AccountId/TxnId, '
  + 'interestAmount/Date/AccountId/TxnId, includeLaterLines) plus clearedBalanceExact and differenceExact (decimal strings, 4 places; '
  + 'clearedBalance and difference are the same figures as JSON numbers, kept for older clients), clearedDeposits and '
  + 'clearedPayments {count, total} (ticked lines with amount > 0, and the rest; totals in books sign; pending charges included), '
  + 'pending {serviceCharge, interest} ({amount, date, accountId} not yet posted, else null; they count in the cleared balance: '
  + 'cleared = beginningBalance + interest - serviceCharge + the ticked line amounts), beginningBalanceDrift {reconciliationId, '
  + 'expected, actual, difference} or null (the prior completed reconciliation\'s stored ending balance against its beginning '
  + 'balance plus the lines it cleared that are still posted), postingLocked (a pending charge is dated on or before the '
  + 'closing date: complete needs closingPassword), statement, continuityWarning (numbers). The full view adds lines[]: '
  + 'journal_line_id, is_cleared, txn_date, txn_type, txn_number, check_number, contact_name, debit, credit, amount (debit - credit, '
  + 'string), afterStatementDate, fromBankFeed (an accepted bank-file row stands behind the line), source, sourceId, '
  + 'likely_duplicate, duplicate_of. view=summary leaves lines out.';

bankingRouter.post('/reconciliations', idempotent({ successStatus: 201 }), validate(startReconciliationSchema), describe({
  summary: 'Start a reconciliation (reconcile-exact-v1, reconcile-begin-v1)',
  description: 'Manual (accountId, statementDate, statementEndingBalance) or from a stored statement (statementId). A liability\'s '
    + 'ending balance is typed as printed (positive = owed) and stored flipped. serviceCharge / interest {amount > 0 (2 places), '
    + 'date, accountId}: counted in the cleared balance at once, posted by complete; the account must be in the company, active '
    + 'and not the reconciled account (400 RECONCILE_CHARGE_ACCOUNT_INVALID {kind, reason}). includeLaterLines: the worksheet also '
    + 'holds uncleared lines dated after the statement date. precheck: bank_feed ticks a line when an accepted bank-file row '
    + 'names it (or, for rows from before line links, its entry and the reconciled account), the entry is not voided and the bank '
    + 'posted it on or before the statement date. 409 RECONCILIATION_IN_PROGRESS {reconciliationId} when the account already has one '
    + 'in progress (also for two starts at once). 409 RECONCILE_STATEMENT_DATE_ORDER {latestReconciliationId, latestStatementDate} '
    + 'when the statement date is on or before the latest completed reconciliation\'s (reconcile-hardening-v1); the beginning '
    + 'balance is that reconciliation\'s ending balance (latest statement date, then latest finish). Response 201 {reconciliation}: the summary view (no lines) plus statementId. '
    + RECON_RESPONSE_DOC,
}), async (req, res) => {
  const recon = await reconciliationService.start(
    req.tenantId, req.body.accountId, req.body.statementDate, req.body.statementEndingBalance,
    {
      statementId: req.body.statementId,
      serviceCharge: req.body.serviceCharge,
      interest: req.body.interest,
      includeLaterLines: req.body.includeLaterLines,
      precheck: req.body.precheck,
      userId: req.userId,
      companyId: req.companyId,
    },
  );
  res.status(201).json({ reconciliation: recon });
});

// ─── Statement Match Engine (wave 1) ─────────────────────────────

// Run the scored matcher against the linked statement's lines and apply:
// AUTO matches clear their worksheet lines; SUGGEST matches persist for the
// picker; the response carries suggestions / unmatched / outstanding.
bankingRouter.post('/reconciliations/:id/match-statement', async (req, res) => {
  const result = await statementMatchService.matchStatement(
    req.tenantId, req.params['id']!, { apply: true, userId: req.userId },
  );
  res.json(result);
});

// Persisted match state for the worksheet (render after reload).
bankingRouter.get('/reconciliations/:id/statement-matches', async (req, res) => {
  const result = await statementMatchService.getStatementMatches(req.tenantId, req.params['id']!);
  res.json(result);
});

// Confirm a suggested (or explicitly chosen) worksheet journal line for a
// statement line — clears the worksheet line. Wave 2 grouped forms:
// journalLineIds (2..5) confirms a one-statement-line ↔ many-worksheet-lines
// set; journalLineId + memberStatementLineIds confirms a many-statement-
// lines ↔ one-worksheet-line set from the primary line.
bankingRouter.post('/statement-lines/:lineId/confirm', validate(confirmStatementLineSchema), async (req, res) => {
  const { journalLineId, journalLineIds, memberStatementLineIds } = req.body as {
    journalLineId?: string; journalLineIds?: string[]; memberStatementLineIds?: string[];
  };
  let line;
  if (journalLineIds) {
    line = await statementMatchService.confirmStatementLineGroup(
      req.tenantId, req.params['lineId']!, journalLineIds, req.userId,
    );
  } else if (memberStatementLineIds) {
    line = await statementMatchService.confirmStatementLineManyToOne(
      req.tenantId, req.params['lineId']!, journalLineId!, memberStatementLineIds, req.userId,
    );
  } else {
    line = await statementMatchService.confirmStatementLine(
      req.tenantId, req.params['lineId']!, journalLineId!, req.userId,
    );
  }
  res.json({ line });
});

// Wave 2 Feature B: create a posted transaction from an unmatched statement
// line ("Add to books"), clear it on the worksheet, and confirm the line.
bankingRouter.post('/statement-lines/:lineId/create-transaction', validate(createFromStatementLineSchema), async (req, res) => {
  const result = await statementMatchService.createTransactionFromStatementLine(
    req.tenantId, req.params['lineId']!, req.body, req.userId, req.companyId,
  );
  res.status(201).json(result);
});

// Reject a suggestion (worksheet line untouched).
bankingRouter.post('/statement-lines/:lineId/reject', async (req, res) => {
  const line = await statementMatchService.rejectStatementLine(req.tenantId, req.params['lineId']!, req.userId);
  res.json({ line });
});

// Exclude an OCR-error / non-transaction statement line (hides it from the
// "not in your books" list and from re-matching). Restore = /unexclude.
bankingRouter.post('/statement-lines/:lineId/exclude', async (req, res) => {
  const line = await statementMatchService.setStatementLineExcluded(req.tenantId, req.params['lineId']!, true, req.userId);
  res.json({ line });
});
bankingRouter.post('/statement-lines/:lineId/unexclude', async (req, res) => {
  const line = await statementMatchService.setStatementLineExcluded(req.tenantId, req.params['lineId']!, false, req.userId);
  res.json({ line });
});

// Auto-clear the linked statement's transactions on the worksheet.
bankingRouter.post('/reconciliations/:id/auto-clear-statement', async (req, res) => {
  const result = await reconciliationService.autoClearStatement(req.tenantId, req.params['id']!, req.userId, req.companyId);
  res.json(result);
});

// STATEMENT_CHECK_PAYEE_V2: manually resolve the payee on a statement line
// (reconcile's "missing checks with no payee"). Also stamps the payee onto
// the matched transaction when one is linked and still payee-less.
bankingRouter.patch('/statement-lines/:lineId/payee', async (req, res) => {
  const payee = String(req.body?.payee ?? '').trim().slice(0, 255);
  if (!payee) {
    res.status(400).json({ error: { message: 'payee is required', code: 'VALIDATION_ERROR' } });
    return;
  }
  const result = await statementMatchService.setStatementLinePayee(
    req.tenantId, req.params['lineId']!, payee, req.userId,
  );
  res.json(result);
});

// Correct a misread amount on an unmatched statement line (signed: money in
// positive, money out negative — the line's stored orientation).
bankingRouter.patch('/statement-lines/:lineId/amount', async (req, res) => {
  const amount = String(req.body?.amount ?? '').trim();
  if (!amount) {
    res.status(400).json({ error: { message: 'amount is required', code: 'VALIDATION_ERROR' } });
    return;
  }
  const result = await statementMatchService.setStatementLineAmount(
    req.tenantId, req.params['lineId']!, amount, req.userId,
  );
  res.json(result);
});

// STATEMENT_CHECK_PAYEE_V2: backfill payees onto existing posted check
// transactions (from statement lines + the payroll check register), with an
// optional re-scan of stored statement PDFs through the check-image pass.
bankingRouter.post('/check-payees/backfill', async (req, res) => {
  const report = await backfillCheckPayees(
    req.tenantId,
    // Company-scoped like every sibling banking endpoint: check numbers
    // restart at ~1001 per account, so an unscoped run can stamp one
    // company's payees onto another company's checks.
    { rescan: req.body?.rescan === true, companyId: req.companyId ?? null },
    req.userId,
  );
  res.json(report);
});

// STATEMENT_CHECK_PAYEE_FEED: fill payee (and, where prior coding is
// unambiguous, the category) on UNPOSTED check rows in the bank feed, using
// statement lines already on file. The sibling /check-payees/backfill above
// repairs posted transactions; this repairs the feed rows that never got a
// payee because the statement was parsed after they arrived.
//
// Defaults to a dry run: the write path can auto-create vendor contacts, so
// the caller sees the proposed matches before anything is written.
bankingRouter.post('/feed/backfill-check-payees', async (req, res) => {
  const report = await backfillFeedItemCheckPayees(
    req.tenantId,
    {
      dryRun: req.body?.dryRun !== false,
      createMissingContacts: req.body?.createMissingContacts !== false,
      // Company-scoped like every sibling banking endpoint — check numbers
      // restart per account, so an unscoped run could cross companies.
      companyId: req.companyId ?? null,
    },
    req.userId,
  );
  res.json(report);
});

// Professional bank-to-books reconciliation (statement → adjusted bank
// balance → balance per books → unreconciled difference, schedules, book-side
// proof). The Reconcile screen polls this alongside the worksheet so the
// panel updates live while items are cleared.
bankingRouter.get('/reconciliations/:id/proof', async (req, res) => {
  const proof = await buildReconciliationProof(req.tenantId, req.params['id']!);
  res.json({ proof });
});

// Electronic sign-off (migration 0214): Preparer, then a different firm-staff
// Reviewer, on a completed reconciliation. GET is a read (banking:read via the
// router guard); POST / DELETE need banking write. The service enforces the
// order / different-person / firm-staff / own-signature rules.
const reconSignoffRoleSchema = z.object({ role: z.enum(['preparer', 'reviewer']) });

bankingRouter.get('/reconciliations/:id/signoffs', async (req, res) => {
  const canWrite = can(await resolvePermissionsForRequest(req), 'banking', 'update');
  const view = await reconciliationSignoffService.getReconSignoffView(req.tenantId, req.params['id']!, {
    userId: req.userId, isSuperAdmin: !!req.isSuperAdmin, canWrite,
  });
  res.json(view);
});

bankingRouter.post('/reconciliations/:id/signoffs', validate(reconSignoffRoleSchema), async (req, res) => {
  const signoffs = await reconciliationSignoffService.signReconciliation(
    req.tenantId, req.params['id']!, req.body.role, { userId: req.userId, isSuperAdmin: !!req.isSuperAdmin },
  );
  res.status(201).json({ signoffs });
});

bankingRouter.delete('/reconciliations/:id/signoffs/:role', async (req, res) => {
  const parsed = reconSignoffRoleSchema.safeParse({ role: req.params['role'] });
  if (!parsed.success) throw AppError.badRequest('role must be preparer or reviewer', 'VALIDATION_ERROR');
  const signoffs = await reconciliationSignoffService.removeReconSignoff(
    req.tenantId, req.params['id']!, parsed.data.role, { userId: req.userId, isSuperAdmin: !!req.isSuperAdmin },
  );
  res.json({ signoffs });
});

const reconciliationPreviewQuery = z.object({
  accountId: z.string().uuid(),
  statementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  statementEndingBalance: z.string().regex(/^-?\d{1,15}(\.\d{1,2})?$/).describe('As printed (a liability\'s positive = owed), text.'),
  includeLaterLines: z.enum(['true', 'false']).optional(),
  cleared: z.string().max(400_000).optional().describe('Comma-separated journal line ids to count as cleared.'),
  serviceChargeAmount: z.string().regex(/^\d{1,15}(\.\d{1,2})?$/).optional(),
  interestAmount: z.string().regex(/^\d{1,15}(\.\d{1,2})?$/).optional(),
}).strict();

bankingRouter.get('/reconciliations/preview', describe({
  summary: 'Preview a reconciliation start, read-only (mcp-step-ledger-v1)',
  description: 'What POST /reconciliations would put on the worksheet (same beginning balance, statement-date order and liability '
    + 'flip), and the cleared balance and difference if the cleared journal lines were ticked, with the pending charges. Writes '
    + 'nothing. Amounts are exact strings (4 places). An AI connection proposes start, ticks and finish with these ids (Q-A11j). '
    + '404 for an account of another file or hidden from the viewer; 409 RECONCILE_STATEMENT_DATE_ORDER.',
  query: reconciliationPreviewQuery,
}), async (req, res) => {
  const q = reconciliationPreviewQuery.parse(req.query);
  if (await isHiddenAccount(q.accountId)) throw AppError.notFound('Account not found');
  res.json({ preview: await reconciliationService.preview(req.tenantId, {
    accountId: q.accountId, statementDate: q.statementDate, statementEndingBalance: q.statementEndingBalance,
    includeLaterLines: q.includeLaterLines === 'true',
    cleared: q.cleared ? q.cleared.split(',').filter((s) => /^[0-9a-f-]{36}$/i.test(s)) : [],
    serviceChargeAmount: q.serviceChargeAmount ?? null, interestAmount: q.interestAmount ?? null,
    companyId: req.companyId,
  }) });
});

bankingRouter.get('/reconciliations/:id', describe({
  summary: 'A reconciliation worksheet (reconcile-exact-v1)',
  description: 'Response {reconciliation}. ' + RECON_RESPONSE_DOC,
  query: reconciliationViewQuerySchema,
}), async (req, res) => {
  const { view } = reconciliationViewQuerySchema.parse(req.query);
  const recon = await reconciliationService.getReconciliationView(req.tenantId, req.params['id']!, view, req.companyId);
  res.json({ reconciliation: recon });
});

// Edit header fields (statement ending balance, date, Begin charges) on an
// in-progress rec.
bankingRouter.patch('/reconciliations/:id', validate(updateReconciliationSchema), describe({
  summary: 'Change statement info of an in-progress reconciliation (reconcile-begin-v1)',
  description: 'Any of statementEndingBalance (a liability\'s printed figure is flipped, as on start), statementDate, serviceCharge, '
    + 'interest ({amount, date, accountId} or null to remove). A charge complete already posted can\'t change: 409 '
    + 'RECONCILE_CHARGE_POSTED {kind, transactionId} (the same value again is accepted); once that entry is voided or deleted the '
    + 'charge is pending again and may change (sent again, even unchanged, the next complete posts it). A new statementDate on or '
    + 'before the latest completed reconciliation\'s: 409 RECONCILE_STATEMENT_DATE_ORDER {latestReconciliationId, '
    + 'latestStatementDate}. 409 RECONCILIATION_NOT_IN_PROGRESS '
    + '{status}. Audited. Response {reconciliation} (view=summary: no lines). ' + RECON_RESPONSE_DOC,
  query: reconciliationViewQuerySchema,
}), async (req, res) => {
  const { view } = reconciliationViewQuerySchema.parse(req.query);
  await reconciliationService.applyHeaderUpdate(req.tenantId, req.params['id']!, req.body, req.userId, req.companyId);
  const recon = await reconciliationService.getReconciliationView(req.tenantId, req.params['id']!, view, req.companyId);
  res.json({ reconciliation: recon });
});

bankingRouter.put('/reconciliations/:id/lines', validate(updateReconciliationLinesSchema), describe({
  summary: 'Tick and untick worksheet lines (reconcile-exact-v1)',
  description: 'Body {lines: [{journalLineId, isCleared}]}, up to 10,000; the last entry for a line wins, lines not on the worksheet '
    + 'are ignored. Serialized with other ticks and complete by a row lock. 409 RECONCILIATION_NOT_IN_PROGRESS {status} once the '
    + 'reconciliation was completed or discarded. Response {reconciliation}; view=summary leaves the lines out. ' + RECON_RESPONSE_DOC,
  query: reconciliationViewQuerySchema,
}), async (req, res) => {
  const { view } = reconciliationViewQuerySchema.parse(req.query);
  await reconciliationService.applyLineUpdates(req.tenantId, req.params['id']!, req.body.lines, req.companyId);
  const recon = await reconciliationService.getReconciliationView(req.tenantId, req.params['id']!, view, req.companyId);
  res.json({ reconciliation: recon });
});

// Cancel (discard) an in-progress rec so the account can start fresh.
bankingRouter.post('/reconciliations/:id/cancel', describe({
  summary: 'Discard an in-progress reconciliation',
  description: 'Deletes the worksheet (nothing is posted), resets statement-line matches and unlinks its statement; audited in the '
    + 'same transaction. 409 RECONCILIATION_NOT_IN_PROGRESS {status} for a completed one (use undo). Response {message}.',
}), async (req, res) => {
  await reconciliationService.cancel(req.tenantId, req.params['id']!, req.userId, req.companyId);
  res.json({ message: 'Reconciliation canceled' });
});

// Pull transactions added after start into the worksheet.
bankingRouter.post('/reconciliations/:id/refresh', validate(refreshReconciliationSchema), describe({
  summary: 'Sync an in-progress worksheet with the books (reconcile-begin-v1)',
  description: 'Adds eligible lines not on the worksheet (posted, not cleared in a completed reconciliation, on or before the '
    + 'statement date unless includeLaterLines), ticking bank-file lines when precheck is bank_feed (the start rule); removes '
    + 'rows whose entry is no longer posted, rows whose journal line no longer exists, and, without later lines, unticked rows dated '
    + 'after the statement date. includeLaterLines, when sent, is stored. Response {added, removed, prechecked}. 409 '
    + 'RECONCILIATION_NOT_IN_PROGRESS {status}.',
}), async (req, res) => {
  const result = await reconciliationService.refreshLines(req.tenantId, req.params['id']!, req.body ?? {}, req.companyId);
  res.json(result);
});

bankingRouter.post('/reconciliations/:id/complete', closingPasswordLimiter, lockContextMiddleware, idempotent({ successStatus: 200 }), describe({
  summary: 'Finish a reconciliation (reconcile-exact-v1, reconcile-begin-v1)',
  description: 'Only at a difference of exactly 0 (4 places): else 400 RECONCILE_DIFFERENCE_NOT_ZERO {difference}. In one '
    + 'transaction posts the pending service charge (an expense: debit its account, credit the reconciled account) and interest '
    + '(a deposit: debit the reconciled account, credit its account) through the normal posting path (closing date: 423 '
    + 'TB_PERIOD_LOCKED, or closingPassword in the body, a wrong one 403; the override is audited), adds their lines as cleared, '
    + 'stores the cleared balance and difference, marks it complete and writes one audit row (cleared line ids, posted charge ids). '
    + 'A charge posted before (an undone reconciliation) is never posted again. Worksheet rows whose entry is no longer posted '
    + '(voided) or whose journal line is gone are dropped first and count for nothing (audit droppedLineIds). 409 '
    + 'RECONCILIATION_NOT_IN_PROGRESS {status}. '
    + 'Response {message, reconciliation} (summary view).',
}), async (req, res) => {
  await reconciliationService.complete(req.tenantId, req.params['id']!, req.userId, req.companyId);
  const recon = await reconciliationService.getReconciliationSummary(req.tenantId, req.params['id']!, req.companyId);
  res.json({ message: 'Reconciliation complete', reconciliation: recon });
});

// Undo is a company-admin act (U-190): the tenant role owner, or a super
// admin (the tb.routes.ts gate). Desktop mode only (owner-only-gates.ts): in
// server mode the router's banking write permission decides, as before U-190.
export function requireReconcileAdmin(req: Request, _res: Response, next: NextFunction) {
  // U-297 / Q-334: undoing a reconciliation is a human act.
  if (isAgentPrincipal(req)) {
    next(agentNotAllowed());
    return;
  }
  if (req.isSuperAdmin || req.userRole === 'owner' || !ownerOnlyGates()) {
    next();
    return;
  }
  next(AppError.forbidden('Only a company administrator can undo a reconciliation', 'RECONCILE_ADMIN_REQUIRED'));
}

bankingRouter.post('/reconciliations/:id/undo', requireReconcileAdmin, closingPasswordLimiter, lockContextMiddleware,
  validate(undoReconciliationSchema), describe({
    summary: 'Undo the latest completed reconciliation (reconcile-undo-v2)',
    description: 'Desktop mode: owner or super admin only (403 RECONCILE_ADMIN_REQUIRED); server mode: the banking write permission decides. Never an AI connection (403 AGENT_NOT_ALLOWED). mode: clear_checks (default; reopen with every line unticked), '
      + 'keep_checks (reopen with the ticks as they were at finish) or discard (reopen and discard in one step). Posted service '
      + 'charge and interest entries stay in the books in every mode and are not posted again. 409 RECONCILIATION_NOT_LATEST '
      + '{latestReconciliationId} unless it is the most recent completed one of its account; 409 RECONCILIATION_IN_PROGRESS '
      + '{reconciliationId} when another reconciliation of the account is in progress; 409 RECONCILIATION_NOT_COMPLETE {status}. '
      + 'A statement date on or before the closing date needs closingPassword (423 TB_PERIOD_LOCKED without, 403 when wrong; the '
      + 'override is audited). Sign-offs are invalidated. One audit row (action update, before {status, accountId, statementDate, clearedLineIds}, after {undo: '
      + '{mode}}). Response {message, mode}.',
  }), async (req, res) => {
    const result = await reconciliationService.undo(req.tenantId, req.params['id']!, req.userId, { mode: req.body?.mode, companyId: req.companyId });
    res.json({ message: 'Reconciliation undone', mode: result.mode });
  });
