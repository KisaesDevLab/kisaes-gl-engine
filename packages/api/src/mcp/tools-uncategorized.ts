// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Practice > Uncategorized and the bank review buckets of Close Review, over
// MCP. Mirrors uncategorized.routes.ts (UNCATEGORIZED_REVIEW_V1),
// practice-classification.routes.ts and match-actions.routes.ts
// (AI_BUCKET_WORKFLOW_V1): practice access, 'banking' (view for GET, full
// otherwise), and for most of the first router requireSuggestionReviewer.
//
// - The services take a tenant and trust their ids; keeping to the company
//   is this file's job.
// - Bulk work takes a list of ids (at most MAX_IDS) that the preview shows
//   line by line. "Approve all" is not offered.
// - A closed month is never opened: no lock context is presented, so the
//   services refuse those lines and the result says so per line. A month with
//   both close sign-offs refuses the whole call (close-month.ts).
// - What a preview shows is what posts: the preview works out account, split,
//   payee, tag, memo and which lines are left alone, and hands exactly that to
//   the handler of the same call (`plans`). Nothing staged on a bank line is
//   looked up again.

import DecimalLib from 'decimal.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CLASSIFICATION_BUCKETS, type MatchCandidate } from '@kis-books/shared';
import { db } from '../db/index.js';
import {
  accounts, bankConnections, bankFeedItems, companies, contacts, recurringSchedules, tags, transactionClassificationState, transactions,
} from '../db/schema/index.js';
import { auditLog } from '../middleware/audit.js';
import { assertSuggestionReviewer } from '../middleware/practice-access.js';
import * as bankFeed from '../services/bank-feed.service.js';
import { computeSplitLines, type StagedSplitsConfig } from '../services/bank-feed-splits.js';
import * as help from '../services/categorize-help-request.service.js';
import * as review from '../services/client-suggestion-review.service.js';
import * as feedReview from '../services/close-feed-review.service.js';
import { isHistorical } from '../services/imports/historical-lock.js';
import { AP_DOCUMENT_TYPES, assertAccountsInScope } from '../services/ledger.service.js';
import { assertContactsInScope } from '../services/line-contacts.service.js';
import * as matchApply from '../services/match-apply.service.js';
import { liveSuggestionsFor } from '../services/portal-categorization.service.js';
import * as potentialMatch from '../services/potential-match.service.js';
import * as classification from '../services/practice-classification.service.js';
import * as ruleExceptions from '../services/rule-exception.service.js';
import { resolveReviewMode } from '../services/suggestion-review-mode.service.js';
import * as suspense from '../services/suspense.service.js';
import { findSystemAccountId, SUSPENSE_TAG } from '../services/system-accounts.service.js';
import * as tenantFirmAssignment from '../services/tenant-firm-assignment.service.js';
import { AppError } from '../utils/errors.js';
import { assertCloseNotSigned, assertNotSignedOff } from './close-month.js';
import {
  McpToolError, date, id, jsonArray, optBool, optDate, optId, optInt, optText, practiceSendingTool, practiceTool, practiceTwoStepTool,
  type McpClientContext, type ToolContext,
} from './registry.js';
import { ruleLabels, type RuleLabels } from './rule-names.js';
import { accountsById, ownOrShared } from './tb-payroll-shared.js';
import { untrusted } from './untrusted.js';

const Decimal = DecimalLib.default ?? DecimalLib;

const MAX_IDS = 50;
const idList = (what: string) => jsonArray(z.array(z.string().uuid()).min(1).max(MAX_IDS), `${what} (1 to ${MAX_IDS} ids)`);

const UNCATEGORIZED = { resource: 'banking', flags: ['UNCATEGORIZED_REVIEW_V1'] } as const;
const BUCKETS = { resource: 'banking', flags: ['AI_BUCKET_WORKFLOW_V1'] } as const;

/** requireSuggestionReviewer of the mirrored routes. */
const reviewer = (client: McpClientContext, userId: string) =>
  assertSuggestionReviewer(client.tenantId, userId, client.role, client.isSuperAdmin);

const BANK = 'bank line';
const CLIENT = 'client answer';
const CONTACT = 'contact name';

/** A bank feed amount is positive for money out; this says it in words. */
export const flow = (amount: string) => ({
  amount: amount.replace(/^-/, ''), direction: amount.startsWith('-') ? 'money_in' : 'money_out',
});

function wrongCompany(what: string, ctx: ToolContext): McpToolError {
  return new McpToolError(
    'WRONG_COMPANY',
    `This ${what} belongs to another company in the same client file, not ${ctx.companyName}. Nothing was changed.`,
  );
}

const missing = (what: string) => new McpToolError('NOT_FOUND', `Not found in this company: ${what}. Use ids from an earlier result.`);

async function lockDateOf(ctx: ToolContext): Promise<string | null> {
  const [row] = await db.select({ lockDate: companies.lockDate }).from(companies)
    .where(and(eq(companies.tenantId, ctx.tenantId), eq(companies.id, ctx.companyId))).limit(1);
  return row?.lockDate ?? null;
}

const CLOSED_NOTE = 'Lines marked closed_month are dated in a closed period. They are not changed here; that is done in the app.';

/** What the preview of a call decided, for the handler of the same call; confirm.ts runs the preview again right before it. */
interface Plan {
  /** Ids to act on, without the ones the preview said are left alone. */
  ids: string[];
  leftAlone: Array<{ id: string; reason: string }>;
  /** By bank line. */
  postings: Map<string, bankFeed.ExactPosting>;
}
const plans = new WeakMap<ToolContext, Plan>();

function planOf(ctx: ToolContext): Plan {
  const plan = plans.get(ctx);
  if (!plan) throw new McpToolError('PREVIEW_MISSING', 'What the preview showed was not found, so nothing was changed. Start again with a new preview.');
  return plan;
}

/** Stores the plan; refuses when nothing is left to do. */
function keepPlan(ctx: ToolContext, rows: ReadonlyArray<{ id: string; skip: string | null }>, postings: Plan['postings'] = new Map()): void {
  const leftAlone = rows.flatMap((r) => (r.skip ? [{ id: r.id, reason: r.skip }] : []));
  if (leftAlone.length === rows.length) {
    throw new McpToolError('NOTHING_TO_POST', 'None of these can be changed from here. Nothing was changed.', { reasons: leftAlone });
  }
  plans.set(ctx, { ids: rows.filter((r) => !r.skip).map((r) => r.id), leftAlone, postings });
}

/** A service's per-line reason, without internals or a hint at an override. */
function reasonOf(reason: string, code?: string): string {
  if (code === 'TB_PERIOD_LOCKED' || reason === 'locked' || /period (is|was) closed|closing date/i.test(reason)) return 'closed_month';
  if (/failed query|violates|syntax error/i.test(reason)) return 'could_not_be_saved';
  return reason.slice(0, 300);
}

// ─── Loading rows, checked to be this company's ─────────────────

async function feedLines(ctx: ToolContext, ids: readonly string[]) {
  const wanted = [...new Set(ids)];
  const rows = await db.select({ item: bankFeedItems, connectionCompany: bankConnections.companyId })
    .from(bankFeedItems)
    .leftJoin(bankConnections, eq(bankConnections.id, bankFeedItems.bankConnectionId))
    .where(and(eq(bankFeedItems.tenantId, ctx.tenantId), inArray(bankFeedItems.id, wanted)));
  const byId = new Map(rows.map((r) => [r.item.id, r]));
  return wanted.map((wantedId) => {
    const row = byId.get(wantedId);
    if (!row) throw missing(`bank line ${wantedId}`);
    const owner = row.item.companyId ?? row.connectionCompany;
    if (owner && owner !== ctx.companyId) throw wrongCompany('bank line', ctx);
    return row.item;
  });
}

type FeedLine = Awaited<ReturnType<typeof feedLines>>[number];

const DUPLICATE = 'may be a duplicate: decide that in the app first';
/** Why a bank line cannot be posted from here, or null. */
const lineSkip = (l: FeedLine): string | null => (l.status !== 'pending' ? `already ${l.status}` : l.possibleDuplicate ? DUPLICATE : null);

/** Payees and tags staged on lines, by id, that this company may use; matching looks at the whole client file, so others occur. */
async function usable(ctx: ToolContext, contactIds: Array<string | null>, tagIds: Array<string | null>) {
  const c = [...new Set(contactIds.filter((v): v is string => !!v))];
  const t = [...new Set(tagIds.filter((v): v is string => !!v))];
  const [contactRows, tagRows] = await Promise.all([
    c.length ? db.select({ id: contacts.id }).from(contacts)
      .where(and(eq(contacts.tenantId, ctx.tenantId), ownOrShared(contacts.companyId, ctx), inArray(contacts.id, c))) : [],
    t.length ? db.select({ id: tags.id, name: tags.name }).from(tags)
      .where(and(eq(tags.tenantId, ctx.tenantId), ownOrShared(tags.companyId, ctx), inArray(tags.id, t))) : [],
  ]);
  return { contacts: new Set(contactRows.map((r) => r.id)), tags: new Map(tagRows.map((r) => [r.id, r.name])) };
}

const postingOn = (l: FeedLine, v: Pick<bankFeed.ExactPosting, 'accountId' | 'contactId' | 'tagId' | 'splits'>): bankFeed.ExactPosting => ({
  ...v, memo: bankFeed.resolveFeedMemo(l) ?? null, shown: { amount: l.amount, feedDate: l.feedDate },
});

const showLine = (l: Pick<FeedLine, 'id' | 'feedDate' | 'description' | 'amount'>, lockDate: string | null) => ({
  feed_item_id: l.id, date: l.feedDate, description: untrusted(l.description, BANK), ...flow(l.amount),
  ...(lockDate && l.feedDate <= lockDate ? { closed_month: true } : {}),
});

/** Review rows (classification states) with their bank lines. */
async function reviewItems(ctx: ToolContext, ids: readonly string[]) {
  const wanted = [...new Set(ids)];
  const rows = await db.select().from(transactionClassificationState)
    .where(and(eq(transactionClassificationState.tenantId, ctx.tenantId), inArray(transactionClassificationState.id, wanted)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const states = wanted.map((wantedId) => {
    const row = byId.get(wantedId);
    if (!row) throw missing(`review item ${wantedId}`);
    if (row.companyId && row.companyId !== ctx.companyId) throw wrongCompany('review item', ctx);
    return row;
  });
  const lines = new Map((await feedLines(ctx, states.map((s) => s.bankFeedItemId))).map((l) => [l.id, l]));
  return states.map((state) => ({ state, line: lines.get(state.bankFeedItemId)! }));
}

/** Transactions of this company that hold an amount in suspense; any other id is refused. */
async function suspenseEntries(ctx: ToolContext, ids: readonly string[]) {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return [];
  const accountId = await findSystemAccountId(ctx.tenantId, SUSPENSE_TAG);
  const res = await db.execute<{
    id: string; company_id: string | null; txn_date: string; txn_type: string; source: string | null; memo: string | null; contact_id: string | null; contact_name: string | null;
    updated_at: string | null; amount: string | null; lines: number;
  }>(sql`
    SELECT t.id, t.company_id, t.txn_date::text AS txn_date, t.txn_type, t.source, t.memo, t.contact_id, c.display_name AS contact_name, t.updated_at::text AS updated_at,
      SUM(jl.debit - jl.credit)::text AS amount, COUNT(jl.id)::int AS lines
    FROM transactions t
    LEFT JOIN contacts c ON c.id = t.contact_id AND c.tenant_id = t.tenant_id
    LEFT JOIN journal_lines jl ON jl.transaction_id = t.id AND jl.tenant_id = t.tenant_id AND jl.account_id = ${accountId}
    WHERE t.tenant_id = ${ctx.tenantId} AND t.status NOT IN ('void', 'deleted')
      AND t.id IN (${sql.join(wanted.map((w) => sql`${w}::uuid`), sql`, `)})
    GROUP BY t.id, c.display_name`);
  const byId = new Map(res.rows.map((r) => [r.id, r]));
  return wanted.map((wantedId) => {
    const row = byId.get(wantedId);
    if (!row) throw missing(`transaction ${wantedId}`);
    if (row.company_id && row.company_id !== ctx.companyId) throw wrongCompany('transaction', ctx);
    if (!row.lines) throw new McpToolError('NOT_IN_SUSPENSE', `Transaction ${wantedId} has no amount in suspense. Nothing was changed.`);
    return row;
  });
}

/** Transactions whose accounts and payee are never changed in bulk (bulkUpdateTransactions leaves them alone too). */
const entrySkip = (type: string, source: string | null): string | null => (type === 'aje' ? 'an adjusting entry'
  : AP_DOCUMENT_TYPES.includes(type) ? 'a bill, vendor credit or bill payment: change it in the app'
    : isHistorical({ source }) ? 'from an imported history: it keeps its posting' : null);

const showEntry = (r: Awaited<ReturnType<typeof suspenseEntries>>[number], lockDate: string | null) => ({
  transaction_id: r.id, date: r.txn_date, memo: untrusted(r.memo, BANK), payee: untrusted(r.contact_name, CONTACT), amount_in_suspense: r.amount,
  ...(lockDate && r.txn_date <= lockDate ? { closed_month: true } : {}),
});

const accountName = (a: { name: string; accountNumber: string | null }) => (a.accountNumber ? `${a.accountNumber} ${a.name}` : a.name);

async function namesOf(ctx: ToolContext, accountIds: Array<string | null | undefined>, contactIds: Array<string | null | undefined>) {
  const a = [...new Set(accountIds.filter((v): v is string => !!v))];
  const c = [...new Set(contactIds.filter((v): v is string => !!v))];
  const [accountRows, contactRows] = await Promise.all([
    a.length ? db.select({ id: accounts.id, name: accounts.name, accountNumber: accounts.accountNumber }).from(accounts)
      .where(and(eq(accounts.tenantId, ctx.tenantId), inArray(accounts.id, a))) : [],
    c.length ? db.select({ id: contacts.id, name: contacts.displayName }).from(contacts)
      .where(and(eq(contacts.tenantId, ctx.tenantId), inArray(contacts.id, c))) : [],
  ]);
  const accountNames = new Map(accountRows.map((r) => [r.id, accountName(r)]));
  const payees = new Map(contactRows.map((r) => [r.id, r.name]));
  return {
    account: (key: string | null | undefined) => (key ? accountNames.get(key) ?? null : null),
    /** Often made from bank text, so marked. */
    payee: (key: string | null | undefined) => untrusted(key ? payees.get(key) : null, CONTACT),
  };
}

/** A category the caller named: a usable account of this company. */
async function assertCategory(ctx: ToolContext, accountId: string): Promise<void> {
  await review.assertUsableCategory(ctx.tenantId, accountId);
  await assertAccountsInScope(db, ctx.tenantId, ctx.companyId, [accountId]);
}

/** A payee the caller named: an active contact of this company. */
async function assertPayee(ctx: ToolContext, contactId: string): Promise<void> {
  await review.assertUsableContact(ctx.tenantId, contactId);
  await assertContactsInScope(db, ctx.tenantId, ctx.companyId, [contactId], 'The payee was not found in this company.');
}

// ─── Uncategorized and suspense ─────────────────────────────────

// GET /practice/uncategorized/summary and /mode.
practiceTool('get_uncategorized_summary', {
  title: 'Uncategorized summary',
  description: 'How much is waiting to be categorized: bank lines not yet posted, transactions sitting in the suspense account, and whether '
    + 'you may approve client answers and clear suspense here or only suggest. Reads only.',
  input: {},
  mode: 'read', ...UNCATEGORIZED,
  handler: async (_p, ctx) => {
    const [s, mode] = await Promise.all([
      suspense.getSuspenseSummary(ctx.tenantId, ctx.readCompanyId),
      resolveReviewMode(ctx.tenantId, ctx.userId, ctx.role, ctx.isSuperAdmin),
    ]);
    return {
      bank_lines_not_posted: s.unpostedCount, transactions_in_suspense: s.transactionCount,
      has_suspense_account: s.suspenseAccountId !== null,
      // The account's balance covers the whole client file, so it is left out when that is more than this company.
      ...(ctx.readCompanyId ? {} : { suspense_balance: s.balance }),
      you_may: mode.canReview ? 'review_and_post' : 'suggest_only',
    };
  },
});

// GET /practice/uncategorized/unposted and /in-suspense?includeSuggestions=true.
practiceTool('list_uncategorized', {
  title: 'List uncategorized transactions',
  description: 'Lists what still needs a category. kind "not_posted": bank lines nobody has posted yet, with the suggested category if there is one. '
    + 'kind "in_suspense": posted transactions parked in the suspense account, with a client or teammate answer that waits for review. Reads only.',
  input: {
    kind: z.enum(['not_posted', 'in_suspense']).describe('Which list'),
    start_date: optDate('From this date'), end_date: optDate('Up to and including this date'),
    search: optText('Text in the description, memo or payee'),
    limit: optInt('How many (default 50)', 200), offset: optInt('Skip this many', 100_000),
  },
  mode: 'read', ...UNCATEGORIZED,
  handler: async (p, ctx) => {
    const page = { startDate: p.start_date, endDate: p.end_date, search: p.search || undefined, limit: p.limit ?? 50, offset: p.offset ?? 0 };
    if (p.kind === 'not_posted') {
      const { data, total } = await bankFeed.list(ctx.tenantId, {
        ...page, status: 'pending', actionableOnly: true, ruleOnly: false, companyScope: ctx.readCompanyId,
      });
      return {
        total,
        bank_lines: data.map((r) => ({
          feed_item_id: r.id, date: r.feedDate, description: untrusted(r.description, BANK), ...flow(r.amount),
          bank_account: r.bankAccountName, suggested_account_id: r.suggestedAccountId, suggested_category: r.suggestedAccountName,
          possible_duplicate: r.possibleDuplicate, possible_matches: Number(r.matchCandidateCount),
        })),
      };
    }
    const { rows, total } = await suspense.listInSuspense(ctx.tenantId, { ...page, companyId: ctx.readCompanyId });
    const live = await liveSuggestionsFor(ctx.tenantId, rows.map((r) => r.transactionId));
    return {
      total,
      transactions: rows.map((r) => {
        const answer = live.get(r.transactionId);
        return {
          transaction_id: r.transactionId, date: r.txnDate, type: r.txnType, number: r.txnNumber, check_number: r.checkNumber,
          payee: untrusted(r.contactName, CONTACT), payee_on_check: untrusted(r.payeeNameOnCheck, 'check image'),
          memo: untrusted(r.memo, BANK), bank_description: untrusted(r.bankDescription, BANK),
          /** Debit positive: money that was paid out. */
          amount_in_suspense: r.amount, is_split: r.isSplit, attachments: r.attachmentCount,
          waiting_answer: answer ? {
            suggestion_id: answer.id, category: untrusted(answer.label, CLIENT), payee: untrusted(answer.payeeLabel, CLIENT),
            note: untrusted(answer.note, CLIENT), is_personal: answer.isPersonal,
            from: answer.submittedByUserId ? 'team_member' : 'client',
          } : null,
        };
      }),
      note: 'amount_in_suspense is positive for money paid out and negative for money received.',
    };
  },
});

// POST /practice/uncategorized/post-to-suspense.
practiceTwoStepTool('post_bank_lines_to_suspense', {
  title: 'Post bank lines to suspense',
  description: 'Posts the named unposted bank lines to the suspense account, so the bank can be reconciled before anyone knows what they were. '
    + 'Each line becomes a posted transaction; its real category is set later with clear_suspense.',
  input: { feed_item_ids: idList('Bank lines from list_uncategorized') },
  ...UNCATEGORIZED, check: reviewer, simpleMode: null,
  preview: async (p, ctx) => {
    const [lines, lockDate, accountId] = await Promise.all([
      feedLines(ctx, p.feed_item_ids), lockDateOf(ctx), findSystemAccountId(ctx.tenantId, SUSPENSE_TAG),
    ]);
    const own = await usable(ctx, lines.map((l) => l.suggestedContactId), []);
    const name = await namesOf(ctx, [accountId], [...own.contacts]);
    // The account id is filled in by the service, which makes the suspense account when there is none.
    const postings = new Map(lines.filter((l) => !lineSkip(l)).map((l) => [l.id, postingOn(l, {
      accountId: '', contactId: l.suggestedContactId && own.contacts.has(l.suggestedContactId) ? l.suggestedContactId : null, tagId: null,
    })]));
    keepPlan(ctx, lines.map((l) => ({ id: l.id, skip: lineSkip(l) })), postings);
    await assertNotSignedOff(ctx, [...postings.values()].map((v) => v.shown.feedDate));
    return {
      show: {
        what: `Post ${postings.size} bank line(s) to suspense`,
        suspense_account: name.account(accountId) ?? 'a new suspense account is created',
        bank_lines: lines.map((l) => {
          const why = lineSkip(l);
          return { ...showLine(l, lockDate), ...(why ? { will_be_skipped: why } : { payee: name.payee(postings.get(l.id)!.contactId) }) };
        }),
        ...(lockDate ? { note: CLOSED_NOTE } : {}),
      },
      state: [accountId, lines.map((l) => [l.id, l.status, l.updatedAt]), [...postings]],
    };
  },
  handler: async (_p, ctx) => {
    const plan = planOf(ctx);
    const r = await suspense.postFeedItemsToSuspense(ctx.tenantId, plan.ids, ctx.userId, ctx.companyId, plan.postings);
    await auditLog(ctx.tenantId, 'update', 'bank_feed_post_to_suspense', null, null,
      { posted: r.posted, skipped: r.skipped.length + plan.leftAlone.length, failed: r.failures.length }, ctx.userId);
    return {
      posted: r.posted,
      not_posted: [
        ...plan.leftAlone.map((s) => ({ feed_item_id: s.id, reason: s.reason })),
        ...r.skipped.map((s) => ({ feed_item_id: s.id, reason: s.reason })),
        ...r.failures.map((f) => ({ feed_item_id: f.id, reason: reasonOf(f.error, f.code) })),
      ],
    };
  },
});

// POST /practice/uncategorized/clear.
practiceTwoStepTool('clear_suspense', {
  title: 'Move amounts out of suspense',
  description: 'Moves the named transactions\' amounts from the suspense account to one category. Every suspense line of a transaction goes to that '
    + 'same category. The date, the bank side and the payee stay as they are.',
  input: {
    transaction_ids: idList('Transactions from list_uncategorized, kind in_suspense'),
    account_id: id('The category account to move them to'),
  },
  ...UNCATEGORIZED, check: reviewer, simpleMode: null,
  preview: async (p, ctx) => {
    const [entries, lockDate] = await Promise.all([suspenseEntries(ctx, p.transaction_ids), lockDateOf(ctx)]);
    await assertCategory(ctx, p.account_id);
    const name = await namesOf(ctx, [p.account_id], []);
    const skipOf = (e: (typeof entries)[number]) => entrySkip(e.txn_type, e.source);
    keepPlan(ctx, entries.map((e) => ({ id: e.id, skip: skipOf(e) })));
    const moving = entries.filter((e) => !skipOf(e));
    await assertNotSignedOff(ctx, moving.map((e) => e.txn_date));
    return {
      show: {
        what: `Move ${moving.length} transaction(s) out of suspense`, to_category: name.account(p.account_id),
        transactions: entries.map((e) => ({ ...showEntry(e, lockDate), ...(skipOf(e) ? { will_be_skipped: skipOf(e) } : {}) })), ...(lockDate ? { note: CLOSED_NOTE } : {}),
      },
      state: entries.map((e) => [e.id, e.updated_at]),
    };
  },
  handler: async (p, ctx) => {
    const plan = planOf(ctx);
    const leftAlone = plan.leftAlone.map((s) => ({ transaction_id: s.id, reason: s.reason }));
    try {
      const r = await suspense.clearSuspense(ctx.tenantId, plan.ids, p.account_id, ctx.userId, ctx.readCompanyId);
      await auditLog(ctx.tenantId, 'update', 'suspense_clear', null, null,
        { updated: r.updated, skipped: r.skipped.length + leftAlone.length, accountId: r.targetAccountId }, ctx.userId);
      return { moved: r.updated, not_moved: [...leftAlone, ...r.skipped.map((s) => ({ transaction_id: s.id, reason: reasonOf(s.reason, s.code) }))] };
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'SUSPENSE_CLEAR_SKIPPED') throw err;
      const skipped = (err.details?.['skipped'] ?? []) as Array<{ id: string; reason: string; code?: string }>;
      return { moved: 0, not_moved: [...leftAlone, ...skipped.map((s) => ({ transaction_id: s.id, reason: reasonOf(s.reason, s.code) }))] };
    }
  },
});

// POST /practice/uncategorized/set-payee.
practiceTool('set_suspense_payee', {
  title: 'Set the payee of amounts in suspense',
  description: 'Sets or removes the payee on transactions that have an amount in suspense. Amounts and accounts do not change. '
    + 'The result lists the payee each one had before, so it can be put back.',
  input: {
    transaction_ids: idList('Transactions from list_uncategorized, kind in_suspense'),
    contact_id: optId('The payee (a contact). Leave out only together with remove_payee'),
    remove_payee: optBool('true to take the payee off'),
  },
  mode: 'write', ...UNCATEGORIZED, check: reviewer, simpleMode: null, idempotent: true,
  handler: async (p, ctx) => {
    if (!!p.contact_id === !!p.remove_payee) throw new McpToolError('INVALID_PARAMS', 'Give either contact_id or remove_payee: true.');
    const before = await suspenseEntries(ctx, p.transaction_ids);
    if (p.contact_id) await assertPayee(ctx, p.contact_id);
    await assertNotSignedOff(ctx, before.map((b) => b.txn_date));
    const contactId = p.contact_id ?? null;
    const r = await suspense.setSuspensePayee(ctx.tenantId, before.map((b) => b.id), contactId, ctx.userId, ctx.readCompanyId);
    await auditLog(ctx.tenantId, 'update', 'suspense_set_payee', null, null,
      { updated: r.updated, skipped: r.skipped.length, contactId }, ctx.userId);
    const skipped = new Set(r.skipped.map((s) => s.id));
    return {
      changed: before.filter((b) => !skipped.has(b.id)).map((b) => ({ transaction_id: b.id, payee_before: untrusted(b.contact_name, CONTACT), contact_id_before: b.contact_id })),
      not_changed: r.skipped.map((s) => ({ transaction_id: s.id, reason: reasonOf(s.reason, s.code) })),
    };
  },
});

// ─── Client answers ─────────────────────────────────────────────

const showSuggestion = (r: review.SuggestionRow) => ({
  suggestion_id: r.id, date: r.snapshotDate, description: untrusted(r.snapshotDescription, BANK), ...flow(r.snapshotAmount),
  target: r.targetKind === 'transaction' ? 'in_suspense' : 'not_posted', target_id: r.targetId,
  suggested_account_id: r.suggestedAccountId, suggested_category: untrusted(r.suggestedLabel, CLIENT), is_personal: r.isPersonal,
  suggested_payee: untrusted(r.suggestedContactName, CONTACT) ?? untrusted(r.suggestedContactLabel, CLIENT), suggested_contact_id: r.suggestedContactId,
  note: untrusted(r.clientNote, CLIENT), from: untrusted(r.contactName, CONTACT), from_kind: r.submittedBy === 'team_member' ? 'team_member' : 'client',
  /** What moved since they answered. */
  changed_since_answer: r.driftedFields, already_handled: r.isStale,
});

// GET /practice/uncategorized/suggestions (without its clean-up of answers handled elsewhere, which writes).
practiceTool('list_client_suggestions', {
  title: 'List categories clients suggested',
  description: 'Lists the answers clients and teammates gave to "What was this?": the transaction, the category and payee they picked and their note. '
    + 'Nothing they suggest is posted until someone approves it. Reads only.',
  input: {
    status: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.enum(['pending', 'approved', 'rejected', 'stale']).optional())
      .describe('Default pending. "stale" means handled another way or dismissed'),
    limit: optInt('How many (default 50)', 200), offset: optInt('Skip this many', 100_000),
  },
  mode: 'read', ...UNCATEGORIZED, check: reviewer,
  handler: async (p, ctx) => {
    const status = p.status ?? 'pending';
    const { rows, total } = await review.listSuggestions(ctx.tenantId, {
      companyId: ctx.companyId, status, limit: p.limit ?? 50, offset: p.offset ?? 0, readOnly: true,
    });
    return { total, status, suggestions: rows.map((r) => ({ ...showSuggestion(r), submitted_at: r.submittedAt })) };
  },
});

/** Pending suggestions of this company; any other id is refused. */
async function pendingSuggestions(ctx: ToolContext, ids: readonly string[]) {
  const wanted = [...new Set(ids)];
  const { rows } = await review.listSuggestions(ctx.tenantId, { companyId: ctx.companyId, ids: wanted, limit: wanted.length, readOnly: true });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return wanted.map((wantedId) => {
    const row = byId.get(wantedId);
    if (!row) throw missing(`suggestion ${wantedId}`);
    if (row.status !== 'pending') {
      throw new McpToolError('NOT_PENDING', `Suggestion ${wantedId} is already ${row.status === 'stale' ? 'closed' : row.status}. Nothing was changed.`);
    }
    return row;
  });
}

/** updated_at of the entries a set of suggestions is about. */
async function targetStamps(ctx: ToolContext, rows: review.SuggestionRow[]) {
  const of = (kind: string) => rows.filter((r) => r.targetKind === kind).map((r) => r.targetId);
  const [items, txns] = [of('bank_feed_item'), of('transaction')];
  return [
    ...(items.length ? await db.select({ id: bankFeedItems.id, at: bankFeedItems.updatedAt }).from(bankFeedItems)
      .where(and(eq(bankFeedItems.tenantId, ctx.tenantId), inArray(bankFeedItems.id, items))).orderBy(bankFeedItems.id) : []),
    ...(txns.length ? await db.select({ id: transactions.id, at: transactions.updatedAt }).from(transactions)
      .where(and(eq(transactions.tenantId, ctx.tenantId), inArray(transactions.id, txns))).orderBy(transactions.id) : []),
  ];
}

/** The lines of a split a rule staged, or why they cannot post. */
function splitLinesOf(line: FeedLine) {
  const config = line.splitsConfig as StagedSplitsConfig | null;
  if (!config || !Array.isArray(config.splits) || config.splits.length === 0) return { staged: false, lines: [], problem: null };
  try {
    return { staged: true, lines: computeSplitLines(line.amount, config), problem: null };
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return { staged: true, lines: [], problem: err.message };
  }
}

// POST /practice/uncategorized/suggestions/approve.
practiceTwoStepTool('approve_client_suggestions', {
  title: 'Approve suggested categories',
  description: 'Approves the named suggestions and posts them: an unposted bank line is posted to the category, an amount in suspense is moved there. '
    + 'account_id and contact_id replace what was suggested, for all of them. The whole amount goes to that one category, also when a bank rule had staged a split. A suggestion whose transaction changed since the answer is left alone '
    + 'unless include_changed is true. The client is not messaged.',
  input: {
    suggestion_ids: idList('Pending suggestions from list_client_suggestions'),
    account_id: optId('Use this category instead of the suggested one'),
    contact_id: optId('Use this payee instead of the suggested one'),
    include_changed: optBool('true to approve also those whose amount or date changed since the answer'),
  },
  ...UNCATEGORIZED, check: reviewer, simpleMode: null,
  preview: async (p, ctx) => {
    const [rows, lockDate] = await Promise.all([pendingSuggestions(ctx, p.suggestion_ids), lockDateOf(ctx)]);
    if (p.account_id) await assertCategory(ctx, p.account_id);
    if (p.contact_id) await assertPayee(ctx, p.contact_id);
    await assertAccountsInScope(db, ctx.tenantId, ctx.companyId, rows.flatMap((r) => p.account_id ?? r.suggestedAccountId ?? []));
    await assertContactsInScope(db, ctx.tenantId, ctx.companyId, rows.flatMap((r) => p.contact_id ?? r.suggestedContactId ?? []),
      'A suggested payee was not found in this company.');
    // What they are about as it is now: that is what posts, not what the client saw when answering.
    const targets = (kind: string) => rows.filter((r) => !r.isStale && r.targetKind === kind).map((r) => r.targetId);
    const [lineRows, entryRows] = await Promise.all([feedLines(ctx, targets('bank_feed_item')), suspenseEntries(ctx, targets('transaction'))]);
    const lines = new Map(lineRows.map((l) => [l.id, l]));
    const entries = new Map(entryRows.map((e) => [e.id, e]));
    const own = await usable(ctx, lineRows.map((l) => l.suggestedContactId), lineRows.map((l) => l.suggestedTagId));
    const name = await namesOf(ctx, [p.account_id, ...rows.map((r) => r.suggestedAccountId)],
      [p.contact_id, ...rows.map((r) => r.suggestedContactId), ...own.contacts]);
    const planned = rows.map((r) => {
      const line = lines.get(r.targetId);
      const entry = entries.get(r.targetId);
      const accountId = p.account_id ?? r.suggestedAccountId;
      const skip = r.isStale ? 'already handled another way'
        : !accountId ? 'no category was suggested: give account_id'
          : r.driftedFields.length > 0 && !p.include_changed ? 'changed since the answer: set include_changed'
            : line ? lineSkip(line) : entry ? entrySkip(entry.txn_type, entry.source) : 'already handled another way';
      const staged = line?.suggestedContactId && own.contacts.has(line.suggestedContactId) ? line.suggestedContactId : null;
      const contactId = p.contact_id ?? r.suggestedContactId ?? staged;
      const tagId = line?.suggestedTagId && own.tags.has(line.suggestedTagId) ? line.suggestedTagId : null;
      return { r, id: r.id, line, entry, skip, accountId, contactId, tagId, date: line?.feedDate ?? entry?.txn_date ?? r.snapshotDate };
    });
    const doing = planned.filter((x) => !x.skip);
    const postings = new Map(doing.flatMap((x) => (x.line
      ? [[x.line.id, postingOn(x.line, { accountId: x.accountId!, contactId: x.contactId, tagId: x.tagId })] as const] : [])));
    keepPlan(ctx, planned, postings);
    await assertNotSignedOff(ctx, doing.map((x) => x.date));
    return {
      show: {
        what: `Approve ${doing.length} suggestion(s) and post them`,
        suggestions: planned.map((x) => ({
          ...showSuggestion(x.r), date: x.date, ...flow(x.line?.amount ?? x.entry?.amount ?? x.r.snapshotAmount),
          ...(x.r.driftedFields.length > 0 ? { when_answered: { date: x.r.snapshotDate, ...flow(x.r.snapshotAmount) } } : {}),
          ...(x.skip ? { will_be_skipped: x.skip } : {
            posts_to_category: name.account(x.accountId),
            payee_used: name.payee(x.contactId) ?? untrusted(x.entry?.contact_name, CONTACT), tag: x.tagId ? own.tags.get(x.tagId) ?? null : null,
            ...(x.line && splitLinesOf(x.line).staged ? { rule_split_not_used: true } : {}),
          }),
          ...(lockDate && x.date <= lockDate ? { closed_month: true } : {}),
        })),
        ...(lockDate ? { note: CLOSED_NOTE } : {}),
      },
      state: [await targetStamps(ctx, rows), [...postings], doing.map((x) => [x.id, x.accountId, x.contactId])],
    };
  },
  handler: async (p, ctx) => {
    const plan = planOf(ctx);
    const r = await review.approveSuggestions(ctx.tenantId, plan.ids, {
      overrideAccountId: p.account_id, overrideContactId: p.contact_id, confirmDrift: p.include_changed === true, postings: plan.postings,
    }, ctx.userId);
    return {
      approved: r.approved,
      not_approved: [
        ...plan.leftAlone.map((s) => ({ suggestion_id: s.id, reason: s.reason })),
        ...r.failed.map((f) => ({ suggestion_id: f.id, reason: reasonOf(f.reason, f.code) })),
      ],
    };
  },
});

// POST /practice/uncategorized/suggestions/reject and /dismiss.
practiceTwoStepTool('decline_client_suggestions', {
  title: 'Decline suggested categories',
  description: 'Closes the named suggestions without posting anything. action "reject" tells the client why: the reason shows on their portal page, no '
    + 'message is sent. action "dismiss" closes them quietly, for something you already recorded yourself. Neither can be undone here.',
  input: {
    suggestion_ids: idList('Pending suggestions from list_client_suggestions'),
    action: z.enum(['reject', 'dismiss']).describe('reject shows the client a reason; dismiss does not'),
    reason: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.string().trim().min(1).max(1000).optional())
      .describe('The reason the client sees; required for reject'),
  },
  ...UNCATEGORIZED, check: reviewer, simpleMode: null, destructive: true,
  preview: async (p, ctx) => {
    if ((p.action === 'reject') !== (p.reason !== undefined)) {
      throw new McpToolError('INVALID_PARAMS', 'Give a reason with reject, and none with dismiss.');
    }
    const rows = await pendingSuggestions(ctx, p.suggestion_ids);
    return {
      show: {
        what: `${p.action === 'reject' ? 'Reject' : 'Dismiss'} ${rows.length} suggestion(s)`,
        ...(p.reason ? { client_will_see: p.reason } : {}), suggestions: rows.map(showSuggestion),
      },
    };
  },
  handler: async (p, ctx) => {
    const ids = [...new Set(p.suggestion_ids)];
    const closed = p.action === 'reject'
      ? (await review.rejectSuggestions(ctx.tenantId, ids, p.reason!, ctx.userId)).rejected
      : (await review.dismissSuggestions(ctx.tenantId, ids, ctx.userId)).dismissed;
    return { action: p.action, closed, not_closed: ids.filter((v) => !closed.includes(v)) };
  },
});

// ─── Asking the client ──────────────────────────────────────────

// GET /practice/uncategorized/help-request/recipients.
practiceTool('list_client_help_contacts', {
  title: 'Who can be asked to categorize',
  description: 'Lists the client\'s portal contacts who may answer "What was this?" for this company, when each was last asked and last answered, '
    + 'how many transactions wait for them, and whether email or text can be used. Reads only.',
  input: {},
  mode: 'read', ...UNCATEGORIZED,
  handler: async (_p, ctx) => {
    const v = await help.listHelpRecipients(ctx.tenantId, ctx.companyId);
    return {
      portal_page_is_on: v.portalEnabled, transactions_waiting: v.queueCount,
      text_messages_available: v.smsAvailable, text_messages_unavailable_because: v.smsUnavailableReason,
      total: v.contacts.length,
      contacts: v.contacts.slice(0, 200).map((c) => ({
        contact_id: c.contactId, name: c.name, email: c.email, has_phone: !!c.phone,
        opted_out_of_email: c.emailSuppressed, opted_out_of_texts: c.smsSuppressed,
        last_seen_at: c.lastSeenAt, last_asked_at: c.lastAskedAt, last_answered_at: c.lastAnsweredAt,
      })),
    };
  },
});

const channelsOf = (channel: 'email' | 'sms' | 'both'): help.HelpChannel[] => (channel === 'both' ? ['email', 'sms'] : [channel]);

/** The contact, if this company's page is on and it has something to answer. */
async function helpContact(ctx: ToolContext, contactId: string) {
  const v = await help.listHelpRecipients(ctx.tenantId, ctx.companyId);
  const contact = v.contacts.find((c) => c.contactId === contactId);
  if (!contact) {
    throw new McpToolError('CONTACT_NOT_ELIGIBLE', 'This contact may not categorize for this company. Use an id from list_client_help_contacts.');
  }
  if (!v.portalEnabled) {
    throw new McpToolError('PORTAL_CATEGORIZE_OFF', 'The client portal page for this is switched off, so the client would find nothing. Nothing was sent.');
  }
  if (v.queueCount === 0) throw new McpToolError('PORTAL_QUEUE_EMPTY', 'No transactions wait for the client\'s answer. Nothing was sent.');
  return { view: v, contact };
}

// POST /practice/uncategorized/help-request, one contact, never with an empty page.
practiceSendingTool('ask_client_to_categorize', {
  title: 'Ask a client what transactions were',
  description: 'Emails or texts one portal contact the firm\'s own message asking them to sign in and say what the waiting transactions were. '
    + 'reminder uses the reminder wording. The result says per channel whether the message went out.',
  input: {
    contact_id: id('The contact, from list_client_help_contacts'),
    channel: z.enum(['email', 'sms', 'both']).describe('How to reach them'),
    note: optText('A personal line added to the message, plain text, up to 1000 characters'),
    reminder: optBool('true to use the reminder wording'),
  },
  ...UNCATEGORIZED, simpleMode: null,
  recipient: async (p, ctx) => (await helpContact(ctx, p.contact_id)).contact.contactId,
  preview: async (p, ctx) => {
    if ((p.note ?? '').length > 1000) throw new McpToolError('INVALID_PARAMS', 'note: at most 1000 characters');
    const { view, contact } = await helpContact(ctx, p.contact_id);
    const channels = channelsOf(p.channel);
    const message = await help.previewHelpRequest(ctx.tenantId, ctx.companyId, p.contact_id, { channels, note: p.note, reminder: p.reminder });
    const blocked = {
      email: contact.emailSuppressed ? 'opted out of email' : message.emailConfigured ? null : 'email is not set up on this server',
      sms: contact.smsSuppressed ? 'opted out of text messages' : !contact.phone ? 'no phone number' : view.smsAvailable ? null : view.smsUnavailableReason,
    };
    if (channels.every((c) => blocked[c])) {
      throw new McpToolError('CANNOT_REACH_CONTACT', `${contact.name} cannot be reached this way: ${channels.map((c) => blocked[c]).join('; ')}. Nothing was sent.`);
    }
    return {
      show: {
        what: 'Ask one contact to categorize', to: contact.name, transactions_waiting: view.queueCount, last_asked_at: contact.lastAskedAt,
        ...(message.email ? { email: { to: contact.email, ...(blocked.email ? { will_not_go_out: blocked.email } : {}), ...message.email } } : {}),
        ...(message.sms ? { text_message: { ...(blocked.sms ? { will_not_go_out: blocked.sms } : {}), ...message.sms } } : {}),
      },
    };
  },
  handler: async (p, ctx) => {
    const r = await help.sendHelpRequest(ctx.tenantId, ctx.companyId, ctx.userId, {
      contactIds: [p.contact_id], channels: channelsOf(p.channel), note: p.note, reminder: p.reminder,
    });
    const to = r.results[0];
    return {
      to: to?.name ?? null,
      channels: (to?.outcomes ?? []).map((o) => ({ channel: o.channel, sent: o.outcome === 'sent', ...(o.outcome === 'sent' ? {} : { reason: o.outcome }) })),
    };
  },
});

// ─── Bank review buckets ────────────────────────────────────────

const PERIOD = {
  period_start: date('First day of the period'), period_end: date('First day after the period (the end is not included)'),
};

// GET /practice/classification/summary and /feed-review/summary.
practiceTool('get_bank_review_summary', {
  title: 'Bank review summary',
  description: 'The bank review of a month: how many open bank lines sit in each bucket (possible match, rule, confident, less confident, needs review), '
    + 'how many are done and how each done line got its category, how many a reviewer has looked at, and other months with open lines. Reads only.',
  input: PERIOD,
  mode: 'read', ...BUCKETS,
  handler: async (p, ctx) => {
    const companyId = ctx.readCompanyId ?? null;
    const [open, done] = await Promise.all([
      classification.summarizeForPeriod(ctx.tenantId, companyId, p.period_start, p.period_end),
      feedReview.summarize(ctx.tenantId, { companyId, periodStart: p.period_start, periodEnd: p.period_end }),
    ]);
    return {
      open_by_bucket: open.buckets, open_in_buckets: open.totalUncategorized, open_review_findings: open.findingsCount,
      bank_lines_in_period: done.periodTotal, still_open: done.periodOpen, done: done.doneTotal, reviewed: done.reviewed,
      done_by_method: done.byMethod, other_months_with_open_lines: done.otherMonthsOpen, has_bank_feed: done.hasBankFeed,
    };
  },
});

/** The match candidates of this company or of the whole client file; a sibling company's are left out. */
async function ownCandidates(ctx: ToolContext, candidates: MatchCandidate[]): Promise<MatchCandidate[]> {
  const of = (...kinds: string[]) => [...new Set(candidates.filter((c) => kinds.includes(c.kind)).map((c) => c.targetId))];
  const [txns, lines, schedules] = [of('invoice', 'bill', 'journal_entry'), of('transfer'), of('recurring')];
  const rows = [
    ...(txns.length ? await db.select({ id: transactions.id, companyId: transactions.companyId }).from(transactions)
      .where(and(eq(transactions.tenantId, ctx.tenantId), inArray(transactions.id, txns))) : []),
    ...(lines.length ? await db.select({
      id: bankFeedItems.id, companyId: sql<string | null>`COALESCE(${bankFeedItems.companyId}, ${bankConnections.companyId})`,
    }).from(bankFeedItems).leftJoin(bankConnections, eq(bankConnections.id, bankFeedItems.bankConnectionId))
      .where(and(eq(bankFeedItems.tenantId, ctx.tenantId), inArray(bankFeedItems.id, lines))) : []),
    ...(schedules.length ? await db.select({ id: recurringSchedules.id, companyId: recurringSchedules.companyId }).from(recurringSchedules)
      .where(and(eq(recurringSchedules.tenantId, ctx.tenantId), inArray(recurringSchedules.id, schedules))) : []),
  ];
  const own = new Set(rows.filter((r) => !r.companyId || r.companyId === ctx.companyId).map((r) => r.id));
  return candidates.filter((c) => own.has(c.targetId));
}

const showCandidate = (c: MatchCandidate) => ({
  target_id: c.targetId, kind: c.kind, date: c.date, amount: c.amount.replace(/^-/, ''), contact: untrusted(c.contactName, CONTACT), score: c.score,
});

const REVIEW_GROUPS = [...CLASSIFICATION_BUCKETS, 'no_suggestion', 'done'] as const;

// GET /practice/classification/bucket/{bucket}, /manual-queue and /feed-review.
practiceTool('list_bank_review_items', {
  title: 'List bank review items',
  description: 'Lists one group of a month\'s bank lines. Open groups: potential_match (with what they may match), rule, auto_high, auto_medium, '
    + 'needs_review, and no_suggestion (nothing was found for them). done lists categorized, matched and excluded lines with their category and how '
    + 'they got it. Reads only.',
  input: {
    group: z.enum(REVIEW_GROUPS).describe('Which group'), ...PERIOD,
    not_reviewed_only: optBool('Only for done: true to leave out lines a reviewer already looked at'),
    limit: optInt('How many (default 50)', 200),
    offset: optInt('Skip this many; for no_suggestion and done', 100_000),
    cursor: optText('next_cursor of the previous page; for the other groups'),
  },
  mode: 'read', ...BUCKETS,
  handler: async (p, ctx) => {
    const scope = { companyId: ctx.readCompanyId ?? null, periodStart: p.period_start, periodEnd: p.period_end };
    const limit = p.limit ?? 50;
    if (p.group === 'done') {
      const { rows, total } = await feedReview.list(ctx.tenantId, {
        ...scope, status: p.not_reviewed_only ? 'todo' : 'all', limit, offset: p.offset ?? 0,
      });
      return {
        total,
        items: rows.map((r) => ({
          feed_item_id: r.feedItemId, date: r.feedDate, description: untrusted(r.description, BANK), ...flow(r.amount), status: r.status,
          bank_account: r.bankAccountName, coded_by: r.method, transaction_id: r.transactionId, transaction_is_void: r.txnVoid,
          payee: untrusted(r.payeeName, CONTACT), category: r.categoryAccountName, category_account_id: r.categoryAccountId, is_split: r.categoryCount > 1,
          suggestion_that_was_replaced: r.suggestedAccountName, reviewed_at: r.reviewedAt,
        })),
      };
    }
    if (p.group === 'no_suggestion') {
      const { rows, total } = await classification.listManualQueue(ctx.tenantId, { ...scope, limit, offset: p.offset ?? 0 });
      return {
        total,
        items: rows.map((r) => ({
          feed_item_id: r.bankFeedItemId, review_item_id: r.stateId, date: r.feedDate, description: untrusted(r.description, BANK), ...flow(r.amount),
        })),
      };
    }
    if (p.cursor && Number.isNaN(Date.parse(p.cursor))) throw new McpToolError('INVALID_PARAMS', 'cursor: use next_cursor of the previous page');
    const [{ rows, nextCursor }, summary, rules] = await Promise.all([
      classification.listByBucket(ctx.tenantId, p.group, { ...scope, limit, cursor: p.cursor || undefined }),
      classification.summarizeForPeriod(ctx.tenantId, scope.companyId, p.period_start, p.period_end), ruleLabels(ctx),
    ]);
    const own = new Set((await ownCandidates(ctx, rows.flatMap((r) => r.matchCandidates ?? []))).map((c) => c.targetId));
    return {
      total: summary.buckets[p.group], next_cursor: nextCursor,
      items: rows.map((r) => ({
        review_item_id: r.stateId, feed_item_id: r.bankFeedItemId, date: r.feedDate, description: untrusted(r.description, BANK), ...flow(r.amount),
        suggested_account_id: r.suggestedAccountId, suggested_category: r.suggestedAccountName, suggested_payee: untrusted(r.suggestedVendorName, CONTACT),
        rule: rules.name(r.matchedRuleId, r.matchedRuleName), confidence: r.confidenceScore,
        possible_matches: (r.matchCandidates ?? []).filter((c) => own.has(c.targetId)).map(showCandidate),
        receipt: r.receiptOcr ? {
          vendor: untrusted(r.receiptOcr.vendor, 'receipt text'), date: r.receiptOcr.date, total: r.receiptOcr.total,
        } : null,
      })),
    };
  },
});

// POST /practice/classification/approve, with a shorter list than the route allows.
practiceTwoStepTool('approve_bank_review_items', {
  title: 'Approve suggested bank categories',
  description: 'Posts the named bank review items to their suggested category and payee, and marks them as reviewed for the close. '
    + 'Items without a suggested category are left alone. There is no "approve everything": name each item.',
  input: { review_item_ids: idList('Items from list_bank_review_items') },
  ...BUCKETS, simpleMode: { op: 'create', kind: 'bank_match' },
  preview: async (p, ctx) => {
    const [items, lockDate] = await Promise.all([reviewItems(ctx, p.review_item_ids), lockDateOf(ctx)]);
    const split = new Map(items.map((i) => [i.line.id, splitLinesOf(i.line)]));
    const accountIds = items.flatMap((i) => [i.state.suggestedAccountId ?? [], split.get(i.line.id)!.lines.map((s) => s.accountId)].flat());
    await assertAccountsInScope(db, ctx.tenantId, ctx.companyId, accountIds);
    // Without a payee on the review item the one staged on the bank line posts, and always the staged tag.
    const payeeOf = (i: (typeof items)[number]) => i.state.suggestedVendorId ?? i.line.suggestedContactId;
    const own = await usable(ctx, items.map(payeeOf),
      items.flatMap((i) => [i.line.suggestedTagId, ...split.get(i.line.id)!.lines.map((s) => s.tagId)]));
    const name = await namesOf(ctx, accountIds, [...own.contacts]);
    const planned = items.map(({ state, line }) => {
      const { lines: splits, problem } = split.get(line.id)!;
      const contactId = payeeOf({ state, line });
      const tagIds = [line.suggestedTagId, ...splits.map((s) => s.tagId)].filter((t): t is string => !!t);
      const skip = lineSkip(line) ?? (!state.suggestedAccountId ? 'no suggested category'
        : problem ? `its staged split cannot post: ${problem}`
          : contactId && !own.contacts.has(contactId) ? 'its suggested payee belongs to another company: choose the payee in the app'
            : tagIds.some((t) => !own.tags.has(t)) ? 'its suggested tag belongs to another company: choose the tag in the app' : null);
      return { id: state.id, line, skip, accountId: state.suggestedAccountId, contactId, tagId: line.suggestedTagId, splits };
    });
    const doing = planned.filter((x) => !x.skip);
    const postings = new Map(doing.map((x) => [x.line.id, postingOn(x.line, {
      accountId: x.accountId!, contactId: x.contactId, tagId: x.tagId,
      splits: x.splits.map((s) => ({ accountId: s.accountId, amount: s.amount.toFixed(2), tagId: s.tagId ?? x.tagId, memo: s.memo })),
    })]));
    keepPlan(ctx, planned, postings);
    await assertNotSignedOff(ctx, doing.map((x) => x.line.feedDate));
    const tagName = (tagId: string | null) => (tagId ? own.tags.get(tagId) ?? null : null);
    return {
      show: {
        what: `Post ${doing.length} bank line(s) to their suggested category`,
        items: planned.map((x) => ({
          review_item_id: x.id, ...showLine(x.line, lockDate),
          ...(x.skip ? { will_be_skipped: x.skip } : {
            ...(x.splits.length
              ? { split_into: x.splits.map((s) => ({ category: name.account(s.accountId), amount: s.amount.toFixed(2), tag: tagName(s.tagId ?? x.tagId) })) }
              : { category: name.account(x.accountId), tag: tagName(x.tagId) }),
            payee: name.payee(x.contactId),
          }),
        })),
        ...(lockDate ? { note: CLOSED_NOTE } : {}),
      },
      state: [items.map((i) => [i.state.id, i.state.updatedAt, i.line.status, i.line.updatedAt]), [...postings]],
    };
  },
  handler: async (_p, ctx) => {
    const plan = planOf(ctx);
    const r = await classification.approveSelected(ctx.tenantId, plan.ids, ctx.userId, plan.postings);
    await auditLog(ctx.tenantId, 'update', 'classification_state_approve', null, null, { approved: r.approved, failed: r.failed }, ctx.userId);
    return {
      posted: r.approved,
      not_posted: [
        ...plan.leftAlone.map((s) => ({ review_item_id: s.id, reason: s.reason })),
        ...r.failed.map((f) => ({ review_item_id: f.stateId, reason: reasonOf(f.reason) })),
      ],
    };
  },
});

/** Lines of a recategorize call that keep their split; only their payee changes. */
const payeeOnly = new WeakMap<ToolContext, string[]>();

// POST /practice/classification/feed-review/recategorize.
practiceTwoStepTool('recategorize_bank_lines', {
  title: 'Change the category of posted bank lines',
  description: 'Changes the category, the payee or both on bank lines that are already posted. Amounts, dates and the bank side stay as they are. '
    + 'Split transactions keep their categories. It does not mark the lines as reviewed.',
  input: {
    feed_item_ids: idList('Lines from list_bank_review_items, group done'),
    account_id: optId('The new category account'), contact_id: optId('The new payee'),
  },
  ...BUCKETS, simpleMode: { op: 'edit', kind: 'bank_match' },
  preview: async (p, ctx) => {
    if (!p.account_id && !p.contact_id) throw new McpToolError('INVALID_PARAMS', 'Give account_id, contact_id or both.');
    const [lines, lockDate] = await Promise.all([feedLines(ctx, p.feed_item_ids), lockDateOf(ctx)]);
    if (p.account_id) await assertCategory(ctx, p.account_id);
    if (p.contact_id) await assertPayee(ctx, p.contact_id);
    const posted = lines.flatMap((l) => l.matchedTransactionId ?? []);
    if (posted.length === 0) throw new McpToolError('NOT_POSTED', 'None of these bank lines is posted yet. Nothing was changed.');
    const [{ rows }, stamps, name] = await Promise.all([
      feedReview.list(ctx.tenantId, {
        companyId: null, periodStart: '1900-01-01', periodEnd: '9999-01-01', status: 'all', feedItemIds: lines.map((l) => l.id), limit: MAX_IDS,
      }),
      db.select({ id: transactions.id, companyId: transactions.companyId, at: transactions.updatedAt, date: transactions.txnDate, type: transactions.txnType, source: transactions.source }).from(transactions)
        .where(and(eq(transactions.tenantId, ctx.tenantId), inArray(transactions.id, posted))).orderBy(transactions.id),
      namesOf(ctx, [p.account_id], [p.contact_id]),
    ]);
    if (stamps.some((s) => s.companyId && s.companyId !== ctx.companyId)) throw wrongCompany('transaction', ctx);
    const now = new Map(rows.map((r) => [r.feedItemId, r]));
    const entryOf = new Map(stamps.map((s) => [s.id, s]));
    const planned = lines.map((l) => {
      const r = now.get(l.id);
      const entry = l.matchedTransactionId ? entryOf.get(l.matchedTransactionId) : undefined;
      // A split, or an entry without a category line, keeps its accounts; a payee given too still changes.
      const keepsCategory = !!p.account_id && r?.categoryCount !== 1;
      const skip = !entry ? 'not posted' : l.status === 'excluded' ? 'excluded' : r?.txnVoid ? 'void'
        : entrySkip(entry.type, entry.source) ?? (keepsCategory && !p.contact_id ? 'split over several categories, or without one: change it in the app' : null);
      return { id: l.id, l, r, entry, skip, keepsCategory };
    });
    keepPlan(ctx, planned);
    const doing = planned.filter((x) => !x.skip);
    payeeOnly.set(ctx, doing.filter((x) => x.keepsCategory).map((x) => x.id));
    await assertNotSignedOff(ctx, doing.map((x) => x.entry!.date));
    return {
      show: {
        what: `Change ${doing.length} posted bank line(s)`,
        ...(p.account_id ? { new_category: name.account(p.account_id) } : {}), ...(p.contact_id ? { new_payee: name.payee(p.contact_id) } : {}),
        bank_lines: planned.map(({ l, r, entry, skip, keepsCategory }) => ({
          ...showLine(l, null), category_now: r && r.categoryCount > 1 ? 'split' : r?.categoryAccountName ?? null, payee_now: untrusted(r?.payeeName, CONTACT),
          ...(skip ? { will_be_skipped: skip } : keepsCategory ? { only_the_payee_changes: true } : {}),
          ...(lockDate && entry && entry.date <= lockDate ? { closed_month: true } : {}),
        })),
        ...(lockDate ? { note: CLOSED_NOTE } : {}),
      },
      state: [stamps.map((s) => [s.id, s.at]), lines.map((l) => [l.id, l.status])],
    };
  },
  handler: async (p, ctx) => {
    const plan = planOf(ctx);
    const { ids } = plan;
    const keep = new Set(payeeOnly.get(ctx) ?? []);
    const change = async (feedItemIds: string[], accountId: string | undefined) => (feedItemIds.length === 0 ? { updated: 0, skipped: [] }
      : feedReview.recategorize(ctx.tenantId, ctx.userId, {
        feedItemIds, ...(accountId ? { accountId } : {}), ...(p.contact_id ? { contactId: p.contact_id } : {}),
      }, ctx.readCompanyId ?? null));
    const both = await change(ids.filter((v) => !keep.has(v)), p.account_id);
    const payees = await change(ids.filter((v) => keep.has(v)), undefined);
    const r = {
      updated: both.updated + payees.updated,
      skipped: [...plan.leftAlone.map((s) => ({ feedItemId: s.id, reason: s.reason })), ...both.skipped, ...payees.skipped],
    };
    await auditLog(ctx.tenantId, 'update', 'close_feed_review_recategorize', null, null,
      { feedItemIds: ids, accountId: p.account_id ?? null, contactId: p.contact_id ?? null, ...r }, ctx.userId);
    return { changed: r.updated, not_changed: r.skipped.map((s) => ({ feed_item_id: s.feedItemId, reason: reasonOf(s.reason) })) };
  },
});

/** A candidate of a review item by its target, with its index in the stored list. */
async function candidateOf(ctx: ToolContext, state: { matchCandidates: unknown }, targetId: string) {
  const all = (state.matchCandidates as MatchCandidate[] | null) ?? [];
  const index = all.findIndex((c) => c.targetId === targetId);
  if (index < 0 || (await ownCandidates(ctx, [all[index]!])).length === 0) {
    throw new McpToolError('MATCH_NOT_FOUND', 'That is not a possible match of this item. Take target_id from its possible_matches.');
  }
  return { candidate: all[index]!, index };
}

// POST /practice/classification/{stateId}/reclassify, /not-a-match and /rematch.
practiceTool('update_bank_review_item', {
  title: 'Sort a bank review item',
  description: 'Changes where one open bank line sits in the review, posting nothing. move_to_bucket puts it in another group; not_a_match removes one '
    + 'possible match (search_matches can find it again); search_matches looks again for invoices, bills, entries and transfers that fit.',
  input: {
    review_item_id: id('The item, from list_bank_review_items'),
    action: z.enum(['move_to_bucket', 'not_a_match', 'search_matches']).describe('What to do'),
    bucket: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.enum(CLASSIFICATION_BUCKETS).optional()).describe('For move_to_bucket'),
    target_id: optId('For not_a_match: target_id of the possible match'),
  },
  mode: 'write', ...BUCKETS, simpleMode: null,
  handler: async (p, ctx) => {
    const [found] = await reviewItems(ctx, [p.review_item_id]);
    const { state, line } = found!;
    if (line.status !== 'pending' && line.status !== 'assigned') {
      throw new McpToolError('NOT_OPEN', `This bank line is already ${line.status}. Nothing was changed.`);
    }
    await assertCloseNotSigned(ctx, line.feedDate);
    if (p.action === 'move_to_bucket') {
      if (!p.bucket) throw new McpToolError('INVALID_PARAMS', 'bucket: required for move_to_bucket');
      const after = await classification.reclassify(ctx.tenantId, state.id, p.bucket);
      await auditLog(ctx.tenantId, 'update', 'classification_state', state.id, { bucket: state.bucket }, { bucket: after.bucket }, ctx.userId);
      return { review_item_id: state.id, bucket_before: state.bucket, bucket: after.bucket };
    }
    if (p.action === 'not_a_match') {
      if (!p.target_id) throw new McpToolError('INVALID_PARAMS', 'target_id: required for not_a_match');
      const { index } = await candidateOf(ctx, state, p.target_id);
      const r = await matchApply.dropCandidate(ctx.tenantId, state.id, index);
      await auditLog(ctx.tenantId, 'update', 'classification_state_drop_candidate', state.id, { candidateIndex: index }, r, ctx.userId);
    } else {
      const candidates = await potentialMatch.findMatches(ctx.tenantId, state.bankFeedItemId);
      await classification.upsertStateForFeedItem(ctx.tenantId, state.bankFeedItemId, { matchCandidates: candidates });
    }
    const after = await classification.getById(ctx.tenantId, state.id);
    return {
      review_item_id: state.id, bucket_before: state.bucket, bucket: after?.bucket ?? null,
      possible_matches: (await ownCandidates(ctx, after?.matchCandidates ?? [])).map(showCandidate),
    };
  },
});

const MATCH_EFFECT: Record<Exclude<MatchCandidate['kind'], 'recurring'>, string> = {
  invoice: 'Records a customer payment on this invoice, deposited to the bank account, and matches the bank line to it',
  bill: 'Records a payment of this bill from the bank account and matches the bank line to it',
  journal_entry: 'Matches the bank line to this entry; nothing new is posted',
  transfer: 'Posts one transfer between the two bank accounts and matches both bank lines to it',
};

// POST /practice/classification/{stateId}/apply. The route takes an index into a list that can change; this takes the target.
practiceTwoStepTool('apply_bank_match', {
  title: 'Match a bank line',
  description: 'Accepts one possible match of a bank line: it records the payment of an invoice or bill, matches an existing entry, or posts a transfer '
    + 'between two bank accounts. A match with a recurring template is done in the app.',
  input: {
    review_item_id: id('The item, from list_bank_review_items, group potential_match'),
    target_id: id('target_id of the possible match to accept'),
  },
  ...BUCKETS, simpleMode: { op: 'create', kind: 'bank_match' },
  preview: async (p, ctx) => {
    const [[found], lockDate] = await Promise.all([reviewItems(ctx, [p.review_item_id]), lockDateOf(ctx)]);
    const { state, line } = found!;
    if (line.status !== 'pending') throw new McpToolError('NOT_PENDING', `This bank line is already ${line.status}. Nothing was changed.`);
    const { candidate } = await candidateOf(ctx, state, p.target_id);
    // Posting a schedule and matching it are separate commits, and its next entry can differ from the bank line.
    if (candidate.kind === 'recurring') {
      throw new McpToolError('USE_THE_APP', 'A match with a recurring template is accepted in the app. Nothing was changed.');
    }
    let target: Record<string, unknown>;
    let stamp: unknown;
    let posts: Record<string, unknown> | null = null;
    const dates = [line.feedDate];
    const paid = new Decimal(line.amount).abs();
    if (candidate.kind === 'transfer') {
      const [other] = await feedLines(ctx, [candidate.targetId]);
      target = { other_bank_line: showLine(other!, lockDate) };
      // One transfer, dated on the money-out side; both bank lines change.
      posts = { type: 'transfer', date: line.amount.startsWith('-') ? other!.feedDate : line.feedDate, amount: paid.toFixed(2) };
      dates.push(other!.feedDate);
      stamp = [other!.status, other!.updatedAt];
    } else {
      const [t] = await db.select().from(transactions)
        .where(and(eq(transactions.tenantId, ctx.tenantId), eq(transactions.id, candidate.targetId))).limit(1);
      if (!t || t.status === 'void') throw new McpToolError('MATCH_NOT_FOUND', 'What this line matched is gone. Nothing was changed.');
      const name = await namesOf(ctx, [], [t.contactId]);
      target = { type: t.txnType, number: t.txnNumber, date: t.txnDate, total: t.total, balance_due: t.balanceDue, contact: name.payee(t.contactId) };
      if (candidate.kind !== 'journal_entry') {
        const due = Decimal.max(t.invoiceStatus === 'paid' ? 0 : t.balanceDue ?? 0, 0);
        if (candidate.kind === 'bill' && paid.greaterThan(due)) {
          throw new McpToolError('USE_THE_APP', `The bank line is ${paid.toFixed(2)} but only ${due.toFixed(2)} of this bill is open. Record it in the app. Nothing was changed.`);
        }
        const applied = Decimal.min(paid, due);
        posts = {
          type: candidate.kind === 'invoice' ? 'customer payment' : 'bill payment', date: line.feedDate, amount: paid.toFixed(2), applied: applied.toFixed(2),
          still_open_after: due.minus(applied).toFixed(2), ...(paid.greaterThan(applied) ? { left_as_customer_credit: paid.minus(applied).toFixed(2) } : {}),
        };
      }
      stamp = [t.status, t.updatedAt];
    }
    await assertNotSignedOff(ctx, dates);
    return {
      show: { what: MATCH_EFFECT[candidate.kind], bank_line: showLine(line, lockDate), match: target, ...(posts ? { posts } : {}), ...(lockDate ? { note: CLOSED_NOTE } : {}) },
      state: [state.updatedAt, line.updatedAt, stamp],
    };
  },
  handler: async (p, ctx) => {
    const [found] = await reviewItems(ctx, [p.review_item_id]);
    const { index } = await candidateOf(ctx, found!.state, p.target_id);
    const r = await matchApply.applyMatch(ctx.tenantId, found!.state.id, index, ctx.userId);
    await auditLog(ctx.tenantId, 'update', 'classification_state_apply_match', found!.state.id, null, r, ctx.userId);
    return { matched: true, kind: r.kind, transaction_id: r.appliedTransactionId, amount_applied: r.appliedAmount.replace(/^-/, ''), partial: r.partial };
  },
});

// ─── Rule exceptions ────────────────────────────────────────────

const EVER = { periodStart: '1900-01-01', periodEnd: '9999-01-01' };

const firmOf = async (ctx: ToolContext) => (await tenantFirmAssignment.getActiveForTenant(ctx.tenantId))?.firmId ?? null;
/** The exception a resolve call previewed. */
const shownExceptions = new WeakMap<ToolContext, ExceptionRow>();

async function exceptionsOf(ctx: ToolContext, opts: { periodStart: string; periodEnd: string; transactionId?: string }) {
  const rows = await ruleExceptions.listRuleExceptions(ctx.tenantId, ctx.readCompanyId ?? null, { ...opts, currentUserId: ctx.userId, firmId: await firmOf(ctx) });
  return { rows };
}

type ExceptionRow = Awaited<ReturnType<typeof exceptionsOf>>['rows'][number];

async function showExceptions(ctx: ToolContext, rows: ExceptionRow[]) {
  const [rules, own] = await Promise.all([ruleLabels(ctx), accountsById(ctx, rows.map((r) => r.ruleAccountId))]);
  return rows.map((r) => showException(r, rules, own.has(r.ruleAccountId)));
}

const showException = (r: ExceptionRow, rules: RuleLabels, ownAccount: boolean) => ({
  transaction_id: r.transactionId, date: r.date, payee: untrusted(r.payee, CONTACT), description: untrusted(r.descriptor, BANK), ...flow(r.amount),
  category_now: r.currentAccountName, rule: rules.name(r.ruleId, r.ruleName), rule_category: ownAccount ? r.ruleAccountName : 'An account of another company in this client file',
});

// GET /practice/classification/rule-exceptions.
practiceTool('list_rule_exceptions', {
  title: 'List rule exceptions',
  description: 'Lists posted transactions of a period whose category differs from what a bank rule would give them. Reads only.',
  input: { ...PERIOD, limit: optInt('How many (default 50)', 200) },
  mode: 'read', ...BUCKETS,
  handler: async (p, ctx) => {
    const { rows } = await exceptionsOf(ctx, { periodStart: p.period_start, periodEnd: p.period_end });
    return { total: rows.length, exceptions: await showExceptions(ctx, rows.slice(0, p.limit ?? 50)) };
  },
});

// POST /practice/classification/rule-exceptions/{transactionId}/accept and /dismiss.
practiceTwoStepTool('resolve_rule_exception', {
  title: 'Resolve a rule exception',
  description: 'Settles one transaction from list_rule_exceptions. use_rule moves it to the rule\'s category. keep_category leaves the transaction as '
    + 'it is and stops listing it for good.',
  input: { transaction_id: id('The transaction'), action: z.enum(['use_rule', 'keep_category']).describe('What to do') },
  ...BUCKETS, simpleMode: { op: 'edit', kind: 'bank_match' },
  preview: async (p, ctx) => {
    const { rows } = await exceptionsOf(ctx, { ...EVER, transactionId: p.transaction_id });
    const row = rows[0];
    if (!row) throw new McpToolError('RULE_EXCEPTION_GONE', 'This transaction is not a rule exception in this company. Nothing was changed.');
    if (p.action === 'use_rule') await assertAccountsInScope(db, ctx.tenantId, ctx.companyId, [row.ruleAccountId]);
    const lockDate = await lockDateOf(ctx);
    await assertNotSignedOff(ctx, [row.date]);
    shownExceptions.set(ctx, row);
    const [shown] = await showExceptions(ctx, [row]);
    return {
      show: {
        what: p.action === 'use_rule' ? `Move this transaction to ${row.ruleAccountName}` : `Keep ${row.currentAccountName} and stop listing it`,
        transaction: { ...shown, ...(lockDate && row.date <= lockDate ? { closed_month: true } : {}) },
      },
      state: [row.currentAccountId, row.ruleId, row.ruleAccountId],
    };
  },
  handler: async (p, ctx) => {
    const row = shownExceptions.get(ctx);
    if (!row) throw new McpToolError('PREVIEW_MISSING', 'What the preview showed was not found, so nothing was changed. Start again with a new preview.');
    if (p.action === 'keep_category') {
      await ruleExceptions.dismissRuleException(ctx.tenantId, ctx.userId, p.transaction_id, row.ruleId);
      return { transaction_id: p.transaction_id, result: 'category kept; no longer listed' };
    }
    try {
      const r = await ruleExceptions.acceptRuleException(ctx.tenantId, ctx.readCompanyId ?? null, ctx.userId, await firmOf(ctx), p.transaction_id, row.ruleAccountId);
      await auditLog(ctx.tenantId, 'update', 'rule_exception_accept', p.transaction_id, null, { ruleAccountId: r.ruleAccountId }, ctx.userId);
      return { transaction_id: p.transaction_id, result: 'moved', category: r.ruleAccountName };
    } catch (err) {
      const skipped = err instanceof AppError && err.code === 'RULE_EXCEPTION_REBOOK_SKIPPED'
        ? (err.details?.['skipped'] as Array<{ reason: string }> | undefined) : undefined;
      if (skipped?.[0]?.reason !== 'locked') throw err;
      throw new McpToolError('TB_PERIOD_LOCKED', 'This transaction is in a closed month, so it was not changed. That is done in the app.');
    }
  },
});
