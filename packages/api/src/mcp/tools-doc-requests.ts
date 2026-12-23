// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Document requests to the client, over MCP: single requests, recurring
// ones, and the bank connections behind statement requests. Mirrors
// recurring-doc-requests.routes: signed in, not a portal user, not read-only
// (for changes), RECURRING_DOC_REQUESTS_V1 on, 'contacts' (view for GET,
// full otherwise).
//
// What reaches a client, traced in the services: a request, and each period
// of a recurring one, goes to the one contact on the row, at once
// (sendOpenerForDocRequest) and then on the firm's reminder schedule while
// it is pending. Nobody else is written to. So creating a request, reminding,
// and setting up, changing or resuming a recurring request are sending
// tools; pausing, cancelling and marking received only stop messages.
//
// Requests and rules carry a company or none (the app's own form stores
// none). In a file with several companies, one without a company counts as
// this company's when its contact is one of this company's.

import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  DOC_REQUEST_CHANNELS, DOC_REQUEST_STATUSES, DOCUMENT_TYPES, RECURRING_FREQUENCIES,
  documentRequestListFiltersSchema, recurringDocRequestCreateSchema, type DocumentRequestSummary, type RecurringDocRequestSummary,
} from '@kis-books/shared';
import { db } from '../db/index.js';
import { reminderSends } from '../db/schema/index.js';
import { getEffectiveCompanySettings } from '../services/portal-contact.service.js';
import * as reminders from '../services/portal-reminders.service.js';
import * as svc from '../services/recurring-doc-request.service.js';
import {
  McpToolError, id, optBool, optDate, optId, optInt, practiceSendingTool, practiceTool, type ToolContext,
} from './registry.js';
import {
  PORTAL_LINK, assertCanReach, recipientInCompany, recipientView, withoutPortalLinks, words, type Recipient,
} from './tools-portal.js';
import { untrusted } from './untrusted.js';

const FLAGS = ['RECURRING_DOC_REQUESTS_V1'] as const;

const documentType = z.enum(DOCUMENT_TYPES);
const channel = z.enum(DOC_REQUEST_CHANNELS).optional()
  .describe('How the request itself is sent (default email). Texts need a phone number and texting turned on; otherwise the app falls back to email');

const day = (iso: string | null) => iso?.slice(0, 10) ?? null;

function realDate(value: string, what: string): string {
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) throw new McpToolError('INVALID_PARAMS', `${what}: ${value} is not a date`);
  return value;
}

// ─── What the contact will receive ──────────────────────────────

interface Ask { description: string; periodLabel: string; dueDate: string | null }

/** The message of a new request on each channel it will use. */
async function openerPreview(ctx: ToolContext, contact: Recipient, ask: Ask, wanted: string) {
  const channels = await reminders.openerChannels(ctx.tenantId, wanted, contact.phone);
  await assertCanReach(contact, channels, false);
  const vars = {
    firstName: contact.firstName ?? '', description: ask.description, periodLabel: ask.periodLabel, dueDate: ask.dueDate ?? '', portalLink: PORTAL_LINK,
  };
  const email = channels.includes('email') ? await reminders.renderDocRequestEmail(ctx.tenantId, true, vars) : null;
  return {
    ...(email ? { email: { subject: withoutPortalLinks(email.subject), text: withoutPortalLinks(email.text) } } : {}),
    ...(channels.includes('sms')
      ? { text_message: { to: contact.phone, text: withoutPortalLinks(await reminders.renderDocRequestSms(ctx.tenantId, true, vars)) } } : {}),
    automatic_reminders_until_received: await automaticReminders(ctx),
  };
}

/** Whether the app will chase a pending request of this company by itself. */
async function automaticReminders(ctx: ToolContext): Promise<boolean> {
  const { remindersEnabled } = await getEffectiveCompanySettings(ctx.tenantId, ctx.companyId);
  return remindersEnabled && (await reminders.listSchedules(ctx.tenantId))
    .some((s) => s.active && s.triggerType === 'doc_request' && (!s.companyId || s.companyId === ctx.companyId));
}

/** The channels that worked for a request made just now: the services only answer sent or not. */
async function sentOn(ctx: ToolContext, requestId: string): Promise<string[]> {
  const rows = await db.select({ channel: reminderSends.channel, error: reminderSends.error }).from(reminderSends).where(and(
    eq(reminderSends.tenantId, ctx.tenantId), eq(reminderSends.questionId, requestId),
  ));
  return [...new Set(rows.filter((r) => !r.error).map((r) => (r.channel === 'sms' ? 'text' : 'email')))];
}

// ─── Requests ───────────────────────────────────────────────────

/** One request of this company. */
async function loadRequest(ctx: ToolContext, requestId: string): Promise<DocumentRequestSummary> {
  const { items } = await svc.listOpenRequests(
    ctx.tenantId, documentRequestListFiltersSchema.parse({ limit: 1 }), { companyId: ctx.readCompanyId, requestId },
  );
  if (!items[0]) throw new McpToolError('REQUEST_NOT_FOUND', 'There is no such document request in this company. list_document_requests shows them.');
  return items[0];
}

const requestView = (r: DocumentRequestSummary) => ({
  id: r.id, contact_id: r.contactId, contact_name: r.contactName, contact_email: r.contactEmail,
  document_type: r.documentType, description: r.description, period: r.periodLabel,
  requested_at: r.requestedAt, due_date: day(r.dueDate), overdue: r.status === 'pending' && !!r.dueDate && new Date(r.dueDate) < new Date(),
  status: r.status, received_at: r.submittedAt, needs_review: r.unread, recurring_request_id: r.recurringId,
  files: (r.files ?? []).map((f) => ({ receipt_id: f.receiptId, name: untrusted(f.filename, 'file name'), uploaded_at: f.uploadedAt })),
  messages_sent: r.reminderSendCount, last_message_at: r.lastRemindedAt, last_opened_at: r.lastOpenedAt,
});

practiceTool('list_document_requests', {
  title: 'List document requests to the client',
  description: 'Documents asked of the client through the portal: what, for which period, from whom, due when, received or not, and the files that came in. '
    + 'Also counts what is open, overdue and waiting for review. status submitted means received. Reads only.',
  input: {
    status: z.enum(DOC_REQUEST_STATUSES).optional().describe('pending, submitted (received), cancelled or superseded; omit for all'),
    contact_id: optId('Only requests to this portal contact'),
    recurring_request_id: optId('Only requests made by this recurring request'),
    overdue_only: optBool('true for pending requests past their due date'),
    needs_review_only: optBool('true for documents the client sent that nobody has reviewed'),
    limit: optInt('How many (default 50)', 200),
    offset: optInt('Skip this many, for the next page', 100_000),
  },
  mode: 'read', resource: 'contacts', flags: FLAGS,
  handler: async (p, ctx) => {
    const { items, total } = await svc.listOpenRequests(ctx.tenantId, {
      status: p.status, contactId: p.contact_id, recurringId: p.recurring_request_id,
      overdue: p.overdue_only, unread: p.needs_review_only, limit: p.limit ?? 50, offset: p.offset ?? 0,
    }, { companyId: ctx.readCompanyId });
    const counts = await svc.dashboardCounts(ctx.tenantId, ctx.readCompanyId);
    return {
      counts: {
        open: counts.openRequests, overdue: counts.overdue, needs_review: counts.unreadSubmissions,
        average_days_to_receive: counts.avgFulfilDays === null ? null : Math.round(counts.avgFulfilDays * 10) / 10,
      },
      total, requests: items.map(requestView),
    };
  },
});

practiceTool('get_document_request', {
  title: 'Document request with its messages',
  description: 'One document request and every message the app sent about it: when, by email or text, whether it failed and whether it was opened. Reads only.',
  input: { request_id: id('The request (an id from list_document_requests)') },
  mode: 'read', resource: 'contacts', flags: FLAGS,
  handler: async (p, ctx) => {
    const request = await loadRequest(ctx, p.request_id);
    const sends = await svc.listSendsForRequest(ctx.tenantId, p.request_id);
    return {
      ...requestView(request),
      total_messages: sends.length,
      messages: sends.slice(0, 100).map((s) => ({
        at: s.sentAt, channel: s.channel === 'sms' ? 'text' : 'email', failed: !!s.error,
        delivered_at: s.deliveredAt, opened_at: s.openedAt, clicked_at: s.clickedAt,
      })),
    };
  },
});

practiceSendingTool('create_document_request', {
  title: 'Ask a client contact for a document',
  description: 'Creates one document request and sends it to one portal contact right away. It then shows in their portal, and the app reminds them by its own schedule until it is received or cancelled. '
    + 'Files they send land in the Receipts Inbox; nothing is posted.',
  input: {
    contact_id: id('The portal contact to ask (an id from list_portal_contacts)'),
    document_type: documentType.describe('What kind of document'),
    description: words('What is needed, as the client will read it, e.g. "Checking statement ending 1234"', 2000),
    period: words('The period it is for, e.g. "June 2026" or "2025"', 40),
    due_date: optDate('When it is due; omit for no due date'),
    channel,
  },
  resource: 'contacts', flags: FLAGS, simpleMode: null,
  recipient: async (p, ctx) => (await recipientInCompany(ctx, p.contact_id)).id,
  preview: async (p, ctx) => {
    const contact = await recipientInCompany(ctx, p.contact_id);
    const dueDate = p.due_date ? realDate(p.due_date, 'due_date') : null;
    // In `state`: once one request went out, another code for the same one stops working.
    const { items } = await svc.listOpenRequests(ctx.tenantId, documentRequestListFiltersSchema.parse({ contactId: contact.id, limit: 200 }), { companyId: ctx.readCompanyId });
    const same = items.filter((r) => r.documentType === p.document_type && r.periodLabel === p.period);
    const open = same.filter((r) => r.status === 'pending');
    return {
      state: same.map((r) => r.id).sort(),
      show: {
        ...(open.length ? { already_asked_and_still_open: open.map((r) => ({ request_id: r.id, description: r.description, requested_at: r.requestedAt })) } : {}),
        to: recipientView(contact), document_type: p.document_type, description: p.description, period: p.period, due_date: dueDate,
        ...(await openerPreview(ctx, contact, { description: p.description, periodLabel: p.period, dueDate }, p.channel ?? 'email')),
      },
    };
  },
  handler: async (p, ctx) => {
    const { id: requestId } = await svc.createOneOffRequest(ctx.tenantId, ctx.userId, {
      contactId: p.contact_id, documentType: p.document_type, description: p.description, periodLabel: p.period,
      dueDate: p.due_date ?? null, reminderChannel: p.channel ?? 'email',
    }, new Date(), { companyId: ctx.companyId });
    const outcome = await reminders.sendOpenerForDocRequest(ctx.tenantId, requestId);
    return {
      request_id: requestId, message_sent: outcome === 'sent', sent_by: await sentOn(ctx, requestId), outcome, visible_in_portal: true,
      ...(outcome === 'sent' ? {} : { note: 'The request was created and shows in the portal, but the message did not go out. Do not create it again; try remind_document_request.' }),
    };
  },
});

practiceSendingTool('remind_document_request', {
  title: 'Remind a client contact about a document',
  description: 'Emails the contact of one pending document request a reminder now. The app skips it when the contact used the portal in the last 7 days or already had this week\'s maximum of reminders.',
  input: { request_id: id('The pending request (an id from list_document_requests)') },
  resource: 'contacts', flags: FLAGS, simpleMode: null,
  recipient: async (p, ctx) => (await recipientInCompany(ctx, (await loadRequest(ctx, p.request_id)).contactId)).id,
  preview: async (p, ctx) => {
    const r = await loadRequest(ctx, p.request_id);
    const contact = await recipientInCompany(ctx, r.contactId);
    // The service would also remind about a request that is closed.
    if (r.status !== 'pending') throw new McpToolError('REQUEST_NOT_PENDING', `This request is already ${r.status}. Nothing was sent.`);
    await assertCanReach(contact, ['email'], true);
    const email = await reminders.renderDocRequestEmail(ctx.tenantId, false, {
      firstName: contact.firstName ?? '', description: r.description, periodLabel: r.periodLabel, dueDate: day(r.dueDate) ?? '', portalLink: PORTAL_LINK,
    });
    return {
      show: {
        to: recipientView(contact), document_type: r.documentType, description: r.description, period: r.periodLabel, due_date: day(r.dueDate),
        messages_sent_before: r.reminderSendCount, last_message_at: r.lastRemindedAt,
        email: { subject: withoutPortalLinks(email.subject), text: withoutPortalLinks(email.text) },
      },
    };
  },
  handler: async (p, ctx) => {
    const outcome = await reminders.forceNudgeForDocRequest(ctx.tenantId, p.request_id, ctx.userId);
    return {
      request_id: p.request_id, email_sent: outcome === 'sent', outcome,
      ...(outcome === 'capped' ? { note: 'Not sent: this contact already had the maximum number of reminders this week.' } : {}),
    };
  },
});

practiceTool('mark_document_request', {
  title: 'Mark a document request received or reviewed',
  description: 'received: closes a pending request because the document came in another way, which stops its reminders and cannot be undone. '
    + 'reviewed: notes that a document the client sent has been looked at. The client is not told.',
  input: {
    request_id: id('The request (an id from list_document_requests)'),
    mark: z.enum(['received', 'reviewed']).describe('What to record'),
  },
  mode: 'write', resource: 'contacts', flags: FLAGS, simpleMode: null,
  handler: async (p, ctx) => {
    await loadRequest(ctx, p.request_id);
    await (p.mark === 'received' ? svc.markReceivedManually : svc.markReviewed)(ctx.tenantId, ctx.userId, p.request_id);
    return requestView(await loadRequest(ctx, p.request_id));
  },
});

practiceTool('cancel_document_request', {
  title: 'Cancel a document request',
  description: 'Cancels a pending document request: it leaves the client\'s portal and its reminders stop. The client is not told, and it cannot be undone (ask again with create_document_request).',
  input: { request_id: id('The pending request (an id from list_document_requests)') },
  mode: 'write', destructive: true, resource: 'contacts', flags: FLAGS, simpleMode: null,
  handler: async (p, ctx) => {
    await loadRequest(ctx, p.request_id);
    await svc.cancelRequest(ctx.tenantId, ctx.userId, p.request_id);
    return { request_id: p.request_id, status: 'cancelled' };
  },
});

// ─── Recurring requests ─────────────────────────────────────────

async function loadRule(ctx: ToolContext, ruleId: string): Promise<RecurringDocRequestSummary> {
  const rule = (await svc.listRules(ctx.tenantId, ctx.readCompanyId)).find((r) => r.id === ruleId);
  if (!rule) throw new McpToolError('RECURRING_REQUEST_NOT_FOUND', 'There is no such recurring request in this company. list_recurring_document_requests shows them.');
  return rule;
}

const ruleView = (r: RecurringDocRequestSummary) => ({
  id: r.id, contact_id: r.contactId, contact_name: r.contactName, contact_email: r.contactEmail,
  document_type: r.documentType, description: r.description, active: r.active,
  ...(r.cadenceKind === 'cron'
    ? { cadence: 'custom', custom_schedule: r.cronExpression, timezone: r.cronTimezone }
    : { cadence: r.frequency, every: r.intervalValue, day_of_month: r.dayOfMonth }),
  next_request_on: r.active ? day(r.nextIssueAt) : null, last_request_on: day(r.lastIssuedAt), ends_on: day(r.endsAt),
  due_days_after_request: r.dueDaysAfterIssue, channel: r.reminderChannel, statement_goes_to: r.statementRouting, open_requests: r.outstandingCount,
});

practiceTool('list_recurring_document_requests', {
  title: 'List recurring document requests',
  description: 'The standing requests that ask the client for a document every month, quarter or year: what, from whom, how often, when the next one goes out, and how many are still open. Reads only.',
  input: {},
  mode: 'read', resource: 'contacts', flags: FLAGS,
  handler: async (_p, ctx) => {
    const rules = await svc.listRules(ctx.tenantId, ctx.readCompanyId);
    return { total: rules.length, recurring_requests: rules.slice(0, 200).map(ruleView) };
  },
});

const every = optInt('Every how many months, quarters or years (default 1)', 12);
const dayOfMonth = optInt('Day of the month it goes out, 1 to 28; needed for monthly and quarterly', 28);
const optDays = (what: string) => z.preprocess(
  (v) => (v === '' || v === null ? undefined : typeof v === 'string' ? Number(v) : v), z.number().int().min(0).max(365).optional(),
).describe(what);

const endOfDay = (value: string) => `${value}T23:59:59.000Z`;

/** The first message of a recurring request as it would read. */
function firstAsk(description: string, frequency: 'monthly' | 'quarterly' | 'annually', next: Date, dueDays: number): Ask {
  return {
    description, periodLabel: svc.periodLabelFor(next, frequency),
    dueDate: new Date(next.getTime() + dueDays * 86_400_000).toISOString().slice(0, 10),
  };
}

practiceSendingTool('create_recurring_document_request', {
  title: 'Set up a recurring document request',
  description: 'Sets up a standing request to one portal contact. From the first date on the app sends them a new request every period by itself, without asking again, until it is paused or ends. '
    + 'Each request asks for the last complete period. Files they send land in the Receipts Inbox.',
  input: {
    contact_id: id('The portal contact to ask (an id from list_portal_contacts)'),
    document_type: documentType.describe('What kind of document'),
    description: words('What is needed, as the client will read it', 2000),
    frequency: z.enum(RECURRING_FREQUENCIES).describe('How often'),
    every,
    day_of_month: dayOfMonth,
    first_request_on: optDate('The first date it goes out, in the future; needed for annually, else the next day_of_month'),
    due_days_after_request: optDays('Days the client has to send it (default 7)'),
    ends_on: optDate('Last day it may go out; omit for no end'),
    channel,
  },
  resource: 'contacts', flags: FLAGS, simpleMode: null,
  recipient: async (p, ctx) => (await recipientInCompany(ctx, p.contact_id)).id,
  preview: async (p, ctx) => {
    const contact = await recipientInCompany(ctx, p.contact_id);
    if (p.frequency !== 'annually' && !p.day_of_month) throw new McpToolError('INVALID_PARAMS', 'day_of_month is needed for monthly and quarterly requests');
    if (p.frequency === 'annually' && !p.first_request_on) throw new McpToolError('INVALID_PARAMS', 'first_request_on is needed for annual requests');
    const startAt = p.first_request_on ? new Date(`${realDate(p.first_request_on, 'first_request_on')}T09:00:00.000Z`) : undefined;
    // The service ignores a start in the past and picks its own date.
    if (startAt && startAt <= new Date()) throw new McpToolError('INVALID_PARAMS', 'first_request_on must be in the future');
    const dates = svc.previewNext('frequency', p.frequency, p.every ?? 1, p.day_of_month ?? null, null, null, startAt, 3);
    const first = new Date(dates[0]!);
    if (p.ends_on && new Date(endOfDay(realDate(p.ends_on, 'ends_on'))) <= first) throw new McpToolError('INVALID_PARAMS', 'ends_on is before the first request');
    const dueDays = p.due_days_after_request ?? 7;
    const same = (await svc.listRules(ctx.tenantId, ctx.readCompanyId)).filter((r) => r.contactId === contact.id && r.documentType === p.document_type);
    const running = same.filter((r) => r.active);
    return {
      state: same.map((r) => r.id).sort(),
      show: {
        ...(running.length ? { already_asked_regularly: running.map((r) => ({ recurring_request_id: r.id, description: r.description })) } : {}),
        to: recipientView(contact), document_type: p.document_type, description: p.description, frequency: p.frequency, every: p.every ?? 1,
        next_requests_on: dates.map(day).filter((d) => !p.ends_on || d! <= p.ends_on), ends_on: p.ends_on ?? null, due_days_after_request: dueDays,
        first_message: await openerPreview(ctx, contact, firstAsk(p.description, p.frequency, first, dueDays), p.channel ?? 'email'),
      },
    };
  },
  handler: async (p, ctx) => {
    const r = await svc.createRule(ctx.tenantId, ctx.userId, recurringDocRequestCreateSchema.parse({
      contactId: p.contact_id, companyId: ctx.companyId, documentType: p.document_type, description: p.description,
      frequency: p.frequency, intervalValue: p.every ?? 1, dayOfMonth: p.day_of_month ?? null,
      dueDaysAfterIssue: p.due_days_after_request ?? 7, reminderChannel: p.channel ?? 'email',
      ...(p.first_request_on ? { startAt: `${p.first_request_on}T09:00:00.000Z` } : {}),
      endsAt: p.ends_on ? endOfDay(p.ends_on) : null,
    }));
    return { recurring_request_id: r.id, active: true, next_request_on: day(r.nextIssueAt), message_sent: false };
  },
});

interface RuleChange {
  document_type?: (typeof DOCUMENT_TYPES)[number]; description?: string; every?: number; day_of_month?: number; frequency?: 'monthly' | 'quarterly';
  due_days_after_request?: number; ends_on?: string; channel?: (typeof DOC_REQUEST_CHANNELS)[number]; resume?: boolean;
}

/** The service's patch, and when the next request goes out after it. */
function planChange(rule: RecurringDocRequestSummary, p: RuleChange) {
  const cadence = p.frequency !== undefined || p.every !== undefined || p.day_of_month !== undefined;
  const calendar = rule.cadenceKind === 'frequency' && rule.frequency !== 'annually';
  if (cadence && !calendar) {
    throw new McpToolError('CADENCE_IN_APP', 'The dates of an annual or custom schedule are changed in the app; the other details can be changed here.');
  }
  const now = new Date();
  // Left alone, a rule paused for months would send one request for every
  // period it missed, minutes apart. Restating its cadence moves the next
  // date into the future.
  const missed = !!p.resume && !rule.active && new Date(rule.nextIssueAt) <= now;
  if (missed && rule.cadenceKind === 'frequency' && !calendar) {
    throw new McpToolError('RESUME_IN_APP', 'The date of this annual request passed while it was paused, so resuming it would send at once. Set up a new one with create_recurring_document_request.');
  }
  const frequency = p.frequency ?? rule.frequency;
  const interval = p.every ?? rule.intervalValue;
  const dom = p.day_of_month ?? rule.dayOfMonth;
  let next = new Date(rule.nextIssueAt);
  let dates = {};
  if (calendar && (cadence || missed)) {
    dates = { frequency, intervalValue: interval, dayOfMonth: dom };
    next = svc.computeFirstIssueAt(now, frequency, interval, dom);
  } else if (missed && rule.cronExpression) {
    dates = { cronExpression: rule.cronExpression };
    next = svc.cronNext(rule.cronExpression, rule.cronTimezone, now);
  }
  const endsAt = p.ends_on ? endOfDay(realDate(p.ends_on, 'ends_on')) : rule.endsAt;
  if (endsAt && new Date(endsAt) <= next) throw new McpToolError('ENDS_BEFORE_NEXT', 'The end date is before the next request, so nothing would go out. Give a later ends_on, or pause it instead.');
  return {
    next, endsAt,
    patch: {
      ...dates,
      ...(p.document_type ? { documentType: p.document_type } : {}), ...(p.description ? { description: p.description } : {}),
      ...(p.due_days_after_request !== undefined ? { dueDaysAfterIssue: p.due_days_after_request } : {}),
      ...(p.channel ? { reminderChannel: p.channel } : {}), ...(p.ends_on ? { endsAt: endOfDay(p.ends_on) } : {}),
      ...(p.resume ? { active: true } : {}),
    },
  };
}

practiceSendingTool('update_recurring_document_request', {
  title: 'Change or resume a recurring document request',
  description: 'Changes a standing document request, or resumes a paused one. It affects the requests the app sends its contact from now on, not those already sent. The contact cannot be changed. '
    + 'Nothing goes out at once. Resuming does not catch up on the periods missed while paused.',
  input: {
    recurring_request_id: id('The recurring request (an id from list_recurring_document_requests)'),
    document_type: documentType.optional().describe('New kind of document'),
    description: words('New wording of what is needed', 2000).optional(),
    frequency: z.enum(['monthly', 'quarterly']).optional().describe('New frequency'),
    every: optInt('Every how many months or quarters', 12),
    day_of_month: optInt('New day of the month, 1 to 28', 28),
    due_days_after_request: optDays('Days the client has to send it'),
    ends_on: optDate('New last day it may go out'),
    channel,
    resume: optBool('true to start a paused request again'),
  },
  resource: 'contacts', flags: FLAGS, simpleMode: null,
  recipient: async (p, ctx) => (await recipientInCompany(ctx, (await loadRule(ctx, p.recurring_request_id)).contactId)).id,
  preview: async (p, ctx) => {
    const rule = await loadRule(ctx, p.recurring_request_id);
    const contact = await recipientInCompany(ctx, rule.contactId);
    const { next, endsAt, patch } = planChange(rule, p);
    if (Object.keys(patch).length === 0) throw new McpToolError('INVALID_PARAMS', 'Say what to change');
    const after = { ...rule, ...patch, endsAt, active: rule.active || !!p.resume, nextIssueAt: next.toISOString() };
    const message = rule.cadenceKind === 'frequency'
      ? await openerPreview(ctx, contact, firstAsk(after.description, after.frequency, next, after.dueDaysAfterIssue), after.reminderChannel)
      : undefined;
    return {
      show: { to: recipientView(contact), now: ruleView(rule), after: ruleView(after), ...(message ? { next_message: message } : {}) },
      state: { updated_at: rule.updatedAt },
    };
  },
  handler: async (p, ctx) => {
    const { patch } = planChange(await loadRule(ctx, p.recurring_request_id), p);
    await svc.updateRule(ctx.tenantId, ctx.userId, p.recurring_request_id, patch);
    return { ...ruleView(await loadRule(ctx, p.recurring_request_id)), message_sent: false };
  },
});

practiceTool('pause_recurring_document_request', {
  title: 'Pause a recurring document request',
  description: 'Stops a standing document request from sending new requests until it is resumed. Requests already sent stay open and are still reminded about; cancel those with cancel_document_request. The client is not told.',
  input: { recurring_request_id: id('The recurring request (an id from list_recurring_document_requests)') },
  mode: 'write', resource: 'contacts', flags: FLAGS, simpleMode: null, idempotent: true,
  handler: async (p, ctx) => {
    const rule = await loadRule(ctx, p.recurring_request_id);
    if (rule.active) await svc.updateRule(ctx.tenantId, ctx.userId, p.recurring_request_id, { active: false });
    return { recurring_request_id: p.recurring_request_id, active: false, open_requests: rule.outstandingCount };
  },
});

// ─── Bank connections ───────────────────────────────────────────

// The route shows the names to 'contacts' or 'attachments'. The sync state
// comes from Banking, so this also asks for 'banking'.
practiceTool('list_statement_bank_connections', {
  title: 'Bank connections and their status',
  description: 'Every bank connection of this company, made by bank login or by importing statements, with the account behind it, when it last updated and whether it has a problem. '
    + 'Helps to see which statements still have to be asked for. Reads only; get_bank_connections shows bank logins you can sync.',
  input: {},
  mode: 'read', resource: ['contacts', 'banking'], flags: FLAGS,
  handler: async (_p, ctx) => {
    const rows = await svc.listBankConnections(ctx.tenantId, ctx.companyId);
    return {
      total: rows.length,
      connections: rows.slice(0, 200).map((c) => ({
        id: c.id, bank: c.institutionName, last_digits: c.mask, source: c.provider, account_number: c.accountNumber, account_name: c.accountName,
        account_type: c.accountType, status: c.syncStatus, last_updated_at: c.lastSyncAt, has_problem: c.hasError,
      })),
    };
  },
});
