// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Practice > Close Review, over MCP. get_close_status is also the pattern
// for the other Practice families.
//
// Every route here has the same chain: requirePracticeAccess('CLOSE_REVIEW_V1')
// and requireResource('banking'), view for GET and full for the rest. The
// services find a finding by tenant only, so ownFindings() adds the company.
// Signing a close off, reopening anything, and the "Final review" task stay
// with a person in the app.

import { and, eq, inArray, sql } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
import { z } from 'zod';
import { FINDING_SEVERITIES, FINDING_STATUSES, closeReportFor, type Finding, type FindingStatus } from '@kis-books/shared';
import { db } from '../db/index.js';
import { findings, users } from '../db/schema/index.js';
import * as checklist from '../services/review-checks/close-checklist.service.js';
import { getClose } from '../services/review-checks/close.service.js';
import { getFindingAi } from '../services/review-checks/close-review-ai.service.js';
import * as findingsService from '../services/review-checks/findings.service.js';
import { listRuns, runOnDemand } from '../services/review-checks/orchestrator.service.js';
import * as checkRegistry from '../services/review-checks/registry.service.js';
import { assertCloseNotSigned, monthInput, monthRange } from './close-month.js';
import { getUserCompanies } from './context.js';
import { McpToolError, date, id, jsonArray, optInt, optText, practiceTool, practiceTwoStepTool, type ToolContext } from './registry.js';
import { untrusted } from './untrusted.js';

const Decimal = DecimalLib.default ?? DecimalLib;
const GATE = { resource: 'banking', flags: ['CLOSE_REVIEW_V1'] } as const;

// ─── Findings ───────────────────────────────────────────────────

type FindingRow = typeof findings.$inferSelect;

/** These findings, every one of them this company's; anything else is "not found". */
async function ownFindings(ctx: ToolContext, ids: readonly string[]): Promise<FindingRow[]> {
  const rows = await db.select().from(findings)
    .where(and(eq(findings.tenantId, ctx.tenantId), eq(findings.companyId, ctx.companyId), inArray(findings.id, [...ids])));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = ids.filter((x) => !byId.has(x));
  if (missing.length > 0) {
    throw new McpToolError('NOT_FOUND', `Finding not found in ${ctx.companyName}: ${missing.slice(0, 5).join(', ')}. Nothing was changed.`);
  }
  return ids.map((x) => byId.get(x)!);
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function amountOf(v: unknown): string | null {
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  try {
    const d = new Decimal(v);
    return d.isFinite() ? d.toFixed(2) : null;
  } catch {
    return null;
  }
}

/** Why the row was flagged. Holds payee names, memos and AI wording, so it is marked. */
function findingText(payload: Record<string, unknown> | null) {
  const parts = [str(payload?.['summary']), str(payload?.['reason']), str(payload?.['suggestion'])].filter((x) => x !== null);
  return untrusted(parts.join('\n'), 'review finding');
}

async function namesOf(ids: Array<string | null>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((x): x is string => x !== null))];
  if (wanted.length === 0) return new Map();
  const rows = await db.select({ id: users.id, name: users.displayName, email: users.email }).from(users).where(inArray(users.id, wanted));
  return new Map(rows.map((r) => [r.id, r.name || r.email]));
}

function showFinding(f: Finding, names: Map<string, string>) {
  const p = f.payload ?? {};
  return {
    id: f.id, check_key: f.checkKey, check: closeReportFor(f.checkKey).title, severity: f.severity, status: f.status,
    assigned_to: f.assignedTo ? names.get(f.assignedTo) ?? 'A former user' : null,
    transaction_id: f.transactionId, contact_id: f.vendorId,
    date: str(p['date']), amount: amountOf(p['amount']), payee: untrusted(str(p['vendorName']), 'contact name'),
    flagged_because: findingText(p),
    found_at: f.createdAt,
  };
}

/** The staff member a finding goes to: "me", or an email of someone who can work in this client. */
async function assignee(ctx: ToolContext, who: string): Promise<string> {
  if (who.trim().toLowerCase() === 'me') return ctx.userId;
  const refuse = () => new McpToolError('ASSIGNEE_NOT_FOUND', `No staff member with that email can work on ${ctx.companyName}. Use "me" or the email they sign in with.`);
  const [user] = await db.select({ id: users.id, userType: users.userType }).from(users)
    .where(sql`lower(${users.email}) = ${who.trim().toLowerCase()}`).limit(1);
  if (!user || user.userType === 'client') throw refuse();
  const company = (await getUserCompanies(user.id)).find((c) => c.id === ctx.companyId);
  if (!company || company.role === 'readonly') throw refuse();
  return user.id;
}

const ACTIONS = { resolve: 'resolved', ignore: 'ignored', in_review: 'in_review', assign: 'assigned' } as const satisfies Record<string, FindingStatus>;
type Action = keyof typeof ACTIONS;
const ACTION_NAMES = Object.keys(ACTIONS) as [Action, ...Action[]];
const ACTION_HELP = 'resolve: looked at and settled; ignore: not an issue; in_review: being looked at, also to take back a resolve or ignore; assign: give it to assign_to';

const noteInput = optText('A note for the finding\'s activity: what was checked or decided (at most 2,000 characters). Required to resolve or ignore a high or critical finding')
  .refine((v) => (v?.length ?? 0) <= 2000, 'At most 2,000 characters');
const assignInput = optText('For assign: "me", or the email of the staff member');

interface ChangeInput { action: Action; note?: string | undefined; assign_to?: string | undefined }

/** Every rule for changing findings, and what the change will write. Changes nothing. */
async function planChange(ctx: ToolContext, ids: readonly string[], p: ChangeInput) {
  const rows = await ownFindings(ctx, ids);
  const status = ACTIONS[p.action];
  const note = p.note?.trim() || undefined;
  if ((p.assign_to !== undefined && p.assign_to.trim() !== '') !== (p.action === 'assign')) {
    throw new McpToolError('INVALID_PARAMS', 'assign_to goes with the action assign, and only with it.');
  }
  if (!note && (p.action === 'resolve' || p.action === 'ignore') && rows.some((r) => r.severity === 'high' || r.severity === 'critical')) {
    throw new McpToolError('NOTE_REQUIRED', 'A high or critical finding needs a note to resolve or ignore it. Ask the user what was found, then call again with note.');
  }
  const already = rows.filter((r) => r.status === status);
  if (p.action !== 'assign' && already.length > 0) {
    throw new McpToolError('NO_CHANGE', `Already ${status}: ${already.slice(0, 5).map((r) => r.id).join(', ')}. Nothing was changed.`);
  }
  for (const month of new Set(rows.map((r) => r.periodStart))) if (month) await assertCloseNotSigned(ctx, month);
  return {
    rows, status,
    opts: {
      userId: ctx.userId, note,
      ...(p.action === 'assign' ? { assignedTo: await assignee(ctx, p.assign_to!) } : {}),
      ...(p.action === 'resolve' ? { resolutionNote: note } : {}),
    },
  };
}

// ─── Reading ────────────────────────────────────────────────────

// Mirrors GET /practice/checks/close; company in tenant (the dispatcher's client).
practiceTool('get_close_status', {
  title: 'Month-end close status',
  description: 'Where the month-end close of one month stands: not started, in progress, prepared or closed, who signed it off and when, '
    + 'how many review findings are still open and whether the checks were run. Reads only; signing off is done in the app.',
  input: {
    period_start: date('First day of the month'),
    period_end: date('First day of the next month (the end is not included)'),
  },
  mode: 'read', ...GATE,
  handler: async (p, ctx) => {
    const c = await getClose(ctx.tenantId, ctx.companyId, p.period_start, p.period_end);
    return {
      period_start: c.periodStart, period_end: c.periodEnd, status: c.status,
      prepared_by: c.preparedByName, prepared_at: c.preparedAt, prepared_note: c.preparedNote,
      reviewed_by: c.reviewedByName, reviewed_at: c.reviewedAt, reviewed_note: c.reviewedNote,
      open_findings: c.openFindings, checks_were_run: c.hasRun,
    };
  },
});

// Mirrors GET findings-summary, reports, registry and runs.
practiceTool('get_review_findings_summary', {
  title: 'Review findings summary',
  description: 'Counts of the close review findings of one month: by status, by severity (open ones only) and by check, with what each check looks for, '
    + 'and when the checks were last run. No findings and no run means the month was not checked, not that it is clean. Reads only.',
  input: { month: monthInput() },
  mode: 'read', ...GATE,
  handler: async (p, ctx) => {
    const { start, end } = monthRange(p.month);
    const period = { periodStart: start, periodEnd: end };
    const [summary, counts, checks, runs] = await Promise.all([
      findingsService.summaryByStatusSeverity(ctx.tenantId, ctx.companyId, period),
      findingsService.countsByCheck(ctx.tenantId, ctx.companyId, period),
      checkRegistry.listAll(),
      listRuns(ctx.tenantId, 5, { companyId: ctx.companyId, periodStart: start }),
    ]);
    const byKey = new Map(counts.map((c) => [c.checkKey, c]));
    return {
      month: start, total: summary.total, by_status: summary.byStatus, open_by_severity: summary.bySeverity,
      checks: checks.map((c) => ({
        check_key: c.checkKey, check: closeReportFor(c.checkKey).title, looks_for: c.description, turned_on: c.enabled,
        open: byKey.get(c.checkKey)?.open ?? 0, resolved: byKey.get(c.checkKey)?.accepted ?? 0, ignored: byKey.get(c.checkKey)?.excluded ?? 0,
      })),
      latest_runs: runs.map((r) => ({
        started_at: r.startedAt.toISOString(), completed_at: r.completedAt?.toISOString() ?? null,
        checks_run: r.checksExecuted, new_findings: r.findingsCreated, stopped_at_limit: r.truncated, failed: r.error !== null,
      })),
    };
  },
});

const CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Mirrors GET findings.
practiceTool('list_review_findings', {
  title: 'List review findings',
  description: 'The close review findings of one month, newest first: what was flagged and why, how serious it is, its status and who has it. '
    + 'Filter by status, severity or check. Reads only.',
  input: {
    month: monthInput(),
    status: z.enum(FINDING_STATUSES).optional().describe('Only this status; open is not looked at yet'),
    severity: z.enum(FINDING_SEVERITIES).optional().describe('Only this severity'),
    check_key: optText('Only this check (a check_key from get_review_findings_summary)'),
    limit: optInt('How many (default 50)', 100),
    cursor: optText('next_cursor of the previous page').refine((v) => !v || CURSOR.test(v), 'Use the next_cursor of the previous page'),
  },
  mode: 'read', ...GATE,
  handler: async (p, ctx) => {
    const { start, end } = monthRange(p.month);
    const filters = {
      companyId: ctx.companyId, periodStart: start, periodEnd: end,
      ...(p.status ? { status: p.status } : {}), ...(p.severity ? { severity: p.severity } : {}), ...(p.check_key ? { checkKey: p.check_key } : {}),
    };
    const [total, page] = await Promise.all([
      findingsService.count(ctx.tenantId, filters),
      findingsService.list(ctx.tenantId, { ...filters, limit: p.limit ?? 50, ...(p.cursor ? { cursor: p.cursor } : {}) }),
    ]);
    const names = await namesOf(page.rows.map((r) => r.assignedTo));
    return { month: start, total, findings: page.rows.map((r) => showFinding(r, names)), next_cursor: page.nextCursor };
  },
});

// Mirrors GET findings/:id, /events, /payee-history and /ai.
practiceTool('get_review_finding', {
  title: 'Review finding',
  description: 'One close review finding in full: why it was flagged, its activity and notes, how the payee was coded over the 12 months before, '
    + 'and the explanation MyBooks\' own AI wrote for it, if someone asked for one in the app. Reads only.',
  input: { finding_id: id('The finding') },
  mode: 'read', ...GATE,
  handler: async (p, ctx) => {
    const [row] = await ownFindings(ctx, [p.finding_id]);
    const [found, events, history, stored] = await Promise.all([
      findingsService.list(ctx.tenantId, { id: row!.id, companyId: ctx.companyId, limit: 1 }),
      findingsService.listEvents(ctx.tenantId, row!.id),
      findingsService.payeeCodingHistory(ctx.tenantId, row!.id, ctx.readCompanyId),
      getFindingAi(ctx.tenantId, row!.id),
    ]);
    const finding = found.rows[0]!;
    const names = await namesOf([finding.assignedTo, ...events.map((e) => e.userId)]);
    const payload = finding.payload ?? {};
    const latest = events.slice(-50);
    return {
      ...showFinding(finding, names),
      month: row!.periodStart,
      memo: untrusted(str(payload['description']), 'transaction memo'),
      possible_duplicate_transaction_id: str(payload['partnerTransactionId']),
      bank_feed_item_id: str(payload['bankFeedItemId']), account_id: str(payload['accountId']),
      ...(finding.status === 'resolved' ? { resolved_at: finding.resolvedAt, resolution_note: finding.resolutionNote } : {}),
      activity_total: events.length,
      activity: latest.map((e) => ({
        at: e.createdAt, by: e.userId ? names.get(e.userId) ?? 'A former user' : null, from: e.fromStatus, to: e.toStatus, note: e.note,
      })),
      payee_usually_coded_to: history.rows.map((h) => ({ account_id: h.accountId, account: h.accountName, times: h.count, total: h.total })),
      stored_ai_explanation: stored.ai ? {
        text: untrusted([stored.ai.explanation, stored.ai.suggestedFix].filter(Boolean).join('\n'), 'stored AI explanation'),
        question_for_client: untrusted(stored.ai.clientQuestion, 'stored AI explanation'),
        written_at: stored.ai.at, books_changed_since: stored.stale,
      } : null,
    };
  },
});

// Mirrors GET checklist.
practiceTool('get_close_checklist', {
  title: 'Month-end close checklist',
  description: 'The close checklist of one month: accounts to reconcile, bank feed left to clear, findings, accruals and the final review, '
    + 'with what is done, what is left, and what a person ticked off by hand. Reads only.',
  input: { month: monthInput() },
  mode: 'read', ...GATE,
  handler: async (p, ctx) => {
    const { start, end } = monthRange(p.month);
    const tasks = await checklist.getCloseChecklist(ctx.tenantId, ctx.companyId, start, end);
    return {
      month: start, total: tasks.length, done: tasks.filter((t) => t.done).length,
      tasks: tasks.map((t) => ({
        task_key: t.key, section: t.section, task: t.label, done: t.done, detail: t.detail,
        ticked_by_hand: t.manuallyCompleted, ticked_at: t.completedAt ? new Date(t.completedAt).toISOString() : null, note: t.note,
      })),
    };
  },
});

// ─── Changing ───────────────────────────────────────────────────

// Mirrors POST run, for this company only (the route runs every company when none is named).
practiceTool('run_review_checks', {
  title: 'Run the review checks',
  description: 'Runs the close review checks for one month and adds what they find as open findings. Running again adds only new ones and keeps what was already resolved or ignored. '
    + 'A close that was not started becomes in progress. Does not change the books. The checks that use MyBooks\' own AI are not run; they are started in the app.',
  input: { month: monthInput() },
  mode: 'write', simpleMode: null, idempotent: true, ...GATE,
  handler: async (p, ctx) => {
    await assertCloseNotSigned(ctx, p.month);
    const { start, end } = monthRange(p.month);
    const [run] = await runOnDemand(ctx.tenantId, ctx.companyId, ctx.userId, { periodStart: start, periodEnd: end });
    if (!run!.runId) throw new McpToolError('CHECKS_RUNNING', 'The checks are already running for this company, so they were not started again. Try again in a minute.');
    if (run!.error) {
      console.error('[MCP] review checks failed', run!.runId, run!.error);
      throw new McpToolError('CHECKS_FAILED', `The run stopped early after ${run!.checksExecuted} checks and ${run!.findingsCreated} new findings, so the month is not fully checked. Try again, or run them in the app.`);
    }
    const summary = await findingsService.summaryByStatusSeverity(ctx.tenantId, ctx.companyId, { periodStart: start, periodEnd: end });
    return { month: start, checks_run: run!.checksExecuted, new_findings: run!.findingsCreated, stopped_at_limit: run!.truncated, by_status: summary.byStatus };
  },
});

// Mirrors POST findings/:id/transition. Stricter: the note for high and critical
// findings is only asked for on the app's screen, and the route takes any assignee id.
practiceTool('update_review_finding', {
  title: 'Update a review finding',
  description: 'Changes the status of one close review finding, or adds a note to it. It does not fix the transaction behind it and does not contact the client.',
  input: {
    finding_id: id('The finding'),
    action: z.enum([...ACTION_NAMES, 'comment']).describe(`${ACTION_HELP}; comment: only add the note`),
    note: noteInput, assign_to: assignInput,
  },
  mode: 'write', simpleMode: null, ...GATE,
  handler: async (p, ctx) => {
    if (p.action === 'comment') {
      const note = p.note?.trim();
      if (!note) throw new McpToolError('INVALID_PARAMS', 'A comment needs a note.');
      if (p.assign_to?.trim()) throw new McpToolError('INVALID_PARAMS', 'assign_to goes with the action assign, and only with it.');
      const [row] = await ownFindings(ctx, [p.finding_id]);
      await findingsService.addNote(ctx.tenantId, row!.id, note, ctx.userId);
      return { finding_id: row!.id, status: row!.status, note_added: true };
    }
    const plan = await planChange(ctx, [p.finding_id], { action: p.action, note: p.note, assign_to: p.assign_to });
    const updated = await findingsService.transition(ctx.tenantId, p.finding_id, plan.status, plan.opts);
    const names = await namesOf([updated.assignedTo]);
    return {
      finding_id: updated.id, was: plan.rows[0]!.status, status: updated.status,
      assigned_to: updated.assignedTo ? names.get(updated.assignedTo) ?? null : null, note_added: plan.opts.note !== undefined,
    };
  },
});

const MAX_BULK = 100;

// Mirrors POST findings/bulk-transition, two-step because one call settles many rows.
practiceTwoStepTool('bulk_update_review_findings', {
  title: 'Update several review findings',
  description: `Makes the same status change to up to ${MAX_BULK} close review findings of one company, with one note for all. `
    + 'It does not fix the transactions behind them and does not contact the client.',
  input: {
    finding_ids: jsonArray(z.array(z.string().uuid()).min(1).max(MAX_BULK), `The findings (at most ${MAX_BULK})`),
    action: z.enum(ACTION_NAMES).describe(ACTION_HELP),
    note: noteInput, assign_to: assignInput,
  },
  simpleMode: null, ...GATE,
  preview: async (p, ctx) => {
    const plan = await planChange(ctx, [...new Set(p.finding_ids)], p);
    const assignedTo = 'assignedTo' in plan.opts ? plan.opts.assignedTo : undefined;
    return {
      show: {
        total: plan.rows.length, new_status: plan.status, note: plan.opts.note ?? null,
        assigned_to: assignedTo ? (await namesOf([assignedTo])).get(assignedTo) ?? null : null,
        findings: plan.rows.map((r) => ({
          id: r.id, month: r.periodStart, check: closeReportFor(r.checkKey).title, severity: r.severity, status: r.status,
          flagged_because: untrusted(str((r.payload as Record<string, unknown> | null)?.['summary']), 'review finding'),
        })),
      },
      state: { assignedTo },
    };
  },
  handler: async (p, ctx) => {
    const ids = [...new Set(p.finding_ids)];
    const plan = await planChange(ctx, ids, p);
    const result = await findingsService.bulkTransitionAudited(ctx.tenantId, ids, plan.status, plan.opts);
    return { new_status: plan.status, updated: result.updated.length, not_updated: result.failed.map((f) => f.id) };
  },
});

// Mirrors POST checklist/complete. Stricter: only tasks this month's list shows,
// never the final review, and a note where the books do not show the task as done.
practiceTool('tick_close_checklist_task', {
  title: 'Tick off a close checklist task',
  description: 'Ticks off one task of the month-end close checklist in the user\'s name, with an optional note. Does not do the task and does not sign the close off. '
    + 'A task the books do not show as done needs a note saying why it is accepted. The final review can only be ticked in the app, and so can a tick be taken back.',
  input: {
    month: monthInput(),
    task_key: z.string().min(1).max(120).describe('The task_key from get_close_checklist'),
    note: optText('Why it is accepted, or what was checked (at most 2,000 characters)').refine((v) => (v?.length ?? 0) <= 2000, 'At most 2,000 characters'),
  },
  mode: 'write', simpleMode: null, ...GATE,
  handler: async (p, ctx) => {
    const { start, end } = monthRange(p.month);
    if (p.task_key === 'final_review') {
      throw new McpToolError('PERSON_ONLY', 'The final review says that a person read the statements, so it is ticked in the app (Practice > Close Review).');
    }
    const task = (await checklist.getCloseChecklist(ctx.tenantId, ctx.companyId, start, end)).find((t) => t.key === p.task_key);
    if (!task) throw new McpToolError('NOT_FOUND', `No such task on the ${start.slice(0, 7)} checklist of ${ctx.companyName}. Use a task_key from get_close_checklist.`);
    if (task.manuallyCompleted) throw new McpToolError('NO_CHANGE', 'This task is already ticked off. Nothing was changed.');
    const note = p.note?.trim() || null;
    if (!task.done && !note) {
      throw new McpToolError('NOTE_REQUIRED', `The books do not show this task as done (${task.detail ?? 'no detail'}). To tick it off anyway, ask the user why and call again with note.`);
    }
    await assertCloseNotSigned(ctx, p.month);
    await checklist.signOffChecklistTask(ctx.tenantId, ctx.companyId, start, task.key, note, ctx.userId);
    return { month: start, task_key: task.key, task: task.label, ticked: true, note };
  },
});
