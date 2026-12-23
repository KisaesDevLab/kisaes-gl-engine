// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { and, asc, desc, eq, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import type {
  DocRequestFile,
  DocRequestStatus,
  DocumentRequestListFilters,
  DocumentRequestSummary,
  OneOffDocRequestCreateInput,
  RecurringDocRequestCreateInput,
  RecurringDocRequestSummary,
  RecurringDocRequestUpdateInput,
  RecurringFrequency,
} from '@kis-books/shared';
import { db } from '../db/index.js';
import {
  accounts,
  bankConnections,
  companies,
  documentRequests,
  portalContacts,
  portalReceipts,
  recurringDocumentRequests,
  reminderSends,
  tenants,
  userTenantAccess,
  users,
} from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { env } from '../config/env.js';
import { isSmtpConfigured, sendActionEmail } from './system-email.service.js';
import { recordStaffEmail } from './staff-email-audit.service.js';

// RECURRING_DOC_REQUESTS_V1 — service layer for the standing rule
// ("ask client X for their bank statement on the 3rd of every month")
// and the per-cycle issued document_requests rows the scheduler emits.
// The cadence-based escalation lives in portal-reminders.service.ts —
// this file owns the calendar arithmetic and the "create one cycle"
// idempotency.

// ── helpers ──────────────────────────────────────────────────────

// Day-of-month clamp. February doesn't have a 30th; we picked 28 as
// the schema cap to dodge that, but the service still has to handle
// the case where a pre-flag-add row has dayOfMonth=null (annually
// uses the start date directly) or where intervalValue rolls into a
// short month.
function clampDayOfMonth(year: number, month: number, day: number): number {
  // month is 0-indexed for Date; lastDay = day 0 of next month.
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Math.min(day, lastDay);
}

// RECURRING_CRON_V1 — sentinel cron expression for "last business day
// of month". The cron syntax can express "last weekday" but not "last
// non-holiday weekday"; we keep the surface area small and treat this
// as a single named preset that the service computes manually.
export const CRON_LAST_BUSINESS_DAY = '@last-business-day-of-month';

// Maximum gap between two consecutive cron firings before we reject the
// expression as a foot-gun. The classic "0 0 29 2 *" → 4-year sleep
// would otherwise look healthy on the dashboard while silently
// missing every February. Anything 3+ years out is rejected.
const CRON_MAX_GAP_DAYS = 3 * 365;

export function isValidCronExpression(expr: string, timezone?: string): { ok: true } | { ok: false; reason: string } {
  if (!expr) return { ok: false, reason: 'cron expression is empty' };
  if (expr === CRON_LAST_BUSINESS_DAY) return { ok: true };

  try {
    // Lazy import — keeps cron-parser out of the cold path for
    // frequency-mode rules.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const parser = require('cron-parser') as typeof import('cron-parser');
    const opts = timezone ? { tz: timezone } : undefined;
    const it = parser.parseExpression(expr, opts);
    // Sample several consecutive firings: too sparse (multi-year gap =
    // probably a typo) and too dense are both rejected. Sub-daily
    // cadences can't work here — issued requests dedupe on a
    // day-resolution period label, so a second same-day firing would
    // silently vanish. One document request per day is the floor.
    const MIN_GAP_HOURS = 20;
    let prev = it.next().toDate();
    for (let i = 0; i < 4; i++) {
      const next = it.next().toDate();
      const gapMs = next.getTime() - prev.getTime();
      const gapDays = gapMs / (24 * 60 * 60 * 1000);
      if (gapDays > CRON_MAX_GAP_DAYS) {
        return { ok: false, reason: `firings are ${gapDays.toFixed(0)} days apart, which is too sparse to be intentional` };
      }
      if (gapMs < MIN_GAP_HOURS * 60 * 60 * 1000) {
        return { ok: false, reason: 'fires more than once a day — document requests support at most one issuance per day' };
      }
      prev = next;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'invalid cron expression' };
  }
}

// Compute the cron-mode next issue moment. Handles the named-preset
// sentinel inline; everything else delegates to cron-parser.
export function cronNext(expr: string, timezone: string | null, previous: Date): Date {
  if (expr === CRON_LAST_BUSINESS_DAY) {
    return computeLastBusinessDayNext(previous, timezone ?? 'UTC');
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const parser = require('cron-parser') as typeof import('cron-parser');
  const opts: { currentDate: Date; tz?: string } = { currentDate: previous };
  if (timezone) opts.tz = timezone;
  const it = parser.parseExpression(expr, opts);
  return it.next().toDate();
}

// "Last business day of month" — the last Mon–Fri of the month at
// 09:00 in the rule's timezone. Used by the named preset.
function computeLastBusinessDayNext(after: Date, _timezone: string): Date {
  // Start from the month after `after` so we never re-emit the same
  // moment. We then walk back from the last day of that month until
  // we hit a Mon–Fri.
  const cursorYear = after.getUTCFullYear();
  const cursorMonth = after.getUTCMonth();
  // Try the same month first — if the last business day is still in
  // the future relative to `after`, use that. Otherwise advance to
  // the next month.
  for (const offset of [0, 1, 2]) {
    const targetMonth = cursorMonth + offset;
    const lastDay = new Date(Date.UTC(cursorYear, targetMonth + 1, 0));
    const cursor = new Date(lastDay);
    while (true) {
      const dow = cursor.getUTCDay();
      if (dow !== 0 && dow !== 6) break;
      cursor.setUTCDate(cursor.getUTCDate() - 1);
    }
    cursor.setUTCHours(9, 0, 0, 0);
    if (cursor.getTime() > after.getTime()) return cursor;
  }
  // Fallback that should never trigger — return one month out.
  const fb = new Date(after);
  fb.setUTCMonth(fb.getUTCMonth() + 1);
  return fb;
}

// Compute the next issue moment given the previous issue moment, the
// frequency, and (for monthly/quarterly) the day-of-month anchor.
// All arithmetic in UTC — we deliberately do not localize. The
// scheduler runs every five minutes and the rules are coarse-grained
// (a day, not an hour) so DST drift doesn't matter for selection;
// what matters is that the math is reproducible.
export function computeNextIssueAt(
  previous: Date,
  frequency: RecurringFrequency,
  intervalValue: number,
  dayOfMonth: number | null,
): Date {
  const monthsToAdd =
    frequency === 'monthly' ? intervalValue
      : frequency === 'quarterly' ? 3 * intervalValue
        : 12 * intervalValue;
  const y = previous.getUTCFullYear();
  const m = previous.getUTCMonth();
  const targetMonth = m + monthsToAdd;
  const targetYear = y + Math.floor(targetMonth / 12);
  const normMonth = ((targetMonth % 12) + 12) % 12;
  // Frequency=annually keeps the prior day. Monthly/quarterly snap to
  // the rule's anchor day if set; otherwise preserve the prior day.
  const anchorDay = dayOfMonth ?? previous.getUTCDate();
  const day = clampDayOfMonth(targetYear, normMonth, anchorDay);
  // Use 09:00 UTC as the canonical "issue moment" so the row picks
  // are deterministic across retries; the scheduler tick uses
  // next_issue_at <= now() so the choice of hour only matters for
  // when the first email lands.
  return new Date(Date.UTC(targetYear, normMonth, day, 9, 0, 0));
}

// First issuance moment for a brand-new rule. Picks the earliest of:
// (a) explicit startAt, (b) "next dayOfMonth in the future", (c) now
// for annually with no anchor.
export function computeFirstIssueAt(
  now: Date,
  frequency: RecurringFrequency,
  intervalValue: number,
  dayOfMonth: number | null,
  startAt?: Date,
): Date {
  if (startAt && startAt.getTime() > now.getTime()) return startAt;
  if (frequency === 'monthly' || frequency === 'quarterly') {
    const anchor = dayOfMonth ?? now.getUTCDate();
    const candidate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 9, 0, 0));
    candidate.setUTCDate(clampDayOfMonth(candidate.getUTCFullYear(), candidate.getUTCMonth(), anchor));
    if (candidate.getTime() <= now.getTime()) {
      return computeNextIssueAt(candidate, frequency, intervalValue, dayOfMonth);
    }
    return candidate;
  }
  // annually
  const candidate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 9, 0, 0));
  return candidate;
}

// Period label that's printed in the email — the last COMPLETE period
// before the issue date, because a statement can't be sent for a month
// that hasn't ended: a monthly request issued 2026-05-03 asks for
// "2026-04"; quarterly issued in Q2 asks for "2026-Q1"; annually issued in
// 2026 asks for "2025".
export function periodLabelFor(when: Date, frequency: RecurringFrequency): string {
  const y = when.getUTCFullYear();
  const m = when.getUTCMonth(); // 0-based
  if (frequency === 'annually') return String(y - 1);
  if (frequency === 'quarterly') {
    const q = Math.floor(m / 3); // current quarter, 0-based
    return q === 0 ? `${y - 1}-Q4` : `${y}-Q${q}`;
  }
  return m === 0 ? `${y - 1}-12` : `${y}-${String(m).padStart(2, '0')}`;
}

// Period label for a specific rule. Cron rules can fire sub-monthly
// (weekly, weekday), so their label must carry day resolution — with
// the calendar label a weekly cron's 2nd..4th firings of the month
// would all collide on the (recurring_id, period_label) unique index
// and silently vanish. Frequency rules keep the human calendar label
// ("2026-07", "2026-Q3") the emails were designed around.
export function periodLabelForRule(
  rule: { cadenceKind: string | null; frequency: string; cronTimezone?: string | null },
  when: Date,
): string {
  if ((rule.cadenceKind ?? 'frequency') === 'cron') {
    // Date in the RULE'S timezone — a 21:00 America/Los_Angeles cron
    // fires at 04:00/05:00 UTC the next day, and a UTC-dated label
    // would put the wrong date in the email (and shift the dedupe
    // boundary). en-CA formats as YYYY-MM-DD.
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: rule.cronTimezone || 'UTC',
        year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(when);
    } catch {
      return when.toISOString().slice(0, 10); // unknown tz string → UTC
    }
  }
  return periodLabelFor(when, rule.frequency as RecurringFrequency);
}

// ── recurring-rule CRUD ─────────────────────────────────────────

// Verify the contact belongs to this tenant. A leaked UUID can't be
// turned into a rule against another firm's contact.
async function assertContactInTenant(tenantId: string, contactId: string, what = 'a rule'): Promise<void> {
  const contact = await db.query.portalContacts.findFirst({
    where: and(eq(portalContacts.tenantId, tenantId), eq(portalContacts.id, contactId)),
  });
  if (!contact) throw AppError.notFound('Portal contact not found');
  if (contact.status !== 'active') {
    throw AppError.badRequest(`Contact is not active; reactivate before creating ${what}`);
  }
}

// notify_user_ids must be active STAFF users with active access to this
// tenant — otherwise a rule could be pointed at a client-type user (who
// would receive another client's filenames) or at a user from a firm
// that has no business with this tenant. Returns the de-duplicated list.
// Also used by the client-suggestion notify list (client-suggestion-review).
export async function assertNotifyUsersInTenant(tenantId: string, ids: string[]): Promise<string[]> {
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) return [];
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .innerJoin(userTenantAccess, eq(userTenantAccess.userId, users.id))
    .where(
      and(
        eq(userTenantAccess.tenantId, tenantId),
        eq(userTenantAccess.isActive, true),
        inArray(users.id, unique),
        eq(users.isActive, true),
        sql`${users.userType} NOT IN ('client', 'agent')`,
      ),
    );
  const found = new Set(rows.map((r) => r.id));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw AppError.badRequest('Notify list must contain active staff users with access to this client');
  }
  return unique;
}

function notifyIdsOf(row: { notifyUserIds: unknown }): string[] {
  return Array.isArray(row.notifyUserIds)
    ? (row.notifyUserIds as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
}

export async function createRule(
  tenantId: string,
  bookkeeperUserId: string,
  input: RecurringDocRequestCreateInput,
): Promise<{ id: string; nextIssueAt: string }> {
  await assertContactInTenant(tenantId, input.contactId);

  const cadenceKind = input.cadenceKind ?? 'frequency';

  if (cadenceKind === 'frequency') {
    if ((input.frequency === 'monthly' || input.frequency === 'quarterly') && !input.dayOfMonth) {
      throw AppError.badRequest('dayOfMonth is required for monthly/quarterly frequencies');
    }
  } else {
    if (!input.cronExpression) {
      throw AppError.badRequest('cronExpression is required for cadenceKind=cron');
    }
    const v = isValidCronExpression(input.cronExpression, input.cronTimezone ?? undefined);
    if (!v.ok) throw AppError.badRequest(`Invalid cron expression: ${v.reason}`);
  }

  const notifyUserIds = await assertNotifyUsersInTenant(tenantId, input.notifyUserIds ?? []);

  const now = new Date();
  const startAt = input.startAt ? new Date(input.startAt) : undefined;
  const nextIssueAt = cadenceKind === 'cron' && input.cronExpression
    ? cronNext(input.cronExpression, input.cronTimezone ?? null, startAt ?? now)
    : computeFirstIssueAt(
        now,
        input.frequency,
        input.intervalValue,
        input.dayOfMonth ?? null,
        startAt,
      );

  const inserted = await db
    .insert(recurringDocumentRequests)
    .values({
      tenantId,
      companyId: input.companyId ?? null,
      contactId: input.contactId,
      documentType: input.documentType,
      description: input.description,
      frequency: input.frequency,
      intervalValue: input.intervalValue,
      dayOfMonth: input.dayOfMonth ?? null,
      cadenceKind,
      cronExpression: input.cronExpression ?? null,
      cronTimezone: input.cronTimezone ?? null,
      nextIssueAt,
      dueDaysAfterIssue: input.dueDaysAfterIssue,
      cadenceDays: input.cadenceDays,
      active: input.active,
      endsAt: input.endsAt ? new Date(input.endsAt) : null,
      // Routing mode ↔ connection consistency: only 'auto_import' keeps a
      // bound connection; explicit mode wins, otherwise derive from
      // whether a connection was supplied (the old two-state behavior).
      statementRouting: input.statementRouting ?? (input.bankConnectionId ? 'auto_import' : 'inbox'),
      bankConnectionId:
        (input.statementRouting ?? (input.bankConnectionId ? 'auto_import' : 'inbox')) === 'auto_import'
          ? input.bankConnectionId ?? null
          : null,
      reminderChannel: input.reminderChannel ?? 'email',
      notifyUserIds,
    })
    .returning({ id: recurringDocumentRequests.id });
  const row = inserted[0];
  if (!row) throw AppError.internal('Failed to insert recurring document request');

  await auditLog(tenantId, 'create', 'recurring_document_request', row.id, null, input, bookkeeperUserId);
  return { id: row.id, nextIssueAt: nextIssueAt.toISOString() };
}

/**
 * Where a resumed rule goes on: its own cadence, moved on to the first date
 * after `now`. Nothing is sent for the periods it was paused for. Undefined
 * when its date is still ahead.
 */
function nextIssueAfterPause(rule: typeof recurringDocumentRequests.$inferSelect, now: Date): Date | undefined {
  if (rule.nextIssueAt > now) return undefined;
  if (rule.cadenceKind === 'cron' && rule.cronExpression) return cronNext(rule.cronExpression, rule.cronTimezone, now);
  let next = rule.nextIssueAt;
  // Bounded; each step is at least one period.
  for (let i = 0; i < 10_000 && next <= now; i++) {
    next = computeNextIssueAt(next, rule.frequency as RecurringFrequency, rule.intervalValue, rule.dayOfMonth);
  }
  return next;
}

export async function updateRule(
  tenantId: string,
  bookkeeperUserId: string,
  id: string,
  input: RecurringDocRequestUpdateInput,
): Promise<void> {
  const before = await db.query.recurringDocumentRequests.findFirst({
    where: and(
      eq(recurringDocumentRequests.tenantId, tenantId),
      eq(recurringDocumentRequests.id, id),
    ),
  });
  if (!before) throw AppError.notFound('Recurring document request not found');

  // Recompute next_issue_at if the cadence math inputs changed.
  let nextIssueAt: Date | undefined;
  const cadenceKind = (input.cadenceKind ?? before.cadenceKind) as 'frequency' | 'cron';
  const cronExpr = input.cronExpression !== undefined ? input.cronExpression : before.cronExpression;
  const cronTz = input.cronTimezone !== undefined ? input.cronTimezone : before.cronTimezone;
  const freq = (input.frequency ?? before.frequency) as RecurringFrequency;
  const interval = input.intervalValue ?? before.intervalValue;
  const dom = input.dayOfMonth !== undefined ? input.dayOfMonth : before.dayOfMonth;
  const cadenceChanged =
    input.cadenceKind !== undefined ||
    input.cronExpression !== undefined ||
    input.cronTimezone !== undefined ||
    input.frequency !== undefined ||
    input.intervalValue !== undefined ||
    input.dayOfMonth !== undefined;
  if (cadenceChanged) {
    if (cadenceKind === 'cron') {
      if (!cronExpr) throw AppError.badRequest('cronExpression is required for cadenceKind=cron');
      const v = isValidCronExpression(cronExpr, cronTz ?? undefined);
      if (!v.ok) throw AppError.badRequest(`Invalid cron expression: ${v.reason}`);
      nextIssueAt = cronNext(cronExpr, cronTz ?? null, new Date());
    } else {
      nextIssueAt = computeFirstIssueAt(new Date(), freq, interval, dom, undefined);
    }
  } else if (input.active === true && !before.active) {
    nextIssueAt = nextIssueAfterPause(before, new Date());
  }

  const patch: Partial<typeof recurringDocumentRequests.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (input.companyId !== undefined) patch.companyId = input.companyId ?? null;
  if (input.documentType !== undefined) patch.documentType = input.documentType;
  if (input.description !== undefined) patch.description = input.description;
  if (input.cadenceKind !== undefined) patch.cadenceKind = input.cadenceKind;
  if (input.cronExpression !== undefined) patch.cronExpression = input.cronExpression;
  if (input.cronTimezone !== undefined) patch.cronTimezone = input.cronTimezone;
  if (input.bankConnectionId !== undefined) patch.bankConnectionId = input.bankConnectionId ?? null;
  if (input.statementRouting !== undefined) {
    patch.statementRouting = input.statementRouting;
    // A non-auto_import mode never keeps a bound connection (stale
    // bindings would silently reactivate if the mode flips back).
    if (input.statementRouting !== 'auto_import') patch.bankConnectionId = null;
  } else if (input.bankConnectionId !== undefined) {
    // Legacy two-state clients PATCH only bankConnectionId. Keep the
    // mode in lockstep: clearing the binding must NOT leave the rule in
    // 'auto_import' (an unbound auto_import falls back to the
    // unique-company-match heuristic — the silent import this column
    // exists to prevent), and binding one on an 'inbox' rule must not
    // store a silently-ignored connection.
    patch.statementRouting = input.bankConnectionId ? 'auto_import' : 'inbox';
  }
  if (input.reminderChannel !== undefined) patch.reminderChannel = input.reminderChannel;
  if (input.notifyUserIds !== undefined) {
    patch.notifyUserIds = await assertNotifyUsersInTenant(tenantId, input.notifyUserIds);
  }
  if (input.frequency !== undefined) patch.frequency = input.frequency;
  if (input.intervalValue !== undefined) patch.intervalValue = input.intervalValue;
  if (input.dayOfMonth !== undefined) patch.dayOfMonth = input.dayOfMonth;
  if (input.dueDaysAfterIssue !== undefined) patch.dueDaysAfterIssue = input.dueDaysAfterIssue;
  if (input.cadenceDays !== undefined) patch.cadenceDays = input.cadenceDays;
  if (input.active !== undefined) patch.active = input.active;
  if (input.endsAt !== undefined) patch.endsAt = input.endsAt ? new Date(input.endsAt) : null;
  if (nextIssueAt) patch.nextIssueAt = nextIssueAt;

  await db
    .update(recurringDocumentRequests)
    .set(patch)
    .where(eq(recurringDocumentRequests.id, id));

  await auditLog(tenantId, 'update', 'recurring_document_request', id, before, { ...before, ...patch }, bookkeeperUserId);
}

export async function deleteRule(
  tenantId: string,
  bookkeeperUserId: string,
  id: string,
): Promise<void> {
  const before = await db.query.recurringDocumentRequests.findFirst({
    where: and(
      eq(recurringDocumentRequests.tenantId, tenantId),
      eq(recurringDocumentRequests.id, id),
    ),
  });
  if (!before) throw AppError.notFound('Recurring document request not found');
  // Hard delete. Issued document_requests keep their history — the
  // recurring_id FK is ON DELETE SET NULL — and open ones stay pending
  // so the contact's outstanding asks aren't silently dropped.
  await db
    .delete(recurringDocumentRequests)
    .where(eq(recurringDocumentRequests.id, id));
  await auditLog(tenantId, 'delete', 'recurring_document_request', id, before, null, bookkeeperUserId);
}

// "Send now" — issue the current-period request immediately, regardless
// of next_issue_at or the active flag (an explicit operator action
// shouldn't be blocked by a paused schedule). The schedule itself is
// untouched: when the scheduled issuance for this period later fires,
// the (recurring_id, period_label) unique index makes it a no-op insert
// and the rule advances as usual. The route decides what to send based
// on the outcome: opener for a fresh row, forced nudge when this
// period's request already exists and is still pending.
// One-off request: a single document_requests row with no standing rule
// (recurring_id NULL). The caller sends the opener right after. The
// per-request settings a rule would carry — staff to notify on upload and
// statement routing — are stored on the row (migration 0193). Due date is
// a calendar date, stored as the end of that day (UTC) so the request is
// not "past due" until the day is over.
export async function createOneOffRequest(
  tenantId: string,
  bookkeeperUserId: string,
  input: OneOffDocRequestCreateInput,
  now: Date = new Date(),
  /** The company the request is for. The app's own form does not say, and stores none. */
  opts: { companyId?: string } = {},
): Promise<{ id: string }> {
  await assertContactInTenant(tenantId, input.contactId, 'a request');
  const notifyUserIds = await assertNotifyUsersInTenant(tenantId, input.notifyUserIds ?? []);

  const isStatement = input.documentType === 'bank_statement' || input.documentType === 'cc_statement';
  const routing = isStatement
    ? input.statementRouting ?? (input.bankConnectionId ? 'auto_import' : 'inbox')
    : null;
  let bankConnectionId: string | null = null;
  if (routing === 'auto_import') {
    if (!input.bankConnectionId) throw AppError.badRequest('Pick the bank connection to import the statement into');
    const conn = await db.query.bankConnections.findFirst({
      where: and(eq(bankConnections.tenantId, tenantId), eq(bankConnections.id, input.bankConnectionId)),
    });
    if (!conn) throw AppError.badRequest('Bank connection not found');
    bankConnectionId = conn.id;
  }

  const dueDate = input.dueDate ? new Date(`${input.dueDate}T23:59:59.000Z`) : null;
  if (dueDate && Number.isNaN(dueDate.getTime())) throw AppError.badRequest('Invalid due date');

  const [row] = await db
    .insert(documentRequests)
    .values({
      tenantId,
      companyId: opts.companyId ?? null,
      recurringId: null,
      contactId: input.contactId,
      documentType: input.documentType,
      description: input.description,
      periodLabel: input.periodLabel,
      requestedAt: now,
      dueDate,
      status: 'pending',
      reminderChannel: input.reminderChannel ?? 'email',
      notifyUserIds,
      statementRouting: routing,
      bankConnectionId,
    })
    .returning({ id: documentRequests.id });
  if (!row) throw AppError.internal('Failed to create the document request');

  await auditLog(tenantId, 'create', 'document_request', row.id, null, { ...input, via: 'one_off' }, bookkeeperUserId);
  return { id: row.id };
}

export async function issueNow(
  tenantId: string,
  bookkeeperUserId: string,
  ruleId: string,
  now: Date = new Date(),
): Promise<
  | { outcome: 'issued'; requestId: string; periodLabel: string }
  | { outcome: 'already_pending'; requestId: string; periodLabel: string; createdAt: string }
  | { outcome: 'already_closed'; requestId: string; periodLabel: string; status: string }
> {
  const rule = await db.query.recurringDocumentRequests.findFirst({
    where: and(
      eq(recurringDocumentRequests.tenantId, tenantId),
      eq(recurringDocumentRequests.id, ruleId),
    ),
  });
  if (!rule) throw AppError.notFound('Recurring document request not found');

  const period = periodLabelForRule(rule, now);
  const dueDate = new Date(now.getTime() + rule.dueDaysAfterIssue * 24 * 60 * 60 * 1000);

  const inserted = await db
    .insert(documentRequests)
    .values({
      tenantId: rule.tenantId,
      companyId: rule.companyId,
      recurringId: rule.id,
      contactId: rule.contactId,
      documentType: rule.documentType,
      description: rule.description,
      periodLabel: period,
      requestedAt: now,
      dueDate,
      status: 'pending',
      reminderChannel: rule.reminderChannel ?? 'email',
    })
    .onConflictDoNothing({
      target: [documentRequests.recurringId, documentRequests.periodLabel],
      // uq_doc_req_recurring_period is a PARTIAL unique index; without
      // the matching predicate Postgres cannot infer the arbiter and the
      // INSERT dies with 42P10 on every call, conflict or not.
      where: sql`${documentRequests.recurringId} IS NOT NULL`,
    })
    .returning({ id: documentRequests.id });

  const createdId = inserted[0]?.id;
  if (createdId) {
    await db
      .update(recurringDocumentRequests)
      .set({ lastIssuedAt: now, updatedAt: new Date() })
      .where(eq(recurringDocumentRequests.id, rule.id));
    await auditLog(
      tenantId, 'create', 'document_request', createdId,
      null, { recurringId: rule.id, periodLabel: period, via: 'send_now' },
      bookkeeperUserId,
    );
    return { outcome: 'issued', requestId: createdId, periodLabel: period };
  }

  const existing = await db.query.documentRequests.findFirst({
    where: and(
      eq(documentRequests.recurringId, rule.id),
      eq(documentRequests.periodLabel, period),
    ),
  });
  if (!existing) throw AppError.badRequest('Could not issue the request — try again');
  if (existing.status === 'pending') {
    return {
      outcome: 'already_pending',
      requestId: existing.id,
      periodLabel: period,
      // createdAt, NOT requestedAt: the scheduler stamps requestedAt
      // with the SCHEDULED moment (hours/days old in the catch-up
      // case), so the route's "just issued?" race check must look at
      // when the row actually appeared.
      createdAt: existing.createdAt.toISOString(),
    };
  }
  return { outcome: 'already_closed', requestId: existing.id, periodLabel: period, status: existing.status };
}

/**
 * Rows of one company in a client file that holds several: stamped with it,
 * or stamped with none and addressed to a contact of that company and of no
 * other. When the contact has more companies nothing says which one it is for.
 */
function inCompany(
  table: typeof documentRequests | typeof recurringDocumentRequests, companyId: string,
): SQL {
  return sql`(${table.companyId} = ${companyId} OR (${table.companyId} IS NULL AND EXISTS (
    SELECT 1 FROM portal_contact_companies pcc WHERE pcc.contact_id = ${table.contactId} AND pcc.company_id = ${companyId})
    AND NOT EXISTS (
    SELECT 1 FROM portal_contact_companies pcc WHERE pcc.contact_id = ${table.contactId} AND pcc.company_id <> ${companyId})))`;
}

export async function listRules(
  tenantId: string,
  /** Only this company's rules (see inCompany). Omitted = the whole client file. */
  companyId?: string,
): Promise<RecurringDocRequestSummary[]> {
  const rows = await db
    .select({
      r: recurringDocumentRequests,
      contactEmail: portalContacts.email,
      contactFirstName: portalContacts.firstName,
      contactLastName: portalContacts.lastName,
    })
    .from(recurringDocumentRequests)
    .innerJoin(portalContacts, eq(recurringDocumentRequests.contactId, portalContacts.id))
    .where(and(
      eq(recurringDocumentRequests.tenantId, tenantId),
      ...(companyId ? [inCompany(recurringDocumentRequests, companyId)] : []),
    ))
    .orderBy(asc(recurringDocumentRequests.nextIssueAt));

  if (rows.length === 0) return [];

  // Outstanding-count rollup — one query, grouped by recurring_id.
  const ruleIds = rows.map((r) => r.r.id);
  const outstandingRows = await db
    .select({
      recurringId: documentRequests.recurringId,
      n: sql<number>`COUNT(*)::int`,
    })
    .from(documentRequests)
    .where(
      and(
        inArray(documentRequests.recurringId, ruleIds),
        eq(documentRequests.status, 'pending'),
      ),
    )
    .groupBy(documentRequests.recurringId);
  const outstandingByRule = new Map<string, number>();
  for (const o of outstandingRows) {
    if (o.recurringId) outstandingByRule.set(o.recurringId, Number(o.n));
  }

  return rows.map(({ r, contactEmail, contactFirstName, contactLastName }) => ({
    id: r.id,
    tenantId: r.tenantId,
    companyId: r.companyId,
    contactId: r.contactId,
    contactEmail,
    contactName: [contactFirstName, contactLastName].filter(Boolean).join(' ') || null,
    documentType: r.documentType as RecurringDocRequestSummary['documentType'],
    description: r.description,
    cadenceKind: (r.cadenceKind ?? 'frequency') as RecurringDocRequestSummary['cadenceKind'],
    frequency: r.frequency as RecurringFrequency,
    intervalValue: r.intervalValue,
    dayOfMonth: r.dayOfMonth,
    cronExpression: r.cronExpression ?? null,
    cronTimezone: r.cronTimezone ?? null,
    nextIssueAt: r.nextIssueAt.toISOString(),
    lastIssuedAt: r.lastIssuedAt ? r.lastIssuedAt.toISOString() : null,
    dueDaysAfterIssue: r.dueDaysAfterIssue,
    cadenceDays: Array.isArray(r.cadenceDays) ? (r.cadenceDays as number[]) : [3, 7, 14],
    active: r.active,
    endsAt: r.endsAt ? r.endsAt.toISOString() : null,
    bankConnectionId: r.bankConnectionId ?? null,
    statementRouting: (r.statementRouting ?? 'inbox') as RecurringDocRequestSummary['statementRouting'],
    reminderChannel: (r.reminderChannel ?? 'email') as RecurringDocRequestSummary['reminderChannel'],
    notifyUserIds: notifyIdsOf(r),
    outstandingCount: outstandingByRule.get(r.id) ?? 0,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

// Preview helper for the create-form — given a hypothetical rule
// payload, return the next N issuance dates so the operator can
// sanity-check the schedule before saving. Handles both frequency
// and cron cadence kinds.
export function previewNext(
  cadenceKind: 'frequency' | 'cron',
  frequency: RecurringFrequency,
  intervalValue: number,
  dayOfMonth: number | null,
  cronExpression: string | null,
  cronTimezone: string | null,
  startAt?: Date,
  count = 3,
): string[] {
  const out: string[] = [];
  if (cadenceKind === 'cron') {
    if (!cronExpression) return [];
    const v = isValidCronExpression(cronExpression, cronTimezone ?? undefined);
    if (!v.ok) return [];
    let when = startAt ?? new Date();
    for (let i = 0; i < count; i++) {
      when = cronNext(cronExpression, cronTimezone, when);
      out.push(when.toISOString());
    }
    return out;
  }
  let when = computeFirstIssueAt(new Date(), frequency, intervalValue, dayOfMonth, startAt);
  for (let i = 0; i < count; i++) {
    out.push(when.toISOString());
    when = computeNextIssueAt(when, frequency, intervalValue, dayOfMonth);
  }
  return out;
}

// ── issuance ────────────────────────────────────────────────────

// Insert a single document_requests row for the given rule and
// advance its next_issue_at. Idempotent: the unique index on
// (recurring_id, period_label) means a racing second call returns
// the existing row without double-inserting.
//
// Returns { row, created } so the scheduler can decide whether to
// send the opening email (only on create).
export async function issueOne(
  ruleId: string,
  now: Date = new Date(),
): Promise<{ rowId: string; created: boolean; periodLabel: string } | null> {
  const rule = await db.query.recurringDocumentRequests.findFirst({
    where: eq(recurringDocumentRequests.id, ruleId),
  });
  if (!rule) return null;
  if (!rule.active) return null;
  if (rule.endsAt && rule.endsAt.getTime() <= now.getTime()) return null;

  const issuedAt = rule.nextIssueAt;
  const period = periodLabelForRule(rule, issuedAt);
  const dueDate = new Date(issuedAt.getTime() + rule.dueDaysAfterIssue * 24 * 60 * 60 * 1000);

  // Insert with ON CONFLICT DO NOTHING on the (recurring_id, period_label)
  // unique index. If we return zero rows, another worker beat us to this
  // period — read the existing row and return created=false.
  const inserted = await db
    .insert(documentRequests)
    .values({
      tenantId: rule.tenantId,
      companyId: rule.companyId,
      recurringId: rule.id,
      contactId: rule.contactId,
      documentType: rule.documentType,
      description: rule.description,
      periodLabel: period,
      requestedAt: issuedAt,
      dueDate,
      status: 'pending',
      reminderChannel: rule.reminderChannel ?? 'email',
    })
    .onConflictDoNothing({
      target: [documentRequests.recurringId, documentRequests.periodLabel],
      // uq_doc_req_recurring_period is a PARTIAL unique index; without
      // the matching predicate Postgres cannot infer the arbiter and the
      // INSERT dies with 42P10 on every call, conflict or not.
      where: sql`${documentRequests.recurringId} IS NOT NULL`,
    })
    .returning({ id: documentRequests.id });

  let rowId = inserted[0]?.id;
  let created = inserted.length > 0;
  if (!rowId) {
    const existing = await db.query.documentRequests.findFirst({
      where: and(
        eq(documentRequests.recurringId, rule.id),
        eq(documentRequests.periodLabel, period),
      ),
    });
    if (!existing) return null; // shouldn't happen, but be defensive
    rowId = existing.id;
    created = false;
  }

  // Advance the rule. Conditional UPDATE keeps the math idempotent —
  // only advance if next_issue_at is still the value we observed.
  const nextIssueAt = rule.cadenceKind === 'cron' && rule.cronExpression
    ? cronNext(rule.cronExpression, rule.cronTimezone, issuedAt)
    : computeNextIssueAt(
        issuedAt,
        rule.frequency as RecurringFrequency,
        rule.intervalValue,
        rule.dayOfMonth ?? null,
      );
  await db
    .update(recurringDocumentRequests)
    .set({
      nextIssueAt,
      lastIssuedAt: issuedAt,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(recurringDocumentRequests.id, rule.id),
        eq(recurringDocumentRequests.nextIssueAt, issuedAt),
      ),
    );

  return { rowId, created, periodLabel: period };
}

// Pick all rules that are ready to fire. Used by the scheduler tick.
export async function findDueRules(now: Date = new Date()): Promise<{ id: string; tenantId: string }[]> {
  const rows = await db
    .select({ id: recurringDocumentRequests.id, tenantId: recurringDocumentRequests.tenantId })
    .from(recurringDocumentRequests)
    .where(
      and(
        eq(recurringDocumentRequests.active, true),
        lte(recurringDocumentRequests.nextIssueAt, now),
        sql`(${recurringDocumentRequests.endsAt} IS NULL OR ${recurringDocumentRequests.endsAt} > ${now})`,
      ),
    );
  return rows;
}

// ── document_requests grid + actions ────────────────────────────

// Column sort for the issued-requests grid. With no sortBy the grid keeps
// its inbox order: unread submissions first, then newest request. Any
// explicit sort still breaks ties on requestedAt DESC, id so pages are stable.
function docRequestOrder(filters: DocumentRequestListFilters): SQL[] {
  const tail = [sql`${documentRequests.requestedAt} DESC`, sql`${documentRequests.id} DESC`];
  if (!filters.sortBy) {
    return [
      sql`(${documentRequests.status} = 'submitted' AND ${documentRequests.reviewedAt} IS NULL) DESC`,
      ...tail,
    ];
  }
  const dir = (filters.sortDir ?? 'asc') === 'asc' ? sql`ASC` : sql`DESC`;
  const expr = (() => {
    switch (filters.sortBy) {
      case 'contact': return sql`LOWER(COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ${portalContacts.firstName}, ${portalContacts.lastName})), ''), ${portalContacts.email}))`;
      case 'document': return sql`LOWER(${documentRequests.documentType} || ' ' || ${documentRequests.description})`;
      case 'period': return sql`LOWER(${documentRequests.periodLabel})`;
      case 'dueDate': return sql`${documentRequests.dueDate}`;
      case 'status': return sql`${documentRequests.status}`;
      case 'requestedAt':
      default: return sql`${documentRequests.requestedAt}`;
    }
  })();
  return [sql`${expr} ${dir} NULLS LAST`, ...tail];
}

export async function listOpenRequests(
  tenantId: string,
  filters: DocumentRequestListFilters,
  /** `companyId`: only this company's requests (see inCompany). `requestId`: only this one. */
  scope: { companyId?: string; requestId?: string } = {},
): Promise<{ items: DocumentRequestSummary[]; total: number }> {
  const conditions: SQL<unknown>[] = [eq(documentRequests.tenantId, tenantId)];
  if (scope.companyId) conditions.push(inCompany(documentRequests, scope.companyId));
  if (scope.requestId) conditions.push(eq(documentRequests.id, scope.requestId));
  if (filters.status) conditions.push(eq(documentRequests.status, filters.status));
  if (filters.contactId) conditions.push(eq(documentRequests.contactId, filters.contactId));
  if (filters.recurringId) conditions.push(eq(documentRequests.recurringId, filters.recurringId));
  if (filters.overdue) {
    conditions.push(eq(documentRequests.status, 'pending'));
    conditions.push(sql`${documentRequests.dueDate} IS NOT NULL AND ${documentRequests.dueDate} < NOW()`);
  }
  if (filters.unread) {
    conditions.push(eq(documentRequests.status, 'submitted'));
    conditions.push(isNull(documentRequests.reviewedAt));
  }
  const where = conditions.length === 1 ? conditions[0]! : and(...conditions)!;

  const totalRow = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(documentRequests)
    .where(where);
  const total = Number(totalRow[0]?.n ?? 0);

  const rows = await db
    .select({
      d: documentRequests,
      contactEmail: portalContacts.email,
      contactFirstName: portalContacts.firstName,
      contactLastName: portalContacts.lastName,
      submittedFilename: portalReceipts.filename,
    })
    .from(documentRequests)
    .innerJoin(portalContacts, eq(documentRequests.contactId, portalContacts.id))
    .leftJoin(portalReceipts, eq(portalReceipts.id, documentRequests.submittedReceiptId))
    .where(where)
    // Unread submissions float to the top of whatever filter is active so
    // a staffer opening the grid sees what the client just sent first —
    // unless the staffer sorted a column explicitly (docRequestOrder).
    .orderBy(...docRequestOrder(filters))
    .limit(filters.limit)
    .offset(filters.offset);

  if (rows.length === 0) return { items: [], total };

  // Pull per-request reminder-send aggregates in one query.
  const reqIds = rows.map((r) => r.d.id);
  const sendsAgg = await db
    .select({
      // We piggyback on reminder_sends.questionId to carry the
      // document_request id for doc_request triggers — defined in
      // the scan branch (portal-reminders.service.ts). The column
      // name stays "questionId" because the table predates this
      // feature; semantically it's "trigger entity id".
      docRequestId: reminderSends.questionId,
      sendCount: sql<number>`COUNT(*)::int`,
      // Raw MAX() aggregates come back from the pg driver as strings, not
      // Date objects (unlike typed timestamp columns) — type them honestly.
      lastSentAt: sql<string | null>`MAX(${reminderSends.sentAt})`,
      lastOpenedAt: sql<string | null>`MAX(${reminderSends.openedAt})`,
      lastClickedAt: sql<string | null>`MAX(${reminderSends.clickedAt})`,
    })
    .from(reminderSends)
    .where(
      and(
        eq(reminderSends.tenantId, tenantId),
        inArray(reminderSends.questionId, reqIds),
      ),
    )
    .groupBy(reminderSends.questionId);

  type SendAgg = { sendCount: number; lastSentAt: string | null; lastOpenedAt: string | null; lastClickedAt: string | null };
  const sendsById = new Map<string, SendAgg>();
  for (const s of sendsAgg) {
    if (s.docRequestId) {
      sendsById.set(s.docRequestId, {
        sendCount: Number(s.sendCount),
        lastSentAt: s.lastSentAt,
        lastOpenedAt: s.lastOpenedAt,
        lastClickedAt: s.lastClickedAt,
      });
    }
  }

  const filesById = await filesForRequests(tenantId, reqIds);
  const items: DocumentRequestSummary[] = rows.map(({ d, contactEmail, contactFirstName, contactLastName, submittedFilename }) => {
    const agg = sendsById.get(d.id);
    return {
      id: d.id,
      tenantId: d.tenantId,
      companyId: d.companyId,
      recurringId: d.recurringId,
      contactId: d.contactId,
      contactEmail,
      contactName: [contactFirstName, contactLastName].filter(Boolean).join(' ') || null,
      documentType: d.documentType as DocumentRequestSummary['documentType'],
      description: d.description,
      periodLabel: d.periodLabel,
      requestedAt: d.requestedAt.toISOString(),
      dueDate: d.dueDate ? d.dueDate.toISOString() : null,
      status: d.status as DocRequestStatus,
      submittedAt: d.submittedAt ? d.submittedAt.toISOString() : null,
      submittedReceiptId: d.submittedReceiptId,
      submittedFilename: submittedFilename ?? null,
      files: filesById.get(d.id) ?? [],
      reviewedAt: d.reviewedAt ? d.reviewedAt.toISOString() : null,
      unread: d.status === 'submitted' && !d.reviewedAt,
      // new Date() normalizes the pg timestamp string (or a Date) to ISO;
      // guarded on truthiness so null aggregates stay null.
      lastRemindedAt: agg?.lastSentAt ? new Date(agg.lastSentAt).toISOString() : null,
      lastOpenedAt: agg?.lastOpenedAt ? new Date(agg.lastOpenedAt).toISOString() : null,
      lastClickedAt: agg?.lastClickedAt ? new Date(agg.lastClickedAt).toISOString() : null,
      reminderSendCount: agg?.sendCount ?? 0,
    };
  });

  return { items, total };
}

export async function listSendsForRequest(
  tenantId: string,
  documentRequestId: string,
): Promise<Array<typeof reminderSends.$inferSelect>> {
  // Tenant-scope check before listing the audit trail.
  const req = await db.query.documentRequests.findFirst({
    where: and(
      eq(documentRequests.tenantId, tenantId),
      eq(documentRequests.id, documentRequestId),
    ),
  });
  if (!req) throw AppError.notFound('Document request not found');
  return db
    .select()
    .from(reminderSends)
    .where(
      and(
        eq(reminderSends.tenantId, tenantId),
        eq(reminderSends.questionId, documentRequestId),
      ),
    )
    .orderBy(desc(reminderSends.sentAt));
}

export async function markReceivedManually(
  tenantId: string,
  bookkeeperUserId: string,
  documentRequestId: string,
): Promise<void> {
  const before = await db.query.documentRequests.findFirst({
    where: and(
      eq(documentRequests.tenantId, tenantId),
      eq(documentRequests.id, documentRequestId),
    ),
  });
  if (!before) throw AppError.notFound('Document request not found');
  if (before.status !== 'pending') {
    throw AppError.conflict(`Document request is already ${before.status}`);
  }
  // Closed by hand by a staffer — there is no client upload to look at,
  // so it is reviewed the moment it is received.
  const now = new Date();
  await db
    .update(documentRequests)
    .set({ status: 'submitted', submittedAt: now, reviewedAt: now, reviewedBy: bookkeeperUserId, updatedAt: now })
    .where(eq(documentRequests.id, documentRequestId));
  await auditLog(
    tenantId,
    'update',
    'document_request',
    documentRequestId,
    { status: before.status },
    { status: 'submitted', source: 'manual' },
    bookkeeperUserId,
  );
}

// Staff acknowledgement of a client submission. Idempotent.
export async function markReviewed(
  tenantId: string,
  bookkeeperUserId: string,
  documentRequestId: string,
): Promise<void> {
  const before = await db.query.documentRequests.findFirst({
    where: and(
      eq(documentRequests.tenantId, tenantId),
      eq(documentRequests.id, documentRequestId),
    ),
  });
  if (!before) throw AppError.notFound('Document request not found');
  if (before.status !== 'submitted') {
    throw AppError.conflict('Only submitted requests can be marked reviewed');
  }
  if (before.reviewedAt) return;
  const now = new Date();
  await db
    .update(documentRequests)
    .set({ reviewedAt: now, reviewedBy: bookkeeperUserId, updatedAt: now })
    .where(eq(documentRequests.id, documentRequestId));
  await auditLog(
    tenantId,
    'update',
    'document_request',
    documentRequestId,
    { reviewedAt: null },
    { reviewedAt: now.toISOString() },
    bookkeeperUserId,
  );
}

// "Mark all reviewed" — clears every unread submission for the tenant
// (optionally one contact). Returns how many rows it touched.
export async function markAllReviewed(
  tenantId: string,
  bookkeeperUserId: string,
  contactId?: string,
): Promise<number> {
  const now = new Date();
  const conditions: SQL<unknown>[] = [
    eq(documentRequests.tenantId, tenantId),
    eq(documentRequests.status, 'submitted'),
    isNull(documentRequests.reviewedAt),
  ];
  if (contactId) conditions.push(eq(documentRequests.contactId, contactId));
  const updated = await db
    .update(documentRequests)
    .set({ reviewedAt: now, reviewedBy: bookkeeperUserId, updatedAt: now })
    .where(and(...conditions))
    .returning({ id: documentRequests.id });
  if (updated.length > 0) {
    await auditLog(
      tenantId,
      'update',
      'document_request',
      null,
      null,
      { action: 'mark_all_reviewed', count: updated.length, contactId: contactId ?? null, ids: updated.map((u) => u.id) },
      bookkeeperUserId,
    );
  }
  return updated.length;
}

export async function cancelRequest(
  tenantId: string,
  bookkeeperUserId: string,
  documentRequestId: string,
): Promise<void> {
  const before = await db.query.documentRequests.findFirst({
    where: and(
      eq(documentRequests.tenantId, tenantId),
      eq(documentRequests.id, documentRequestId),
    ),
  });
  if (!before) throw AppError.notFound('Document request not found');
  if (before.status !== 'pending') {
    throw AppError.conflict(`Document request is already ${before.status}`);
  }
  await db
    .update(documentRequests)
    .set({ status: 'cancelled', updatedAt: new Date() })
    .where(eq(documentRequests.id, documentRequestId));
  await auditLog(
    tenantId,
    'update',
    'document_request',
    documentRequestId,
    { status: before.status },
    { status: 'cancelled' },
    bookkeeperUserId,
  );
}

// Mark a request fulfilled by an uploaded receipt. Called from
// portal-receipts.service.ts when the upload form passed a
// documentRequestId. Idempotent — already-submitted rows are a no-op.
//
// Every fulfilment by upload is a NEW client submission, so the staff
// acknowledgement (reviewed_at) is cleared — a second file sent after a
// staffer reviewed the first must show up as unread again. When a
// staffer's own action closes the request (manual statement routing),
// pass `reviewedBy` and it is stamped reviewed immediately instead.
export async function markFulfilledByReceipt(
  tenantId: string,
  documentRequestId: string,
  receiptId: string,
  opts: { reviewedBy?: string } = {},
): Promise<void> {
  const before = await db.query.documentRequests.findFirst({
    where: and(
      eq(documentRequests.tenantId, tenantId),
      eq(documentRequests.id, documentRequestId),
    ),
  });
  if (!before) throw AppError.notFound('Document request not found');
  if (before.status === 'submitted' && before.submittedReceiptId === receiptId) return;
  const now = new Date();
  await db
    .update(documentRequests)
    .set({
      status: 'submitted',
      submittedAt: now,
      submittedReceiptId: receiptId,
      reviewedAt: opts.reviewedBy ? now : null,
      reviewedBy: opts.reviewedBy ?? null,
      updatedAt: now,
    })
    .where(eq(documentRequests.id, documentRequestId));
  await auditLog(
    tenantId,
    'update',
    'document_request',
    documentRequestId,
    { status: before.status },
    { status: 'submitted', source: 'portal_upload', receiptId },
  );
}

// KPI rollups for the RemindersPage tile row.
export async function dashboardCounts(tenantId: string, companyId?: string): Promise<{
  openRequests: number;
  overdue: number;
  unreadSubmissions: number;
  avgFulfilDays: number | null;
}> {
  const mine = and(eq(documentRequests.tenantId, tenantId), ...(companyId ? [inCompany(documentRequests, companyId)] : []));
  const open = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(documentRequests)
    .where(and(mine, eq(documentRequests.status, 'pending')));
  const overdue = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(documentRequests)
    .where(
      and(
        mine,
        eq(documentRequests.status, 'pending'),
        sql`${documentRequests.dueDate} IS NOT NULL AND ${documentRequests.dueDate} < NOW()`,
      ),
    );
  const fulfil = await db
    .select({
      avgDays: sql<number | null>`AVG(EXTRACT(EPOCH FROM (${documentRequests.submittedAt} - ${documentRequests.requestedAt})) / 86400)`,
    })
    .from(documentRequests)
    .where(
      and(
        mine,
        eq(documentRequests.status, 'submitted'),
        sql`${documentRequests.submittedAt} >= NOW() - INTERVAL '30 days'`,
      ),
    );
  const unread = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(documentRequests)
    .where(
      and(
        mine,
        eq(documentRequests.status, 'submitted'),
        isNull(documentRequests.reviewedAt),
      ),
    );
  const avg = fulfil[0]?.avgDays;
  return {
    openRequests: Number(open[0]?.n ?? 0),
    overdue: Number(overdue[0]?.n ?? 0),
    unreadSubmissions: Number(unread[0]?.n ?? 0),
    avgFulfilDays: avg === null || avg === undefined ? null : Number(avg),
  };
}

/**
 * The bank connections a statement rule or receipt can be routed to, with
 * the account behind each. `companyId`: that company's and unstamped ones.
 */
export async function listBankConnections(tenantId: string, companyId?: string) {
  return db
    .select({
      id: bankConnections.id,
      institutionName: bankConnections.institutionName,
      mask: bankConnections.mask,
      companyId: bankConnections.companyId,
      accountName: accounts.name,
      accountNumber: accounts.accountNumber,
      accountType: accounts.accountType,
      provider: bankConnections.provider,
      syncStatus: bankConnections.syncStatus,
      lastSyncAt: bankConnections.lastSyncAt,
      hasError: sql<boolean>`${bankConnections.errorMessage} IS NOT NULL`,
    })
    .from(bankConnections)
    .leftJoin(accounts, and(eq(accounts.id, bankConnections.accountId), eq(accounts.tenantId, bankConnections.tenantId)))
    .where(and(
      eq(bankConnections.tenantId, tenantId),
      ...(companyId ? [sql`(${bankConnections.companyId} IS NULL OR ${bankConnections.companyId} = ${companyId})`] : []),
    ))
    .orderBy(asc(accounts.accountNumber), asc(accounts.name));
}

// Used by the portal-side dashboard panel — every pending request
// for a contact across companies. Filtered by tenant so a portal
// session can't read another firm's queue.
/** Files sent against each request (portal_receipts.document_request_id), oldest first. */
export async function filesForRequests(tenantId: string, requestIds: string[]): Promise<Map<string, DocRequestFile[]>> {
  const out = new Map<string, DocRequestFile[]>();
  if (requestIds.length === 0) return out;
  const rows = await db
    .select({
      id: portalReceipts.id,
      requestId: portalReceipts.documentRequestId,
      filename: portalReceipts.filename,
      mimeType: portalReceipts.mimeType,
      capturedAt: portalReceipts.capturedAt,
    })
    .from(portalReceipts)
    .where(and(eq(portalReceipts.tenantId, tenantId), inArray(portalReceipts.documentRequestId, requestIds)))
    .orderBy(asc(portalReceipts.capturedAt));
  for (const r of rows) {
    if (!r.requestId) continue;
    const list = out.get(r.requestId) ?? [];
    list.push({ receiptId: r.id, filename: r.filename, mimeType: r.mimeType, uploadedAt: r.capturedAt.toISOString() });
    out.set(r.requestId, list);
  }
  return out;
}

export async function listForPortalContact(
  tenantId: string,
  contactId: string,
  /** Restrict to one company (Vibe PM peer requests). */
  companyId?: string,
): Promise<DocumentRequestSummary[]> {
  const rows = await db
    .select({
      d: documentRequests,
      contactEmail: portalContacts.email,
      contactFirstName: portalContacts.firstName,
      contactLastName: portalContacts.lastName,
    })
    .from(documentRequests)
    .innerJoin(portalContacts, eq(documentRequests.contactId, portalContacts.id))
    .where(
      and(
        eq(documentRequests.tenantId, tenantId),
        eq(documentRequests.contactId, contactId),
        eq(documentRequests.status, 'pending'),
        ...(companyId ? [eq(documentRequests.companyId, companyId)] : []),
      ),
    )
    .orderBy(asc(documentRequests.requestedAt));

  const filesById = await filesForRequests(tenantId, rows.map((r) => r.d.id));
  return rows.map(({ d, contactEmail, contactFirstName, contactLastName }) => ({
    id: d.id,
    tenantId: d.tenantId,
    companyId: d.companyId,
    recurringId: d.recurringId,
    contactId: d.contactId,
    contactEmail,
    contactName: [contactFirstName, contactLastName].filter(Boolean).join(' ') || null,
    documentType: d.documentType as DocumentRequestSummary['documentType'],
    description: d.description,
    periodLabel: d.periodLabel,
    requestedAt: d.requestedAt.toISOString(),
    dueDate: d.dueDate ? d.dueDate.toISOString() : null,
    status: d.status as DocRequestStatus,
    submittedAt: d.submittedAt ? d.submittedAt.toISOString() : null,
    submittedReceiptId: d.submittedReceiptId,
    submittedFilename: null,
    files: filesById.get(d.id) ?? [],
    reviewedAt: d.reviewedAt ? d.reviewedAt.toISOString() : null,
    unread: d.status === 'submitted' && !d.reviewedAt,
    lastRemindedAt: null,
    lastOpenedAt: null,
    lastClickedAt: null,
    reminderSendCount: 0,
  }));
}

/**
 * Portal "I'm done": the contact has uploaded every file for this request.
 * Marks it submitted (pointing at the latest file) and sends staff ONE email
 * listing all the files. Only the contact the request was issued to, only
 * while pending, and only once at least one file is on it.
 */
export async function completeByContact(
  tenantId: string,
  contactId: string,
  documentRequestId: string,
  companyId?: string,
): Promise<{ fileCount: number }> {
  const req = await db.query.documentRequests.findFirst({
    where: and(
      eq(documentRequests.tenantId, tenantId),
      eq(documentRequests.id, documentRequestId),
      eq(documentRequests.contactId, contactId),
      ...(companyId ? [eq(documentRequests.companyId, companyId)] : []),
    ),
  });
  if (!req) throw AppError.notFound('Document request not found');
  if (req.status !== 'pending') {
    throw AppError.conflict('This request is already complete.', 'DOC_REQUEST_NOT_PENDING');
  }
  const files = (await filesForRequests(tenantId, [req.id])).get(req.id) ?? [];
  if (files.length === 0) throw AppError.badRequest('Upload at least one file first.');
  const latest = files[files.length - 1]!;
  const now = new Date();
  await db.update(documentRequests)
    .set({ status: 'submitted', submittedAt: now, submittedReceiptId: latest.receiptId, reviewedAt: null, reviewedBy: null, updatedAt: now })
    .where(and(eq(documentRequests.id, req.id), eq(documentRequests.status, 'pending')));
  await auditLog(tenantId, 'update', 'document_request', req.id,
    { status: 'pending' }, { status: 'submitted', source: 'portal_done', fileCount: files.length });
  void notifyStaffOfSubmission(tenantId, req.id, latest.receiptId);
  return { fileCount: files.length };
}

// Used by ContactDetailPage's Documents panel — open + recently-
// fulfilled (last 90d) document_requests for the contact.
export async function listForContactDetail(
  tenantId: string,
  contactId: string,
): Promise<DocumentRequestSummary[]> {
  const rows = await db
    .select({ d: documentRequests })
    .from(documentRequests)
    .where(
      and(
        eq(documentRequests.tenantId, tenantId),
        eq(documentRequests.contactId, contactId),
        sql`(${documentRequests.status} IN ('pending') OR ${documentRequests.submittedAt} >= NOW() - INTERVAL '90 days')`,
      ),
    )
    .orderBy(desc(documentRequests.requestedAt));
  // Kept light — no aggregates here; the per-contact panel doesn't
  // need them and the document-requests grid carries the fully-
  // joined view.
  return rows.map(({ d }) => ({
    id: d.id,
    tenantId: d.tenantId,
    companyId: d.companyId,
    recurringId: d.recurringId,
    contactId: d.contactId,
    contactEmail: '',
    contactName: null,
    documentType: d.documentType as DocumentRequestSummary['documentType'],
    description: d.description,
    periodLabel: d.periodLabel,
    requestedAt: d.requestedAt.toISOString(),
    dueDate: d.dueDate ? d.dueDate.toISOString() : null,
    status: d.status as DocRequestStatus,
    submittedAt: d.submittedAt ? d.submittedAt.toISOString() : null,
    submittedReceiptId: d.submittedReceiptId,
    submittedFilename: null,
    reviewedAt: d.reviewedAt ? d.reviewedAt.toISOString() : null,
    unread: d.status === 'submitted' && !d.reviewedAt,
    lastRemindedAt: null,
    lastOpenedAt: null,
    lastClickedAt: null,
    reminderSendCount: 0,
  }));
}


// ── staff notification on client submission ──────────────────────

// Email the rule's notify list that the contact uploaded against one of
// its requests. Called from the portal upload path (portal-receipts
// service) for EVERY portal upload that names a document request —
// including uploads that land in 'awaits_routing' and leave the request
// pending, because from the client's side the document was sent.
// Best-effort by contract: never throws (an SMTP outage must not fail
// the client's upload), logs + audits what it did.
export async function notifyStaffOfSubmission(
  tenantId: string,
  documentRequestId: string,
  receiptId: string,
): Promise<{ sent: number; skipped: string | null }> {
  const log = (event: string, extra: Record<string, unknown> = {}) => {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      level: event === 'error' ? 'warn' : 'info',
      component: 'doc-request-staff-notify',
      event,
      tenantId,
      documentRequestId,
      receiptId,
      ...extra,
    }));
  };
  try {
    const row = await db
      .select({
        d: documentRequests,
        contactEmail: portalContacts.email,
        contactFirstName: portalContacts.firstName,
        contactLastName: portalContacts.lastName,
        notifyUserIds: recurringDocumentRequests.notifyUserIds,
        ownNotifyUserIds: documentRequests.notifyUserIds,
      })
      .from(documentRequests)
      .innerJoin(portalContacts, eq(documentRequests.contactId, portalContacts.id))
      .leftJoin(recurringDocumentRequests, eq(recurringDocumentRequests.id, documentRequests.recurringId))
      .where(and(eq(documentRequests.tenantId, tenantId), eq(documentRequests.id, documentRequestId)))
      .limit(1);
    const r = row[0];
    if (!r) return { sent: 0, skipped: 'not_found' };
    // Rule-issued rows follow their rule; a one-off carries its own list.
    const ids = notifyIdsOf({ notifyUserIds: r.d.recurringId ? r.notifyUserIds : r.ownNotifyUserIds });
    if (ids.length === 0) return { sent: 0, skipped: 'no_recipients' };
    if (!(await isSmtpConfigured())) {
      log('skipped', { reason: 'smtp_not_configured', recipients: ids.length });
      return { sent: 0, skipped: 'smtp_not_configured' };
    }

    // Re-check membership at send time: a user removed from the tenant
    // after the rule was saved must not keep receiving client filenames.
    const recipients = await db
      .select({ id: users.id, email: users.email, displayName: users.displayName })
      .from(users)
      .innerJoin(userTenantAccess, eq(userTenantAccess.userId, users.id))
      .where(
        and(
          eq(userTenantAccess.tenantId, tenantId),
          eq(userTenantAccess.isActive, true),
          inArray(users.id, ids),
          eq(users.isActive, true),
          sql`${users.userType} NOT IN ('client', 'agent')`,
        ),
      );
    if (recipients.length === 0) return { sent: 0, skipped: 'no_eligible_recipients' };

    const [tenant, company, receipt] = await Promise.all([
      db.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { name: true } }),
      r.d.companyId
        ? db.query.companies.findFirst({ where: eq(companies.id, r.d.companyId), columns: { businessName: true } })
        : Promise.resolve(undefined),
      db.query.portalReceipts.findFirst({ where: eq(portalReceipts.id, receiptId), columns: { filename: true } }),
    ]);
    const allFiles = (await filesForRequests(tenantId, [documentRequestId])).get(documentRequestId) ?? [];
    const contactName = [r.contactFirstName, r.contactLastName].filter(Boolean).join(' ') || r.contactEmail;
    const clientName = tenant?.name ?? 'a client';
    const docLabel = r.d.documentType.replace(/_/g, ' ');
    const subject = `${clientName}: ${contactName} sent ${docLabel} (${r.d.periodLabel})`;
    const lines = [
      `${contactName} uploaded a document through the client portal.`,
      '',
      `Client: ${clientName}${company?.businessName ? ` — ${company.businessName}` : ''}`,
      `Request: ${r.d.description}`,
      `Document type: ${docLabel}`,
      `Period: ${r.d.periodLabel}`,
      ...(allFiles.length > 1
        ? [`Files (${allFiles.length}):`, ...allFiles.map((f) => `  • ${f.filename ?? '(unnamed)'}`)]
        : [`File: ${receipt?.filename ?? allFiles[0]?.filename ?? '(unknown)'}`]),
      `Received: ${new Date().toLocaleString('en-US', { timeZone: 'UTC' })} UTC`,
      '',
      'Open Practice → Reminders → Open requests to review it and mark it reviewed.',
      'If you are signed in to a different client, switch to this client first.',
    ];
    const base = env.PUBLIC_URL.replace(/\/+$/, '');
    const url = `${base}/practice/reminders?tab=open&filter=unread`;

    let sent = 0;
    const sentTo: string[] = [];
    for (const u of recipients) {
      try {
        await sendActionEmail({
          to: u.email,
          subject,
          bodyText: lines.join('\n'),
          cta: { label: 'Review submission', url },
        });
        sent += 1;
        sentTo.push(u.id);
      } catch (e) {
        log('error', { userId: u.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    await auditLog(
      tenantId,
      'create',
      'document_request_notification',
      documentRequestId,
      null,
      { receiptId, recipients: recipients.map((u) => u.id), sent },
    );
    await recordStaffEmail({
      tenantId, kind: 'doc_request_submission', subject, recipientUserIds: sentTo,
      sourceEntityType: 'document_request', sourceEntityId: documentRequestId,
    });
    log('sent', { sent, recipients: recipients.length });
    return { sent, skipped: null };
  } catch (e) {
    log('error', { error: e instanceof Error ? e.message : String(e) });
    return { sent: 0, skipped: 'error' };
  }
}
