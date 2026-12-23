// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Client portal, over MCP: who can use it, the questions put to the client
// and the automatic reminders. Mirrors portal-contacts, portal-questions and
// portal-reminders routes, which all check: signed in, not a portal user,
// not read-only (for changes), 'contacts' (view for GET, full otherwise).
// No feature flag.
//
// What reaches a client, traced in the services:
// - createQuestion writes a draft. Contacts see a question, and the reminder
//   scan picks it up, only once notified_at is set, which releasing does.
// - Releasing (sendQuestionNotices) emails everybody who may see the
//   question: the assigned contact, or, when nobody is assigned, every
//   contact of the company who may answer. So the tools insist on one
//   assigned contact.
// - A reply emails nobody, but shows in the portal to the same people, and a
//   follow-up puts the question back in the reminder scan.
//
// The services take a tenant; keeping to the company is this file's job.

import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import {
  portalContactCompanies, portalContacts, portalQuestionMessages, portalQuestions, transactions,
} from '../db/schema/index.js';
import { auditLog } from '../middleware/audit.js';
import { getSmtpSettings } from '../services/admin.service.js';
import * as contacts from '../services/portal-contact.service.js';
import * as questions from '../services/portal-question.service.js';
import * as reminders from '../services/portal-reminders.service.js';
import {
  McpToolError, id, jsonArray, optBool, optId, optInt, practiceSendingTool, practiceTool, type ToolContext,
} from './registry.js';
import { untrusted } from './untrusted.js';

// ─── Shared with tools-doc-requests.ts ──────────────────────────

/** Stands in for the portal sign-in address, which tools never return. */
export const PORTAL_LINK = '[client portal link]';

/** Firm-written text (a template, a message) with any portal address taken out. */
export const withoutPortalLinks = (text: string) => text.replace(/https?:\/\/[^\s<>"]*\/(portal|w9|bank-connect)\b[^\s<>"]*/gi, PORTAL_LINK);

export const words = (what: string, max: number) => z.string().trim().min(1).max(max).describe(what);

export interface Recipient {
  id: string;
  name: string | null;
  firstName: string | null;
  email: string;
  phone: string | null;
}

/** The one person a sending tool may write to: an active portal contact of this company. */
export async function recipientInCompany(ctx: ToolContext, contactId: string): Promise<Recipient> {
  const [row] = await db
    .select({
      id: portalContacts.id, email: portalContacts.email, phone: portalContacts.phone,
      firstName: portalContacts.firstName, lastName: portalContacts.lastName, status: portalContacts.status,
    })
    .from(portalContacts)
    .innerJoin(portalContactCompanies, eq(portalContactCompanies.contactId, portalContacts.id))
    .where(and(
      eq(portalContacts.tenantId, ctx.tenantId), eq(portalContacts.id, contactId), eq(portalContactCompanies.companyId, ctx.companyId),
    ))
    .limit(1);
  if (!row) {
    throw new McpToolError('CONTACT_NOT_FOUND', `This is not a portal contact of ${ctx.companyName}. list_portal_contacts shows them.`);
  }
  if (row.status !== 'active') throw new McpToolError('CONTACT_NOT_ACTIVE', `This portal contact is ${row.status}, so nothing can be sent to them.`);
  return { id: row.id, email: row.email, phone: row.phone, firstName: row.firstName, name: [row.firstName, row.lastName].filter(Boolean).join(' ') || null };
}

/**
 * Refuses before anything is written when no message could go out. Without a
 * mail server the services write the email to the server log and still
 * answer 'sent'.
 */
export async function assertCanReach(contact: Recipient, channels: readonly ('email' | 'sms')[], isReminder: boolean): Promise<void> {
  if (!(await getSmtpSettings()).smtpHost) {
    throw new McpToolError('EMAIL_NOT_SET_UP', 'This system has no mail server set up, so nothing can be sent to clients. A super admin can set one up in the app.');
  }
  for (const channel of channels) {
    if (!(await reminders.isSuppressed(contact.id, channel, { skipEngagementWindow: !isReminder }))) return;
  }
  throw new McpToolError('CONTACT_NOT_REACHABLE', isReminder
    ? 'This contact used the portal in the last 7 days, or no longer wants these messages, so the app does not send reminders to them now.'
    : 'This contact no longer wants these messages, so the app does not send them any.');
}

export const recipientView = (c: Recipient) => ({ name: c.name, email: c.email });

// ─── Contacts ───────────────────────────────────────────────────

practiceTool('list_portal_contacts', {
  title: 'List client portal contacts',
  description: 'The people at the client who can use the client portal for this company, with email, phone, status and when they were last seen there. '
    + 'These are not the customers and vendors in the books. Reads only; adding people, invitations and sign-in links are done in the app.',
  input: {
    status: z.enum(['active', 'paused', 'deleted', 'all']).optional().describe('Which contacts (default active)'),
    limit: optInt('How many (default 100)', 200),
  },
  mode: 'read', resource: 'contacts', flags: [],
  handler: async (p, ctx) => {
    const list = await contacts.listContacts(ctx.tenantId, { status: p.status ?? 'active', companyId: ctx.companyId });
    return {
      total: list.length,
      contacts: list.slice(0, p.limit ?? 100).map((c) => ({
        id: c.id, first_name: c.firstName, last_name: c.lastName, email: c.email, phone: c.phone, status: c.status, last_seen_at: c.lastSeenAt,
      })),
    };
  },
});

practiceTool('get_portal_contact', {
  title: 'Client portal contact',
  description: 'One client portal contact and what they may do in the portal for this company (answer questions, see financials, pay bills and so on). Reads only.',
  input: { contact_id: id('The portal contact (an id from list_portal_contacts)') },
  mode: 'read', resource: 'contacts', flags: [],
  handler: async (p, ctx) => {
    const c = await contacts.getContact(ctx.tenantId, p.contact_id);
    const link = c.companies.find((x) => x.companyId === ctx.companyId);
    if (!link) throw new McpToolError('CONTACT_NOT_FOUND', `This is not a portal contact of ${ctx.companyName}.`);
    return {
      id: c.id, first_name: c.firstName, last_name: c.lastName, email: c.email, phone: c.phone, status: c.status,
      last_seen_at: c.lastSeenAt, created_at: c.createdAt, role: link.role,
      may: {
        be_assigned_questions: link.assignable, answer_and_ask_questions: link.questionsForUsAccess, see_files: link.filesAccess,
        see_financials: link.financialsAccess, see_profit_and_loss: link.profitLossAccess, see_banking: link.bankingAccess,
        reconnect_banks: link.bankRepairAccess, pay_bills: link.billPayAccess, upload_bills: link.billUploadAccess,
        suggest_categories: link.categorizeAccess, see_tax_estimates: link.taxEstimatesAccess,
      },
    };
  },
});

// ─── Questions ──────────────────────────────────────────────────

const NOT_FOUND = () => new McpToolError('QUESTION_NOT_FOUND', 'There is no such client question in this company. list_client_questions shows them.');

/** Questions of this company, by id. */
async function loadQuestions(ctx: ToolContext, ids: string[]) {
  const rows = await db.select().from(portalQuestions).where(and(
    eq(portalQuestions.tenantId, ctx.tenantId), eq(portalQuestions.companyId, ctx.companyId), inArray(portalQuestions.id, ids),
  ));
  if (rows.length !== ids.length) throw NOT_FOUND();
  return rows;
}

/** The single contact these questions are for. Unassigned ones go to several people, so they stay in the app. */
async function oneAssignee(ctx: ToolContext, rows: Array<{ assignedContactId: string | null }>): Promise<Recipient> {
  const assigned = new Set(rows.map((r) => r.assignedContactId));
  const [only] = assigned;
  if (assigned.has(null)) {
    throw new McpToolError('NO_SINGLE_CONTACT', 'A question that is not assigned to one contact is seen by every contact of the company who may answer. This tool writes to one person only; use the app for it.');
  }
  if (assigned.size !== 1 || !only) {
    throw new McpToolError('NO_SINGLE_CONTACT', 'These questions are for different contacts. Send them one contact at a time.');
  }
  return recipientInCompany(ctx, only);
}

const questionText = (body: string) => untrusted(withoutPortalLinks(body), 'client question');

practiceTool('list_client_questions', {
  title: 'List questions to the client',
  description: 'Questions between the bookkeeper and the client in the portal, newest first, with status, contact and whether the client has been told. '
    + 'sent_at empty means a draft the client cannot see. Reads only.',
  input: {
    status: z.enum(['unresolved', 'open', 'viewed', 'responded', 'resolved', 'all']).optional()
      .describe('unresolved (default) is everything not closed; responded is waiting for the bookkeeper'),
    contact_id: optId('Only questions assigned to this portal contact'),
    transaction_id: optId('Only questions about this transaction'),
    limit: optInt('How many (default 50)', 200),
    offset: optInt('Skip this many, for the next page', 100_000),
  },
  mode: 'read', resource: 'contacts', flags: [],
  handler: async (p, ctx) => {
    const r = await questions.listForBookkeeper(ctx.tenantId, {
      companyId: ctx.companyId, status: p.status ?? 'unresolved', assignedContactId: p.contact_id, transactionId: p.transaction_id,
      limit: p.limit ?? 50, offset: p.offset ?? 0,
    });
    return {
      total: r.total,
      questions: r.data.map((q) => ({
        id: q.id, question: questionText(q.body), status: q.status, contact_id: q.assignedContactId, contact_email: q.contactEmail,
        transaction_id: q.transactionId, created_at: q.createdAt, sent_at: q.notifiedAt, answered_at: q.respondedAt, messages: q.messageCount,
      })),
    };
  },
});

interface AttachmentNote { filename?: unknown; mimeType?: unknown }

practiceTool('get_client_question', {
  title: 'Client question with its messages',
  description: 'One question to the client with the whole conversation. Names the files the client attached, but does not return them. Reads only.',
  input: { question_id: id('The question (an id from list_client_questions)') },
  mode: 'read', resource: 'contacts', flags: [],
  handler: async (p, ctx) => {
    await loadQuestions(ctx, [p.question_id]);
    const q = await questions.getQuestionForBookkeeper(ctx.tenantId, p.question_id);
    const shown = q.messages.slice(-100);
    return {
      id: q.id, question: questionText(q.body), status: q.status, contact_id: q.assignedContactId, contact_email: q.contactEmail,
      transaction_id: q.transactionId, created_at: q.createdAt, sent_at: q.notifiedAt, viewed_at: q.viewedAt,
      answered_at: q.respondedAt, closed_at: q.resolvedAt,
      total_messages: q.messages.length,
      messages: shown.map((m) => ({
        id: m.id, from: m.senderType === 'contact' ? 'client' : 'bookkeeper', at: m.createdAt,
        text: m.senderType === 'contact' ? untrusted(withoutPortalLinks(m.body), 'portal message') : withoutPortalLinks(m.body),
        files: (Array.isArray(m.attachments) ? (m.attachments as AttachmentNote[]) : []).map((a) => ({
          name: untrusted(String(a.filename ?? ''), 'file name'), type: typeof a.mimeType === 'string' ? a.mimeType : null,
        })),
      })),
    };
  },
});

practiceTool('create_client_question', {
  title: 'Draft a question to the client',
  description: 'Writes a draft question for one portal contact, about a transaction or in general. The client is not told and cannot see it yet: '
    + 'send_client_questions sends drafts, several to the same contact in one email. Nothing in the books changes.',
  input: {
    contact_id: id('The portal contact who should answer (an id from list_portal_contacts)'),
    question: words('The question, as the client will read it', 4000),
    transaction_id: optId('The transaction it is about'),
  },
  mode: 'write', resource: 'contacts', flags: [], simpleMode: null,
  handler: async (p, ctx) => {
    const contact = await recipientInCompany(ctx, p.contact_id);
    if (p.transaction_id) {
      // createQuestion takes any id.
      const [txn] = await db.select({ id: transactions.id }).from(transactions).where(and(
        eq(transactions.tenantId, ctx.tenantId), eq(transactions.id, p.transaction_id),
        or(isNull(transactions.companyId), eq(transactions.companyId, ctx.companyId)),
      )).limit(1);
      if (!txn) throw new McpToolError('TRANSACTION_NOT_FOUND', 'There is no such transaction in this company.');
    }
    const created = await questions.createQuestion(ctx.tenantId, ctx.userId, {
      companyId: ctx.companyId, body: p.question, transactionId: p.transaction_id ?? null, assignedContactId: contact.id,
    });
    return { question_id: created.id, status: 'draft', sent: false, for_contact: recipientView(contact) };
  },
});

const uniqueIds = (ids: string[]) => [...new Set(ids)];

practiceSendingTool('send_client_questions', {
  title: 'Send questions to one client contact',
  description: 'Emails one portal contact that questions are waiting, and makes those questions visible to them in the portal. '
    + 'All the questions must be assigned to that same contact. A question that was already sent and not answered is announced again, as a reminder, '
    + 'and its automatic reminders count from today again.',
  input: {
    question_ids: jsonArray(z.array(z.string().uuid()).min(1).max(50), 'The questions (ids from list_client_questions), all for the same contact'),
  },
  resource: 'contacts', flags: [], simpleMode: null,
  recipient: async (p, ctx) => (await oneAssignee(ctx, await loadQuestions(ctx, uniqueIds(p.question_ids)))).id,
  preview: async (p, ctx) => {
    const rows = await loadQuestions(ctx, uniqueIds(p.question_ids));
    const contact = await oneAssignee(ctx, rows);
    const done = rows.find((q) => q.status !== 'open' && q.status !== 'viewed');
    if (done) throw new McpToolError('QUESTION_NOT_OPEN', `Question ${done.id} is already ${done.status}. Nothing was sent.`);
    await assertCanReach(contact, ['email'], false);
    const email = await questions.renderQuestionNotice(ctx.tenantId, {
      first_name: contact.firstName ?? '', open_count: rows.length, portal_link: PORTAL_LINK, firm_name: await reminders.resolveFirmName(ctx.tenantId),
    });
    return {
      show: {
        to: recipientView(contact),
        email: { subject: withoutPortalLinks(email.subject), text: withoutPortalLinks(email.text) },
        questions: rows.map((q) => ({ id: q.id, question: questionText(q.body), already_sent_at: q.notifiedAt })).sort((a, b) => a.id.localeCompare(b.id)),
      },
    };
  },
  handler: async (p, ctx) => {
    const r = await questions.sendQuestionNotices(ctx.tenantId, uniqueIds(p.question_ids), ctx.userId);
    const outcome = r.viaStub ? 'no_mail_server' : r.results[0]?.outcome ?? 'no_contact';
    return {
      email_sent: outcome === 'sent', outcome, visible_in_portal: r.released,
      ...(outcome === 'sent' ? {} : { note: 'The email did not go out, but the questions are now visible to the contact in the portal.' }),
    };
  },
});

practiceSendingTool('reply_to_client_question', {
  title: 'Reply to a client question',
  description: 'Adds a message to a question the client can see in the portal. No email goes out at once: the contact reads it when they next open the portal. '
    + 'With needs_answer the question is open again, and the automatic reminders may email the contact until they answer.',
  input: {
    question_id: id('The question (an id from list_client_questions)'),
    message: words('The message, as the client will read it', 4000),
    needs_answer: optBool('true when the client should answer again; false (default) leaves the status as it is'),
  },
  resource: 'contacts', flags: [], simpleMode: null,
  recipient: async (p, ctx) => (await oneAssignee(ctx, await loadQuestions(ctx, [p.question_id]))).id,
  preview: async (p, ctx) => {
    const [q] = await loadQuestions(ctx, [p.question_id]);
    if (!q) throw NOT_FOUND();
    const contact = await oneAssignee(ctx, [q]);
    if (!q.notifiedAt) throw new McpToolError('QUESTION_IS_DRAFT', 'This question is a draft the client has not received. Send it first with send_client_questions.');
    const [n] = await db.select({ count: sql<number>`COUNT(*)::int` }).from(portalQuestionMessages).where(eq(portalQuestionMessages.questionId, q.id));
    return {
      show: {
        to: recipientView(contact), question: questionText(q.body), status_now: q.status,
        status_after: p.needs_answer ? 'open' : q.status, message: p.message,
      },
      // A message that arrives in between makes the reply out of date.
      state: { messages: n?.count ?? 0 },
    };
  },
  handler: async (p, ctx) => {
    const send = p.needs_answer ? questions.bookkeeperFollowUp : questions.bookkeeperReply;
    const r = await send(ctx.tenantId, ctx.userId, p.question_id, p.message);
    await auditLog(ctx.tenantId, 'create', 'portal_question_message', r.messageId, null,
      { questionId: p.question_id, reopened: !!p.needs_answer }, ctx.userId);
    return { message_id: r.messageId, visible_in_portal: true, email_sent: false };
  },
});

practiceTool('close_client_question', {
  title: 'Close a client question',
  description: 'Marks a question to the client as resolved, which also stops its reminders. The client is not told.',
  input: { question_id: id('The question (an id from list_client_questions)') },
  mode: 'write', resource: 'contacts', flags: [], simpleMode: null, idempotent: true,
  handler: async (p, ctx) => {
    await loadQuestions(ctx, [p.question_id]);
    await questions.resolveQuestion(ctx.tenantId, ctx.userId, p.question_id);
    return { question_id: p.question_id, status: 'resolved' };
  },
});

practiceTool('list_question_templates', {
  title: 'Question templates and recurring questions',
  description: 'The saved wordings for client questions, and the questions the app drafts by itself every month or quarter. Reads only; changing them is done in the app.',
  input: {},
  mode: 'read', resource: 'contacts', flags: [],
  handler: async (_p, ctx) => {
    const templates = await questions.listTemplates(ctx.tenantId, ctx.companyId);
    const recurring = (await questions.listRecurring(ctx.tenantId)).filter((r) => r.companyId === ctx.companyId);
    return {
      total_templates: templates.length,
      templates: templates.slice(0, 200).map((t) => ({ id: t.id, title: t.title, body: withoutPortalLinks(t.body), for_all_companies: !t.companyId })),
      total_recurring: recurring.length,
      recurring_questions: recurring.slice(0, 200).map((r) => ({
        id: r.id, question: withoutPortalLinks(r.templateBody), cadence: r.cadence, day: Number(r.dayOfPeriod), next_draft_on: r.nextFire, active: r.active,
      })),
    };
  },
});

// ─── Reminders ──────────────────────────────────────────────────

practiceTool('get_client_reminder_setup', {
  title: 'Automatic client reminders: setup',
  description: 'How the app reminds the client by itself: whether reminders are on for this company, the schedules (after how many days, by email or text, quiet hours), '
    + 'the message wordings, and how many went out and were opened in the last 30 days. Reads only; schedules and wordings are changed in the app.',
  input: {},
  mode: 'read', resource: 'contacts', flags: [],
  handler: async (_p, ctx) => {
    const [practice, effective, schedules, templates, stats] = await Promise.all([
      contacts.getPracticeSettings(ctx.tenantId),
      contacts.getEffectiveCompanySettings(ctx.tenantId, ctx.companyId),
      reminders.listSchedules(ctx.tenantId),
      reminders.listTemplates(ctx.tenantId),
      reminders.openRateLast30Days(ctx.tenantId),
    ]);
    const mine = schedules.filter((s) => !s.companyId || s.companyId === ctx.companyId);
    return {
      reminders_on: effective.remindersEnabled, portal_paused: effective.paused,
      texts_allowed: practice.smsOutboundEnabled, open_tracking_on: practice.openTrackingEnabled, mail_server_set_up: stats.smtpConfigured,
      total_schedules: mine.length,
      schedules: mine.slice(0, 100).map((s) => ({
        id: s.id, about: s.triggerType, days_after: s.cadenceDays, channel: s.channelStrategy, active: s.active, for_all_companies: !s.companyId,
        quiet_hours: { from: s.quietHoursStart, to: s.quietHoursEnd, timezone: s.timezone }, max_per_contact_per_week: s.maxPerWeek,
      })),
      wordings: templates.slice(0, 50).map((t) => ({
        about: t.triggerType, channel: t.channel, subject: t.subject === null ? null : withoutPortalLinks(t.subject), body: withoutPortalLinks(t.body),
      })),
      // The counts are kept per client file; with several companies in it they would show the others' too.
      last_30_days: ctx.readCompanyId ? null : { sent: stats.sent, opened: stats.opened, texts_sent: stats.smsSent, texts_delivered: stats.smsDelivered },
    };
  },
});

practiceTool('list_client_reminders_due', {
  title: 'Automatic client reminders due now',
  description: 'Which contacts the app would remind about unanswered questions at its next run, and how many questions each. '
    + 'Empty during quiet hours or when reminders are off. Overdue documents are in list_document_requests. Reads only and sends nothing.',
  input: {},
  mode: 'read', resource: 'contacts', flags: [],
  handler: async (_p, ctx) => {
    // previewQueue cuts the whole client file's list at 200 before a company could be picked out.
    const queue = await reminders.scanForReminders(ctx.tenantId);
    const ids = uniqueIds(queue.flatMap((c) => c.questionIds));
    const mine = new Set(ids.length === 0 ? [] : (await db.select({ id: portalQuestions.id }).from(portalQuestions).where(and(
      eq(portalQuestions.tenantId, ctx.tenantId), eq(portalQuestions.companyId, ctx.companyId), inArray(portalQuestions.id, ids),
    ))).map((r) => r.id));
    const due = queue
      .map((c) => ({ contact_id: c.contactId, name: c.contactFirstName, email: c.contactEmail, question_ids: c.questionIds.filter((q) => mine.has(q)) }))
      .filter((c) => c.question_ids.length > 0);
    return { total: due.length, due: due.slice(0, 200) };
  },
});
