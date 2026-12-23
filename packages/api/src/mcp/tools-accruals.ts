// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Practice > Close Review > Accruals, over MCP.
//
// Every route here has the same chain: requirePracticeAccess('ACCRUALS_V1')
// and requireResource('transactions'), view for GET and full for the rest;
// its writes are journal entry doors in Simple Mode. The services find a
// schedule or entry by tenant only, so scopedSchedules() adds the company. A
// schedule without a company is shown and changed only in a file with one
// company: in a larger file it cannot be said whose it is.

import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
import { z } from 'zod';
import { ACCRUAL_KINDS, ACCRUAL_METHODS, type AccrualKind, type AccrualMethod } from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, accrualEntries, accrualSchedules, transactions } from '../db/schema/index.js';
import * as accruals from '../services/accruals.service.js';
import { assertAccountsInScope, checkLockDate } from '../services/ledger.service.js';
import { AppError } from '../utils/errors.js';
import { assertCloseNotSigned, assertNotSignedOff, monthInput, monthRange, realDate } from './close-month.js';
import {
  McpToolError, date, id, jsonArray, money, optDate, optId, optInt, optText, practiceTool, practiceTwoStepTool, type ToolContext,
} from './registry.js';
import { untrusted } from './untrusted.js';

const Decimal = DecimalLib.default ?? DecimalLib;
const GATE = { resource: 'transactions', flags: ['ACCRUALS_V1'] } as const;
const MAKES_JE = { op: 'create', kind: 'journal_entry' } as const;
const EDITS_JE = { op: 'edit', kind: 'journal_entry' } as const;

type Schedule = typeof accrualSchedules.$inferSelect;
type Entry = typeof accrualEntries.$inferSelect;

/** The schedules this call may see or touch, by id. */
async function scopedSchedules(ctx: ToolContext, ids?: readonly string[]): Promise<Map<string, Schedule>> {
  const mine = eq(accrualSchedules.companyId, ctx.companyId);
  const rows = await db.select().from(accrualSchedules).where(and(
    eq(accrualSchedules.tenantId, ctx.tenantId),
    ctx.readCompanyId === undefined ? or(mine, isNull(accrualSchedules.companyId)) : mine,
    ...(ids ? [inArray(accrualSchedules.id, [...ids])] : []),
  ));
  return new Map(rows.map((r) => [r.id, r]));
}

async function ownSchedule(ctx: ToolContext, scheduleId: string): Promise<Schedule> {
  const row = (await scopedSchedules(ctx, [scheduleId])).get(scheduleId);
  if (!row) throw new McpToolError('NOT_FOUND', `Accrual schedule not found in ${ctx.companyName}.`);
  return row;
}

async function accountNames(ctx: ToolContext, ids: readonly string[]): Promise<Map<string, string>> {
  const rows = await db.select({ id: accounts.id, name: accounts.name }).from(accounts)
    .where(and(eq(accounts.tenantId, ctx.tenantId), inArray(accounts.id, [...new Set(ids)])));
  return new Map(rows.map((r) => [r.id, r.name]));
}

const amount = (v: unknown) => new Decimal(String(v ?? 0)).toFixed(2);
const sum = (values: readonly string[]) => values.reduce((a, v) => a.plus(v), new Decimal(0)).toFixed(2);

/** The debit and credit account of a schedule's monthly entry, as accruals.service books it. */
function sides(s: Pick<Schedule, 'kind' | 'balanceAccountId' | 'recognitionAccountId'>, names: Map<string, string>) {
  const [dr, cr] = s.kind === 'deferred_revenue' ? [s.balanceAccountId, s.recognitionAccountId] : [s.recognitionAccountId, s.balanceAccountId];
  return { debit: names.get(dr) ?? dr, credit: names.get(cr) ?? cr };
}

// A description is often taken over from a payee or a bank memo.
const showDescription = (s: Pick<Schedule, 'description'>) => untrusted(s.description, 'accrual description');

function showEntry(e: Entry) {
  return {
    entry_id: e.id, for_month: e.periodStart, posts_in: e.postPeriod, amount: amount(e.amount),
    catch_up: e.isCatchUp, status: e.status, transaction_id: e.transactionId,
  };
}

/** One schedule with its months; what create and change return. */
async function showSchedule(ctx: ToolContext, s: Schedule) {
  const [entries, names] = await Promise.all([
    accruals.scheduleEntries(ctx.tenantId, s.id), accountNames(ctx, [s.balanceAccountId, s.recognitionAccountId]),
  ]);
  return {
    schedule_id: s.id, kind: s.kind, description: showDescription(s), status: s.status,
    total_amount: amount(s.totalAmount), start_date: s.startDate, months: s.months, method: s.method, post_from: s.postFrom,
    balance_account_id: s.balanceAccountId, balance_account: names.get(s.balanceAccountId) ?? null,
    recognition_account_id: s.recognitionAccountId, recognition_account: names.get(s.recognitionAccountId) ?? null,
    monthly_entry: sides(s, names), source_transaction_id: s.sourceTransactionId,
    posted_amount: sum(entries.filter((e) => e.status === 'posted').map((e) => e.amount)),
    entries_total: entries.length, entries: entries.slice(0, 120).map(showEntry),
  };
}

// ─── Reading ────────────────────────────────────────────────────

// Mirrors GET schedules and GET schedules/:id/entries.
practiceTool('list_accrual_schedules', {
  title: 'List accrual schedules',
  description: 'The accrual schedules of a company: prepaid expenses, deferred revenue, accrued expenses and depreciation spread over months, '
    + 'with how much is already posted. Give schedule_id to see one schedule with every month. Reads only.',
  input: {
    schedule_id: optId('Show only this schedule, with its monthly entries'),
    status: z.enum(['active', 'completed', 'cancelled']).optional().describe('Only this status'),
    limit: optInt('How many (default 50)', 100),
    offset: z.preprocess((v) => (v === '' || v === null ? undefined : typeof v === 'string' ? Number(v) : v), z.number().int().min(0).max(100_000).optional()).describe('How many to skip'),
  },
  mode: 'read', ...GATE,
  handler: async (p, ctx) => {
    if (p.schedule_id) return { total: 1, schedules: [await showSchedule(ctx, await ownSchedule(ctx, p.schedule_id))] };
    const mine = await scopedSchedules(ctx);
    const rows = (await accruals.listSchedules(ctx.tenantId, ctx.companyId) as unknown as ScheduleListRow[])
      .filter((r) => mine.has(r.id) && (!p.status || r.status === p.status));
    const offset = p.offset ?? 0;
    const page = rows.slice(offset, offset + (p.limit ?? 50));
    return {
      total: rows.length,
      schedules: page.map((r) => {
        const s = mine.get(r.id)!;
        return {
          schedule_id: s.id, kind: s.kind, description: showDescription(s), status: s.status,
          total_amount: amount(s.totalAmount), start_date: s.startDate, months: s.months, method: s.method,
          balance_account: r.balance_account_name, recognition_account: r.recognition_account_name,
          posted_amount: amount(r.posted_amount), entries_posted: Number(r.posted_count), entries_left: Number(r.draft_count),
        };
      }),
      next_offset: offset + page.length < rows.length ? offset + page.length : null,
    };
  },
});

interface ScheduleListRow {
  id: string; status: string; balance_account_name: string | null; recognition_account_name: string | null;
  posted_amount: string; posted_count: number; draft_count: number;
}

/** The entries that post in a month, each with its schedule, in the app's order. */
async function monthEntries(ctx: ToolContext, month: string): Promise<Array<{ e: Entry; s: Schedule }>> {
  const order = (await accruals.entriesForMonth(ctx.tenantId, ctx.companyId, month) as unknown as Array<{ id: string }>).map((r) => r.id);
  if (order.length === 0) return [];
  const [rows, mine] = await Promise.all([
    db.select().from(accrualEntries).where(and(eq(accrualEntries.tenantId, ctx.tenantId), inArray(accrualEntries.id, order))),
    scopedSchedules(ctx),
  ]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  return order.flatMap((entryId) => {
    const e = byId.get(entryId);
    const s = e && mine.get(e.scheduleId);
    return e && s ? [{ e, s }] : [];
  });
}

const namesFor = (ctx: ToolContext, rows: ReadonlyArray<{ s: Schedule }>) =>
  rows.length === 0 ? Promise.resolve(new Map<string, string>()) : accountNames(ctx, rows.flatMap(({ s }) => [s.balanceAccountId, s.recognitionAccountId]));

const MAX_ENTRIES = 200;

// Mirrors GET entries and GET tie-out.
practiceTool('get_accruals_for_month', {
  title: 'Accruals for a month',
  description: 'The accrual entries that post in one month, still to post (draft) or posted, and the tie-out at month end: '
    + 'the ledger balance of each schedule account against what the schedules say it should be. Reads only.',
  input: { month: monthInput() },
  mode: 'read', ...GATE,
  handler: async (p, ctx) => {
    const { start, end } = monthRange(p.month);
    const rows = await monthEntries(ctx, start);
    const [names, tie] = await Promise.all([
      namesFor(ctx, rows),
      accruals.tieOut(ctx.tenantId, ctx.companyId, end, { companyOnly: ctx.readCompanyId !== undefined }),
    ]);
    const drafts = rows.filter(({ e }) => e.status === 'draft');
    return {
      month: start, total: rows.length, to_post: drafts.length, amount_to_post: sum(drafts.map(({ e }) => e.amount)),
      entries: rows.slice(0, MAX_ENTRIES).map(({ e, s }) => ({ ...showEntry(e), schedule_id: s.id, kind: s.kind, description: showDescription(s), ...sides(s, names) })),
      tie_out: tie.map((t) => ({
        account_id: t.accountId, account: t.accountName, kind: t.kind,
        ledger_balance: t.ledgerBalance, schedule_balance: t.scheduleBalance, difference: t.difference,
      })),
    };
  },
});

interface CandidateRow {
  transaction_id: string; txn_date: string; memo: string | null; payee: string | null; account_id: string; account_name: string;
  debit?: string; credit?: string; total?: string; suggested_kind?: string;
}
interface MissingRow { contact_id: string; payee: string; months: number; avg_amount: string }

// Mirrors GET candidates.
practiceTool('find_accrual_candidates', {
  title: 'Find what may need an accrual',
  description: 'Looks through one month for items that may need an accrual schedule: prepaid, fixed asset or deferred revenue postings without one, '
    + 'large expenses whose wording suggests they cover a longer time, and vendors that usually bill every month but did not. Suggestions only; reads only.',
  input: { month: monthInput() },
  mode: 'read', ...GATE,
  handler: async (p, ctx) => {
    const { start, end } = monthRange(p.month);
    const c = await accruals.candidates(ctx.tenantId, ctx.companyId, start, end);
    const show = (r: CandidateRow) => ({
      transaction_id: r.transaction_id, date: r.txn_date, payee: untrusted(r.payee, 'contact name'), memo: untrusted(r.memo, 'transaction memo'),
      account_id: r.account_id, account: r.account_name,
    });
    const unscheduled = c.unscheduled as unknown as CandidateRow[];
    const prepaids = c.possiblePrepaids as unknown as CandidateRow[];
    const missing = c.missingRecurring as unknown as MissingRow[];
    return {
      month: start, total: unscheduled.length + prepaids.length + missing.length,
      without_schedule: unscheduled.map((r) => ({
        ...show(r), amount: amount(Number(r.debit) !== 0 ? r.debit : r.credit), suggested_kind: r.suggested_kind,
      })),
      possible_prepaids: prepaids.map((r) => ({ ...show(r), amount: amount(r.total) })),
      usual_bill_missing: missing.map((r) => ({ contact_id: r.contact_id, payee: untrusted(r.payee, 'contact name'), billed_in_last_4_months: r.months, average_amount: amount(r.avg_amount) })),
      list_limits: 'At most 100, 50 and 50 are listed, largest first.',
    };
  },
});

// ─── Schedules ──────────────────────────────────────────────────

const KIND_HELP = 'prepaid: debit expense, credit the prepaid account; deferred_revenue: debit deferred revenue, credit revenue; '
  + 'accrued_expense: debit expense, credit the accrued liability; fixed_asset: debit depreciation expense, credit accumulated depreciation';
const METHOD_HELP = 'full_month: equal months; mid_month: half a month at each end; actual_days: first and last month by days';

interface Terms {
  kind: AccrualKind; description: string; balanceAccountId: string; recognitionAccountId: string;
  totalAmount: string; startDate: string; months: number; method: AccrualMethod; postFrom: string | null;
}

/** The route's own limits, and that both accounts are this company's or shared. */
async function checkTerms(ctx: ToolContext, t: Terms): Promise<void> {
  const bad = (message: string) => new McpToolError('INVALID_PARAMS', message);
  if (t.description.length < 1 || t.description.length > 300) throw bad('description: 1 to 300 characters.');
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(t.totalAmount) || Number(t.totalAmount) <= 0) throw bad('total_amount: a positive amount in cents at most, such as "1200.00".');
  if (!realDate(t.startDate)) throw bad('start_date: not a calendar date.');
  if (t.postFrom !== null && !realDate(t.postFrom)) throw bad('post_from: not a calendar date.');
  if (t.months < 1 || t.months > 600) throw bad('months: 1 to 600.');
  if (t.balanceAccountId === t.recognitionAccountId) throw bad('The two accounts must be different.');
  await assertAccountsInScope(db, ctx.tenantId, ctx.companyId, [t.balanceAccountId, t.recognitionAccountId]);
}

/** The months a schedule has entries in: `post_period`, where each one posts. */
const postMonths = (entries: ReadonlyArray<{ postPeriod: string; status?: string }>) =>
  entries.filter((e) => e.status !== 'cancelled').map((e) => e.postPeriod);

const months = (what: string) => z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v), z.number().int().min(1).max(600)).describe(what);
const ACCOUNT_HELP = {
  balance: 'Balance sheet account the schedule draws down or builds up (prepaid, deferred revenue, accrued liability or accumulated depreciation)',
  recognition: 'Income or expense account that gets the amount month by month',
  postFrom: 'Optional: months before this date post together in its month, as catch-up; default is the start month',
};

// Mirrors POST schedules. Stricter: accounts and the source transaction must be this
// company's, and one source transaction gets one running schedule.
practiceTool('create_accrual_schedule', {
  title: 'Create an accrual schedule',
  description: 'Creates a schedule that spreads one amount over months. It posts nothing: each month\'s journal entry is posted later with post_due_accruals or in the app. '
    + 'Check the accounts and amount with the user first; the result shows every month.',
  input: {
    kind: z.enum(ACCRUAL_KINDS).describe(KIND_HELP),
    description: z.string().trim().min(1).max(300).describe('What it is for, such as "Annual liability policy"; used in the journal entry memo'),
    balance_account_id: id(ACCOUNT_HELP.balance),
    recognition_account_id: id(ACCOUNT_HELP.recognition),
    total_amount: money('The whole amount to spread'),
    start_date: date('First day of service'),
    months: months('Over how many months (1 to 600)'),
    method: z.enum(ACCRUAL_METHODS).optional().describe(`${METHOD_HELP}; default full_month`),
    post_from: optDate(ACCOUNT_HELP.postFrom),
    source_transaction_id: optId('The transaction the amount comes from, if any (from find_accrual_candidates)'),
  },
  mode: 'write', simpleMode: MAKES_JE, ...GATE,
  handler: async (p, ctx) => {
    const terms: Terms = {
      kind: p.kind, description: p.description, balanceAccountId: p.balance_account_id, recognitionAccountId: p.recognition_account_id,
      totalAmount: p.total_amount, startDate: p.start_date, months: p.months, method: p.method ?? 'full_month', postFrom: p.post_from ?? null,
    };
    await checkTerms(ctx, terms);
    const source = p.source_transaction_id;
    if (source) {
      const [txn] = await db.select({ companyId: transactions.companyId, status: transactions.status }).from(transactions)
        .where(and(eq(transactions.tenantId, ctx.tenantId), eq(transactions.id, source))).limit(1);
      const mine = txn && (txn.companyId === ctx.companyId || (txn.companyId === null && ctx.readCompanyId === undefined));
      if (!mine || txn.status !== 'posted') throw new McpToolError('NOT_FOUND', `No posted transaction with that source_transaction_id in ${ctx.companyName}.`);
      const [used] = await db.select({ id: accrualSchedules.id }).from(accrualSchedules).where(and(
        eq(accrualSchedules.tenantId, ctx.tenantId), eq(accrualSchedules.sourceTransactionId, source), sql`${accrualSchedules.status} <> 'cancelled'`,
      )).limit(1);
      if (used) throw new McpToolError('ALREADY_SCHEDULED', `That transaction already has an accrual schedule (${used.id}). Nothing was created.`);
    }
    const input = { ...terms, companyId: ctx.companyId, sourceTransactionId: source ?? null };
    await assertCloseNotSigned(ctx, ...postMonths(accruals.plannedEntries(input).entries));
    const created = await accruals.createSchedule(ctx.tenantId, input, ctx.userId);
    return showSchedule(ctx, created);
  },
});

// Mirrors PUT schedules/:id, which replaces every term; what is left out here keeps its stored value.
practiceTool('update_accrual_schedule', {
  title: 'Change an accrual schedule',
  description: 'Changes the terms of an accrual schedule and works out its months again. Only while none of its entries is posted. '
    + 'Give only what changes. It posts nothing.',
  input: {
    schedule_id: id('The schedule'),
    kind: z.enum(ACCRUAL_KINDS).optional().describe(KIND_HELP),
    description: optText('What it is for (at most 300 characters)'),
    balance_account_id: optId(ACCOUNT_HELP.balance),
    recognition_account_id: optId(ACCOUNT_HELP.recognition),
    total_amount: money('The whole amount to spread').optional(),
    start_date: optDate('First day of service'),
    months: optInt('Over how many months (1 to 600)', 600),
    method: z.enum(ACCRUAL_METHODS).optional().describe(METHOD_HELP),
    post_from: optDate(ACCOUNT_HELP.postFrom),
  },
  mode: 'write', simpleMode: EDITS_JE, ...GATE,
  handler: async (p, ctx) => {
    const { schedule_id: scheduleId, company_id: _company, ...changes } = p as typeof p & { company_id?: string };
    if (Object.values(changes).every((v) => v === undefined)) throw new McpToolError('INVALID_PARAMS', 'Nothing to change was given.');
    const s = await ownSchedule(ctx, scheduleId);
    // A post_from that only followed the start month keeps following it.
    const followsStart = s.postFrom === `${s.startDate.slice(0, 7)}-01`;
    const terms: Terms = {
      kind: p.kind ?? (s.kind as AccrualKind), description: (p.description ?? s.description).trim(),
      balanceAccountId: p.balance_account_id ?? s.balanceAccountId, recognitionAccountId: p.recognition_account_id ?? s.recognitionAccountId,
      totalAmount: p.total_amount ?? amount(s.totalAmount), startDate: p.start_date ?? s.startDate, months: p.months ?? s.months,
      method: p.method ?? (s.method as AccrualMethod), postFrom: p.post_from ?? (followsStart ? null : s.postFrom),
    };
    await checkTerms(ctx, terms);
    await assertCloseNotSigned(ctx,
      ...postMonths(await accruals.scheduleEntries(ctx.tenantId, s.id)),
      ...postMonths(accruals.plannedEntries({ ...terms, companyId: s.companyId }).entries));
    return showSchedule(ctx, await accruals.updateSchedule(ctx.tenantId, s.id, { ...terms, contactId: s.contactId }, ctx.userId));
  },
});

// Mirrors POST schedules/:id/cancel, two-step because it cannot be undone.
practiceTwoStepTool('stop_accrual_schedule', {
  title: 'Stop an accrual schedule',
  description: 'Stops an accrual schedule: the months not posted yet are cancelled, posted entries stay in the books. It cannot be started again; a new schedule is needed then. '
    + 'Refused when an entry not posted yet is in a month whose close is signed off; that is done in the app.',
  input: { schedule_id: id('The schedule') },
  destructive: true, simpleMode: EDITS_JE, ...GATE,
  preview: async (p, ctx) => {
    const s = await ownSchedule(ctx, p.schedule_id);
    if (s.status !== 'active') throw new McpToolError('ACCRUAL_NOT_ACTIVE', `This schedule is already ${s.status}, so there is nothing to stop.`);
    const entries = await accruals.scheduleEntries(ctx.tenantId, s.id);
    // Posted entries stay as they are, so only the ones it would cancel count.
    await assertCloseNotSigned(ctx, ...postMonths(entries.filter((e) => e.status === 'draft')));
    const of = (status: string) => entries.filter((e) => e.status === status);
    return {
      show: {
        schedule_id: s.id, description: showDescription(s), kind: s.kind, total_amount: amount(s.totalAmount),
        entries_cancelled: of('draft').length, amount_not_posted: sum(of('draft').map((e) => e.amount)),
        entries_kept: of('posted').length, amount_posted: sum(of('posted').map((e) => e.amount)),
      },
      state: { updatedAt: s.updatedAt.toISOString() },
    };
  },
  handler: async (p, ctx) => {
    const s = await ownSchedule(ctx, p.schedule_id);
    await accruals.cancelSchedule(ctx.tenantId, s.id, ctx.userId);
    return { schedule_id: s.id, status: 'cancelled' };
  },
});

// ─── Posting ────────────────────────────────────────────────────

const lastDay = (month: string) => {
  const d = new Date(`${monthRange(month).end}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

/** Neither past the closing date (423 from the ledger's own check) nor in a signed-off close. */
async function assertMonthOpen(ctx: ToolContext, month: string, entryDate: string): Promise<void> {
  await checkLockDate(db, ctx.tenantId, entryDate, ctx.companyId);
  await assertNotSignedOff(ctx, [month, entryDate]);
}

/** The entry ids the preview (which runs again right before the handler) found, so exactly those post. */
const previewed = new WeakMap<ToolContext, string[]>();

// Mirrors POST post-all and POST entries/:id/post.
practiceTwoStepTool('post_due_accruals', {
  title: 'Post accruals for a month',
  description: 'Posts the accrual entries still to post in one month as journal entries dated the last day of that month, all of them or only the ones named. '
    + `At most ${MAX_ENTRIES} per call. This changes the books. A closed month is refused; that is handled in the app.`,
  input: {
    month: monthInput(),
    entry_ids: jsonArray(z.array(z.string().uuid()).min(1).max(MAX_ENTRIES), 'Only these entries (entry_id from get_accruals_for_month); leave out for all').optional(),
  },
  simpleMode: MAKES_JE, ...GATE,
  preview: async (p, ctx) => {
    const drafts = (await monthEntries(ctx, p.month)).filter(({ e }) => e.status === 'draft');
    const wanted = p.entry_ids ? new Set(p.entry_ids) : null;
    const chosen = wanted ? drafts.filter(({ e }) => wanted.has(e.id)) : drafts.slice(0, MAX_ENTRIES);
    if (wanted && chosen.length !== wanted.size) {
      const found = new Set(chosen.map(({ e }) => e.id));
      const missing = [...wanted].filter((x) => !found.has(x));
      throw new McpToolError('NOT_FOUND', `Not waiting to post in ${p.month.slice(0, 7)} for ${ctx.companyName}: ${missing.slice(0, 5).join(', ')}.`);
    }
    if (chosen.length === 0) throw new McpToolError('NOTHING_TO_POST', `No accrual entries are waiting to post in ${p.month.slice(0, 7)}.`);
    await assertMonthOpen(ctx, p.month, lastDay(p.month));
    await assertAccountsInScope(db, ctx.tenantId, ctx.companyId, chosen.flatMap(({ s }) => [s.balanceAccountId, s.recognitionAccountId]));
    const names = await namesFor(ctx, chosen);
    previewed.set(ctx, chosen.map(({ e }) => e.id));
    return {
      show: {
        journal_entry_date: lastDay(p.month), total: chosen.length, total_amount: sum(chosen.map(({ e }) => e.amount)),
        left_for_another_call: wanted ? 0 : drafts.length - chosen.length,
        entries: chosen.map(({ e, s }) => ({
          entry_id: e.id, description: showDescription(s), for_month: e.periodStart, catch_up: e.isCatchUp, ...sides(s, names), amount: amount(e.amount),
        })),
      },
      state: chosen.map(({ s }) => [s.id, s.updatedAt.toISOString()]),
    };
  },
  handler: async (p, ctx) => {
    const ids = previewed.get(ctx);
    if (!ids) throw new McpToolError('POSTING_NOT_READY', 'The previewed entries were not found, so nothing was posted. Start again with a new preview.');
    try {
      const r = await accruals.postEntries(ctx.tenantId, ids, ctx.userId);
      return { month: p.month, posted: r.posted, skipped_posted_or_changed_by_someone_else: r.skipped };
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      const done = await db.select({ id: accrualEntries.id }).from(accrualEntries)
        .where(and(eq(accrualEntries.tenantId, ctx.tenantId), inArray(accrualEntries.id, ids), eq(accrualEntries.status, 'posted')));
      throw new McpToolError(err.code || 'POSTING_STOPPED', `${err.message} Posting stopped there: ${done.length} of ${ids.length} entries are posted.`, err.details);
    }
  },
});

// Mirrors POST entries/:id/unpost.
practiceTwoStepTool('undo_accrual_posting', {
  title: 'Undo a posted accrual',
  description: 'Undoes one posted accrual entry: its journal entry is voided and the entry waits to be posted again. This changes the books. '
    + 'A closed month is refused; that is handled in the app.',
  input: { entry_id: id('The posted entry (entry_id from get_accruals_for_month)') },
  destructive: true, simpleMode: EDITS_JE, ...GATE,
  preview: async (p, ctx) => {
    const { e, s, txn } = await postedEntry(ctx, p.entry_id);
    await assertMonthOpen(ctx, e.postPeriod, txn?.txnDate ?? lastDay(e.postPeriod));
    const names = await namesFor(ctx, [{ s }]);
    return {
      show: {
        entry_id: e.id, schedule_id: s.id, description: showDescription(s), for_month: e.periodStart, amount: amount(e.amount), ...sides(s, names),
        journal_entry_id: e.transactionId, journal_entry_date: txn?.txnDate ?? null,
        journal_entry: !txn ? 'none (a zero amount posts no journal entry)' : txn.status === 'posted' ? 'will be voided' : 'was already voided',
      },
      state: { txnUpdatedAt: txn?.updatedAt?.toISOString() ?? null },
    };
  },
  handler: async (p, ctx) => {
    const { e } = await postedEntry(ctx, p.entry_id);
    await accruals.unpostEntry(ctx.tenantId, e.id, ctx.userId);
    return { entry_id: e.id, status: 'draft', voided_journal_entry_id: e.transactionId };
  },
});

async function postedEntry(ctx: ToolContext, entryId: string) {
  const [e] = await db.select().from(accrualEntries).where(and(eq(accrualEntries.tenantId, ctx.tenantId), eq(accrualEntries.id, entryId))).limit(1);
  const s = e && (await scopedSchedules(ctx, [e.scheduleId])).get(e.scheduleId);
  if (!e || !s) throw new McpToolError('NOT_FOUND', `Accrual entry not found in ${ctx.companyName}.`);
  if (e.status !== 'posted') throw new McpToolError('ACCRUAL_NOT_POSTED', 'This entry is not posted, so there is nothing to undo.');
  const [txn] = e.transactionId
    ? await db.select({ txnDate: transactions.txnDate, status: transactions.status, updatedAt: transactions.updatedAt }).from(transactions)
        .where(and(eq(transactions.tenantId, ctx.tenantId), eq(transactions.id, e.transactionId))).limit(1)
    : [];
  return { e, s, txn };
}
