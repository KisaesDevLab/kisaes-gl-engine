// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import crypto from 'node:crypto';
import { and, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  portalQuestions,
  portalQuestionAttachments,
  portalQuestionMessages,
  portalContacts,
  portalContactCompanies,
  portalQuestionTemplates,
  portalRecurringQuestionSchedules,
  reminderSends,
  reminderTemplates,
  companies,
  journalLines,
  transactions,
} from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { getProviderForTenant } from './storage/storage-provider.factory.js';
import { tenantStorageKey } from './storage/storage-keys.js';
import { auditLog } from '../middleware/audit.js';
import { escapeHtml as escapeHtmlForMail } from '../utils/html-escape.js';

// VIBE_MYBOOKS_PRACTICE_BUILD_PLAN Phase 10 — Question System Core.
// CRUD + threading for transaction-scoped (and non-transaction)
// questions between bookkeeper staff and portal contacts.

export interface CreateQuestionInput {
  companyId: string;
  body: string;
  transactionId?: string | null;
  splitLineId?: string | null;
  assignedContactId?: string | null;
}

function currentClosePeriod(now: Date = new Date()): string {
  // YYYY-MM, used as a soft tag for filtering & rollover (10.8).
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${now.getUTCFullYear()}-${m}`;
}

async function ensureCompanyInTenant(tenantId: string, companyId: string): Promise<void> {
  const co = await db.query.companies.findFirst({
    where: and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)),
  });
  if (!co) throw AppError.notFound('Company not found');
}

async function ensureContactLinkedToCompany(
  tenantId: string,
  contactId: string,
  companyId: string,
): Promise<void> {
  const link = await db
    .select({ contactId: portalContactCompanies.contactId })
    .from(portalContactCompanies)
    .innerJoin(portalContacts, eq(portalContacts.id, portalContactCompanies.contactId))
    .where(
      and(
        eq(portalContactCompanies.contactId, contactId),
        eq(portalContactCompanies.companyId, companyId),
        eq(portalContacts.tenantId, tenantId),
      ),
    )
    .limit(1);
  if (link.length === 0) {
    throw AppError.badRequest('Contact is not linked to this company', 'CONTACT_NOT_LINKED');
  }
}

/**
 * 404 unless every transaction is this tenant's and, when it carries a
 * company, the question's company (one posted without a company is accepted).
 * The ids come from the request body.
 */
async function assertTransactionsInCompany(tenantId: string, companyId: string, transactionIds: string[]): Promise<void> {
  const ids = [...new Set(transactionIds.map((id) => id.toLowerCase()))];
  if (ids.length === 0) return;
  const rows = await db.select({ id: transactions.id }).from(transactions).where(and(
    eq(transactions.tenantId, tenantId),
    inArray(transactions.id, ids),
    sql`(${transactions.companyId} = ${companyId} OR ${transactions.companyId} IS NULL)`,
  ));
  if (rows.length !== ids.length) throw AppError.notFound('Transaction not found');
}

// 10.2 — bookkeeper creates a question. notified_at stays null on
// purpose so the deferred-notification queue (10.3) can batch
// outbound emails per-contact.
export async function createQuestion(
  tenantId: string,
  bookkeeperUserId: string,
  input: CreateQuestionInput,
): Promise<{ id: string }> {
  if (!input.body || !input.body.trim()) {
    throw AppError.badRequest('Question body is required', 'BODY_REQUIRED');
  }

  await ensureCompanyInTenant(tenantId, input.companyId);

  if (input.assignedContactId) {
    await ensureContactLinkedToCompany(tenantId, input.assignedContactId, input.companyId);
  }
  if (input.transactionId) await assertTransactionsInCompany(tenantId, input.companyId, [input.transactionId]);
  if (input.splitLineId) {
    // A split line is a line of the question's own transaction.
    const [line] = input.transactionId ? await db.select({ id: journalLines.id }).from(journalLines).where(and(
      eq(journalLines.tenantId, tenantId), eq(journalLines.id, input.splitLineId), eq(journalLines.transactionId, input.transactionId),
    )).limit(1) : [];
    if (!line) throw AppError.notFound('Transaction line not found');
  }

  const inserted = await db
    .insert(portalQuestions)
    .values({
      tenantId,
      companyId: input.companyId,
      transactionId: input.transactionId ?? null,
      splitLineId: input.splitLineId ?? null,
      assignedContactId: input.assignedContactId ?? null,
      body: input.body.trim(),
      status: 'open',
      createdBy: bookkeeperUserId,
      currentClosePeriod: currentClosePeriod(),
    })
    .returning({ id: portalQuestions.id });

  const row = inserted[0];
  if (!row) throw AppError.badRequest('Insert failed', 'INSERT_FAILED');

  await auditLog(
    tenantId,
    'create',
    'portal_question',
    row.id,
    null,
    { companyId: input.companyId, transactionId: input.transactionId ?? null },
    bookkeeperUserId,
  );
  return { id: row.id };
}

// Bookkeeper-side list. Filters: status, companyId, contactId, transactionId.
// Returns paginated envelope `{ data, total, limit, offset }` so the UI can
// page through busy practice tenants instead of being capped at the hard
// 200-item ceiling the prior version applied.
export interface BookkeeperQuestion {
  id: string;
  companyId: string;
  companyName: string;
  body: string;
  status: string;
  transactionId: string | null;
  assignedContactId: string | null;
  contactEmail: string | null;
  createdAt: Date;
  notifiedAt: Date | null;
  respondedAt: Date | null;
  closePeriod: string | null;
  messageCount: number;
}

export const QUESTION_SORT_KEYS = ['body', 'companyName', 'contactEmail', 'status', 'createdAt'] as const;
export type QuestionSortKey = (typeof QUESTION_SORT_KEYS)[number];

function questionOrderExpr(key: QuestionSortKey) {
  switch (key) {
    case 'body': return sql`LOWER(${portalQuestions.body})`;
    case 'companyName': return sql`LOWER(${companies.businessName})`;
    case 'contactEmail': return sql`LOWER(${portalContacts.email})`;
    case 'status': return sql`${portalQuestions.status}`;
    case 'createdAt':
    default: return sql`${portalQuestions.createdAt}`;
  }
}

export async function listForBookkeeper(
  tenantId: string,
  opts: {
    status?: 'open' | 'viewed' | 'responded' | 'resolved' | 'unresolved' | 'all';
    companyId?: string;
    assignedContactId?: string;
    transactionId?: string;
    closePeriod?: string;
    // Server-side column sort (the inbox paginates). Default: newest first.
    sortBy?: QuestionSortKey;
    sortDir?: 'asc' | 'desc';
    limit?: number;
    offset?: number;
  } = {},
): Promise<{ data: BookkeeperQuestion[]; total: number; limit: number; offset: number }> {
  const filters: ReturnType<typeof eq>[] = [eq(portalQuestions.tenantId, tenantId)];
  if (opts.status === 'unresolved') {
    filters.push(sql`${portalQuestions.status} != 'resolved'` as unknown as ReturnType<typeof eq>);
  } else if (opts.status && opts.status !== 'all') {
    filters.push(eq(portalQuestions.status, opts.status));
  }
  if (opts.companyId) filters.push(eq(portalQuestions.companyId, opts.companyId));
  if (opts.assignedContactId) filters.push(eq(portalQuestions.assignedContactId, opts.assignedContactId));
  if (opts.transactionId) filters.push(eq(portalQuestions.transactionId, opts.transactionId));
  if (opts.closePeriod) filters.push(eq(portalQuestions.currentClosePeriod, opts.closePeriod));

  const where = and(...filters);
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);

  const rows = await db
    .select({
      id: portalQuestions.id,
      companyId: portalQuestions.companyId,
      companyName: companies.businessName,
      body: portalQuestions.body,
      status: portalQuestions.status,
      transactionId: portalQuestions.transactionId,
      assignedContactId: portalQuestions.assignedContactId,
      contactEmail: portalContacts.email,
      createdAt: portalQuestions.createdAt,
      notifiedAt: portalQuestions.notifiedAt,
      respondedAt: portalQuestions.respondedAt,
      closePeriod: portalQuestions.currentClosePeriod,
    })
    .from(portalQuestions)
    .innerJoin(companies, eq(portalQuestions.companyId, companies.id))
    .leftJoin(portalContacts, eq(portalQuestions.assignedContactId, portalContacts.id))
    .where(where)
    .orderBy(
      sql`${questionOrderExpr(opts.sortBy ?? 'createdAt')} ${(opts.sortDir ?? 'desc') === 'asc' ? sql`ASC` : sql`DESC`} NULLS LAST`,
      desc(portalQuestions.createdAt),
      desc(portalQuestions.id),
    )
    .limit(limit).offset(offset);

  // Total ignores limit/offset so the UI can show "page X of Y".
  const totalRows = await db.select({ total: sql<number>`COUNT(*)::int` })
    .from(portalQuestions)
    .innerJoin(companies, eq(portalQuestions.companyId, companies.id))
    .where(where);
  const total = totalRows[0]?.total ?? 0;

  if (rows.length === 0) return { data: [], total, limit, offset };

  const counts = await db
    .select({
      questionId: portalQuestionMessages.questionId,
      n: sql<number>`COUNT(*)::int`,
    })
    .from(portalQuestionMessages)
    .where(inArray(portalQuestionMessages.questionId, rows.map((r) => r.id)))
    .groupBy(portalQuestionMessages.questionId);

  const countMap = new Map(counts.map((c) => [c.questionId, Number(c.n)]));
  return {
    data: rows.map((r) => ({ ...r, messageCount: countMap.get(r.id) ?? 0 })),
    total,
    limit,
    offset,
  };
}

// Detail load. Includes message thread.
export async function getQuestionForBookkeeper(
  tenantId: string,
  questionId: string,
): Promise<{
  id: string;
  companyId: string;
  companyName: string;
  body: string;
  status: string;
  transactionId: string | null;
  splitLineId: string | null;
  assignedContactId: string | null;
  contactEmail: string | null;
  createdAt: Date;
  notifiedAt: Date | null;
  viewedAt: Date | null;
  respondedAt: Date | null;
  resolvedAt: Date | null;
  closePeriod: string | null;
  messages: Array<{
    id: string;
    senderType: string;
    senderId: string;
    body: string;
    attachments: unknown;
    createdAt: Date;
  }>;
}> {
  const rows = await db
    .select({
      id: portalQuestions.id,
      companyId: portalQuestions.companyId,
      companyName: companies.businessName,
      body: portalQuestions.body,
      status: portalQuestions.status,
      transactionId: portalQuestions.transactionId,
      splitLineId: portalQuestions.splitLineId,
      assignedContactId: portalQuestions.assignedContactId,
      contactEmail: portalContacts.email,
      createdAt: portalQuestions.createdAt,
      notifiedAt: portalQuestions.notifiedAt,
      viewedAt: portalQuestions.viewedAt,
      respondedAt: portalQuestions.respondedAt,
      resolvedAt: portalQuestions.resolvedAt,
      closePeriod: portalQuestions.currentClosePeriod,
    })
    .from(portalQuestions)
    .innerJoin(companies, eq(portalQuestions.companyId, companies.id))
    .leftJoin(portalContacts, eq(portalQuestions.assignedContactId, portalContacts.id))
    .where(and(eq(portalQuestions.tenantId, tenantId), eq(portalQuestions.id, questionId)))
    .limit(1);

  const head = rows[0];
  if (!head) throw AppError.notFound('Question not found');

  const messages = await db
    .select({
      id: portalQuestionMessages.id,
      senderType: portalQuestionMessages.senderType,
      senderId: portalQuestionMessages.senderId,
      body: portalQuestionMessages.body,
      attachments: portalQuestionMessages.attachmentsJson,
      createdAt: portalQuestionMessages.createdAt,
    })
    .from(portalQuestionMessages)
    .where(eq(portalQuestionMessages.questionId, questionId))
    .orderBy(portalQuestionMessages.createdAt);

  return { ...head, messages };
}

export async function bookkeeperReply(
  tenantId: string,
  bookkeeperUserId: string,
  questionId: string,
  body: string,
): Promise<{ messageId: string }> {
  if (!body || !body.trim()) throw AppError.badRequest('Reply body is required');
  const q = await db.query.portalQuestions.findFirst({
    where: and(eq(portalQuestions.tenantId, tenantId), eq(portalQuestions.id, questionId)),
  });
  if (!q) throw AppError.notFound('Question not found');

  const inserted = await db
    .insert(portalQuestionMessages)
    .values({
      questionId,
      senderType: 'bookkeeper',
      senderId: bookkeeperUserId,
      body: body.trim(),
    })
    .returning({ id: portalQuestionMessages.id });

  const row = inserted[0];
  if (!row) throw AppError.badRequest('Insert failed');
  return { messageId: row.id };
}

export async function resolveQuestion(
  tenantId: string,
  bookkeeperUserId: string,
  questionId: string,
): Promise<void> {
  const q = await db.query.portalQuestions.findFirst({
    where: and(eq(portalQuestions.tenantId, tenantId), eq(portalQuestions.id, questionId)),
  });
  if (!q) throw AppError.notFound('Question not found');
  if (q.status === 'resolved') return;
  await db
    .update(portalQuestions)
    .set({ status: 'resolved', resolvedAt: new Date() })
    .where(eq(portalQuestions.id, questionId));
  await auditLog(tenantId, 'update', 'portal_question', questionId, q, { status: 'resolved' }, bookkeeperUserId);
}

// 10.3 — flush deferred-notification batch. Returns per-contact
// payloads the email job will turn into "you have N new questions"
// messages. Does NOT send mail itself — the caller (BullMQ job or
// Practice admin "Send now" button) drives delivery.
export interface PendingBatch {
  contactId: string;
  email: string;
  firstName: string | null;
  questionIds: string[];
}

export async function listPendingBatches(tenantId: string): Promise<PendingBatch[]> {
  // Drafts, grouped by the person who would receive them. Uses the shared
  // audience rule, so a question with no assigned contact reaches every
  // contact of that company instead of falling out of the list entirely.
  const rows = await questionAudience(tenantId, { unnotified: true });
  const map = new Map<string, PendingBatch>();
  for (const row of rows) {
    const existing = map.get(row.contactId);
    if (existing) existing.questionIds.push(row.questionId);
    else {
      map.set(row.contactId, {
        contactId: row.contactId,
        email: row.email,
        firstName: row.firstName,
        questionIds: [row.questionId],
      });
    }
  }
  return [...map.values()];
}

/**
 * Who should hear about a question.
 *
 * An ASSIGNED question goes to that contact and nobody else. An unassigned
 * one belongs to the company, so it goes to every active contact there who
 * may answer questions — which is also who can see it in the portal
 * (listForContact matches assigned_contact_id IS NULL OR = me). The old
 * inner join on assigned_contact_id meant an unassigned question had no
 * audience at all: it could never be released and was never chased, which
 * is how a draft showing "—" in the Contact column got stuck forever.
 */
async function questionAudience(
  tenantId: string,
  filter: { questionIds?: string[]; unnotified?: boolean },
): Promise<Array<{ questionId: string; companyId: string; contactId: string; email: string; firstName: string | null }>> {
  const idClause = filter.questionIds?.length
    ? sql`AND q.id IN (${sql.join(filter.questionIds.map((id) => sql`${id}`), sql`, `)})`
    : sql``;
  const notifiedClause = filter.unnotified ? sql`AND q.notified_at IS NULL` : sql``;
  const rows = await db.execute(sql`
    SELECT q.id AS question_id, q.company_id, pc.id AS contact_id, pc.email, pc.first_name
    FROM portal_questions q
    JOIN portal_contact_companies pcc ON pcc.company_id = q.company_id
    JOIN portal_contacts pc ON pc.id = pcc.contact_id AND pc.tenant_id = q.tenant_id
    WHERE q.tenant_id = ${tenantId}
      AND q.status <> 'resolved'
      AND pc.status = 'active'
      AND (q.assigned_contact_id IS NULL OR q.assigned_contact_id = pc.id)
      AND (q.assigned_contact_id IS NOT NULL OR pcc.questions_for_us_access)
      ${idClause}
      ${notifiedClause}
  `);
  return (rows.rows as Array<Record<string, unknown>>).map((r) => ({
    questionId: String(r['question_id']),
    companyId: String(r['company_id']),
    contactId: String(r['contact_id']),
    email: String(r['email']),
    firstName: (r['first_name'] as string | null) ?? null,
  }));
}

export interface QuestionNoticeResult {
  /** Questions now marked as released, whether or not mail reached anyone. */
  released: number;
  results: Array<{ contactId: string; email: string; questionCount: number; outcome: 'sent' | 'suppressed' | 'error'; error?: string }>;
  /** True when SMTP is unset and the "send" only wrote to the server log. */
  viaStub: boolean;
  /** Questions nobody could receive — no active contact on that company. */
  noAudience: number;
}

export async function sendQuestionNotices(
  tenantId: string,
  questionIds: string[],
  userId?: string,
): Promise<QuestionNoticeResult> {
  const ids = [...new Set(questionIds)];
  if (ids.length === 0) return { released: 0, results: [], viaStub: false, noAudience: 0 };

  const [closed] = await db.select({ id: portalQuestions.id }).from(portalQuestions)
    .where(and(eq(portalQuestions.tenantId, tenantId), inArray(portalQuestions.id, ids), eq(portalQuestions.status, 'resolved')))
    .limit(1);
  if (closed) {
    throw AppError.conflict(
      ids.length === 1
        ? 'This question is closed, so it was not sent to the client.'
        : 'One of these questions is closed, so nothing was sent. Reload the list and send the open ones.',
      'QUESTION_CLOSED',
    );
  }

  const audience = await questionAudience(tenantId, { questionIds: ids });
  const byContact = new Map<string, { email: string; firstName: string | null; questionIds: string[]; companyIds: string[] }>();
  for (const row of audience) {
    const entry = byContact.get(row.contactId);
    if (entry) {
      entry.questionIds.push(row.questionId);
      entry.companyIds.push(row.companyId);
    } else {
      byContact.set(row.contactId, {
        email: row.email, firstName: row.firstName, questionIds: [row.questionId], companyIds: [row.companyId],
      });
    }
  }
  const reachable = new Set(audience.map((a) => a.questionId));

  // Shared portal-mail plumbing: same mailer, STOP list, login link, firm
  // name and reminder_sends trail as every other message a client gets.
  const reminders = await import('./portal-reminders.service.js');
  const mailer = await reminders.getMailer();
  const linkBase = reminders.portalLinkBase();
  const firmName = await reminders.resolveFirmName(tenantId);

  const results: QuestionNoticeResult['results'] = [];
  for (const [contactId, c] of byContact) {
    if (await reminders.isSuppressed(contactId, 'email', { skipEngagementWindow: true })) {
      results.push({ contactId, email: c.email, questionCount: c.questionIds.length, outcome: 'suppressed' });
      continue;
    }
    const portalLink = await reminders.portalLoginLink(linkBase, tenantId, { contactId, companyIds: c.companyIds });
    const vars = {
      first_name: c.firstName ?? '',
      open_count: c.questionIds.length,
      portal_link: portalLink,
      firm_name: firmName,
    };
    const { subject, text } = await renderQuestionNotice(tenantId, vars);

    const [sendRow] = await db.insert(reminderSends).values({
      scheduleId: null, tenantId, contactId, questionId: c.questionIds[0]!, channel: 'email',
    }).returning({ id: reminderSends.id });
    const html = `<div style="font-family:system-ui,sans-serif;line-height:1.5;color:#111">${
      escapeHtmlForMail(text).replace(/\n/g, '<br>')
    }</div>`;
    try {
      await mailer.send(c.email, subject, html, text);
      results.push({ contactId, email: c.email, questionCount: c.questionIds.length, outcome: 'sent' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (sendRow?.id) await db.update(reminderSends).set({ error: message }).where(eq(reminderSends.id, sendRow.id));
      results.push({ contactId, email: c.email, questionCount: c.questionIds.length, outcome: 'error', error: message });
    }
  }

  // Stamp every question asked for, including ones nobody could receive:
  // the release is a decision by staff, and an unreachable question should
  // still leave draft state rather than look un-actioned forever.
  await markBatchNotified(tenantId, ids);
  await auditLog(
    tenantId, 'update', 'portal_question_release', ids[0]!, null,
    { questionIds: ids, contacts: results.map((r) => ({ contactId: r.contactId, outcome: r.outcome })), viaStub: mailer.isStub },
    userId,
  );

  return {
    released: ids.length,
    results,
    viaStub: mailer.isStub,
    noAudience: ids.filter((id) => !reachable.has(id)).length,
  };
}

/** The notice email's words: the firm's own template, or the built-in one. */
export async function renderQuestionNotice(
  tenantId: string,
  vars: { first_name: string; open_count: number; portal_link: string; firm_name: string },
): Promise<{ subject: string; text: string }> {
  const { renderTemplate: render } = await import('./portal-reminders.service.js');
  const tpl = await loadQuestionTemplate(tenantId);
  return {
    subject: render(tpl?.subject || DEFAULT_QUESTION_SUBJECT, vars),
    text: render(tpl?.body || DEFAULT_QUESTION_BODY, vars),
  };
}

const DEFAULT_QUESTION_SUBJECT = '{firm_name} has {open_count} question(s) for you';
const DEFAULT_QUESTION_BODY =
  `Hi {first_name},\n\n` +
  `{firm_name} has asked you {open_count} question(s) about your books. ` +
  `They cannot finish without your answer.\n\n` +
  `Open your portal to read and answer them: {portal_link}\n\n` +
  `Thank you,\n{firm_name}`;

async function loadQuestionTemplate(tenantId: string): Promise<{ subject: string | null; body: string } | null> {
  const rows = await db
    .select({ subject: reminderTemplates.subject, body: reminderTemplates.body })
    .from(reminderTemplates)
    .where(and(
      eq(reminderTemplates.tenantId, tenantId),
      eq(reminderTemplates.triggerType, 'unanswered_question'),
      eq(reminderTemplates.channel, 'email'),
    ))
    .limit(1);
  return rows[0] ?? null;
}

export async function markBatchNotified(
  tenantId: string,
  questionIds: string[],
): Promise<void> {
  if (questionIds.length === 0) return;
  await db
    .update(portalQuestions)
    .set({ notifiedAt: new Date() })
    .where(
      and(
        eq(portalQuestions.tenantId, tenantId),
        inArray(portalQuestions.id, questionIds),
      ),
    );
}

// ── Portal-side (contact) ────────────────────────────────────────

// 10.5 — list questions for the signed-in contact for a given
// company. Returns open + answered groups so the portal can render
// both tabs in one round-trip.
export async function listForContact(args: {
  tenantId: string;
  contactId: string;
  companyId: string;
}): Promise<{
  open: Array<{
    id: string;
    body: string;
    status: string;
    transactionId: string | null;
    askedAt: Date;
  }>;
  answered: Array<{
    id: string;
    body: string;
    status: string;
    transactionId: string | null;
    respondedAt: Date | null;
    resolvedAt: Date | null;
  }>;
}> {
  await ensureContactLinkedToCompany(args.tenantId, args.contactId, args.companyId);

  const rows = await db
    .select({
      id: portalQuestions.id,
      body: portalQuestions.body,
      status: portalQuestions.status,
      transactionId: portalQuestions.transactionId,
      createdAt: portalQuestions.createdAt,
      respondedAt: portalQuestions.respondedAt,
      resolvedAt: portalQuestions.resolvedAt,
    })
    .from(portalQuestions)
    .where(
      and(
        eq(portalQuestions.tenantId, args.tenantId),
        eq(portalQuestions.companyId, args.companyId),
        // Only show questions assigned to this contact OR unassigned questions
        // for the company. Contacts never see questions explicitly assigned
        // to a peer — and an unassigned one is only visible to a contact who
        // may answer questions at all, which is the same audience that is
        // emailed about it (questionAudience). Without that second rule,
        // releasing an unassigned question showed its body to a
        // documents-only contact the firm had deliberately excluded.
        sql`(
          ${portalQuestions.assignedContactId} = ${args.contactId}
          OR (
            ${portalQuestions.assignedContactId} IS NULL
            AND EXISTS (
              SELECT 1 FROM portal_contact_companies pcc
              WHERE pcc.contact_id = ${args.contactId}
                AND pcc.company_id = ${args.companyId}
                AND pcc.questions_for_us_access
            )
          )
        )`,
        // Don't show unsent questions (notified_at IS NULL means the
        // bookkeeper hasn't released them yet via 10.3).
        sql`${portalQuestions.notifiedAt} IS NOT NULL`,
      ),
    )
    .orderBy(desc(portalQuestions.createdAt));

  const open: Array<{
    id: string;
    body: string;
    status: string;
    transactionId: string | null;
    askedAt: Date;
  }> = [];
  const answered: Array<{
    id: string;
    body: string;
    status: string;
    transactionId: string | null;
    respondedAt: Date | null;
    resolvedAt: Date | null;
  }> = [];

  for (const r of rows) {
    if (r.status === 'open' || r.status === 'viewed') {
      open.push({
        id: r.id,
        body: r.body,
        status: r.status,
        transactionId: r.transactionId,
        askedAt: r.createdAt,
      });
    } else {
      answered.push({
        id: r.id,
        body: r.body,
        status: r.status,
        transactionId: r.transactionId,
        respondedAt: r.respondedAt,
        resolvedAt: r.resolvedAt,
      });
    }
  }
  return { open, answered };
}

export async function getQuestionForContact(args: {
  tenantId: string;
  contactId: string;
  questionId: string;
  /** When set (Vibe PM peer requests), the question must belong to this company. */
  companyId?: string;
}): Promise<{
  id: string;
  body: string;
  status: string;
  transactionId: string | null;
  askedAt: Date;
  messages: Array<{
    id: string;
    senderType: string;
    body: string;
    createdAt: Date;
  }>;
  // Light transaction context for the portal — amount + memo only,
  // never any internal account info or other contacts' data.
  transactionContext: { amount: string; memo: string | null; date: Date | null } | null;
}> {
  const q = await db.query.portalQuestions.findFirst({
    where: and(
      eq(portalQuestions.tenantId, args.tenantId),
      eq(portalQuestions.id, args.questionId),
    ),
  });
  if (!q) throw AppError.notFound('Question not found');
  if (args.companyId && q.companyId !== args.companyId) throw AppError.notFound('Question not found');
  // Authorization: contact must be assigned, OR question is unassigned
  // for a company they're linked to.
  if (q.assignedContactId && q.assignedContactId !== args.contactId) {
    throw AppError.forbidden('You are not assigned this question');
  }
  if (!q.assignedContactId) {
    await ensureContactLinkedToCompany(args.tenantId, args.contactId, q.companyId);
  }
  if (!q.notifiedAt) {
    throw AppError.notFound('Question not found');
  }

  // First-load: mark viewed.
  if (q.status === 'open') {
    await db
      .update(portalQuestions)
      .set({ status: 'viewed', viewedAt: new Date() })
      .where(eq(portalQuestions.id, q.id));
  }

  const messages = await db
    .select({
      id: portalQuestionMessages.id,
      senderType: portalQuestionMessages.senderType,
      body: portalQuestionMessages.body,
      attachments: portalQuestionMessages.attachmentsJson,
      createdAt: portalQuestionMessages.createdAt,
    })
    .from(portalQuestionMessages)
    .where(eq(portalQuestionMessages.questionId, q.id))
    .orderBy(portalQuestionMessages.createdAt);

  let transactionContext: { amount: string; memo: string | null; date: Date | null } | null = null;
  if (q.transactionId) {
    const txn = await db.query.transactions.findFirst({
      where: and(eq(transactions.tenantId, args.tenantId), eq(transactions.id, q.transactionId)),
    });
    if (txn) {
      transactionContext = {
        amount: txn.total ?? '0',
        memo: txn.memo,
        // txnDate is a date column (string in Drizzle); coerce to Date
        // for the portal payload so the client can render with locale.
        date: txn.txnDate ? new Date(`${txn.txnDate}T00:00:00Z`) : null,
      };
    }
  }

  return {
    id: q.id,
    body: q.body,
    status: q.status === 'open' ? 'viewed' : q.status,
    transactionId: q.transactionId,
    askedAt: q.createdAt,
    messages,
    transactionContext,
  };
}

export interface AnswerFile {
  filename: string;
  mimeType: string;
  buffer: Buffer;
}

// 10.6 — contact submits an answer, optionally with attached files.
// Files are stored under the tenant's storage provider first (same
// upload-then-record order as portal receipts); the attachment rows +
// the message's denormalized attachments_json commit atomically with
// the message itself.
export async function contactAnswer(args: {
  tenantId: string;
  contactId: string;
  questionId: string;
  body: string;
  files?: AnswerFile[];
  /** When set (Vibe PM peer requests), the question must belong to this company. */
  companyId?: string;
}): Promise<{ messageId: string }> {
  if (!args.body || !args.body.trim()) {
    throw AppError.badRequest('Answer body is required');
  }
  const q = await db.query.portalQuestions.findFirst({
    where: and(eq(portalQuestions.tenantId, args.tenantId), eq(portalQuestions.id, args.questionId)),
  });
  if (!q) throw AppError.notFound('Question not found');
  if (args.companyId && q.companyId !== args.companyId) throw AppError.notFound('Question not found');
  if (q.assignedContactId && q.assignedContactId !== args.contactId) {
    throw AppError.forbidden('You are not assigned this question');
  }
  // Mirror the read path: an unassigned question may only be answered by
  // a contact linked to its company (not by any contact of the tenant).
  if (!q.assignedContactId) {
    await ensureContactLinkedToCompany(args.tenantId, args.contactId, q.companyId);
  }
  if (!q.notifiedAt) throw AppError.notFound('Question not found');
  if (q.status === 'resolved') {
    throw AppError.badRequest('This question has already been resolved.', 'RESOLVED');
  }

  const files = args.files ?? [];
  const stored: Array<{ storageKey: string; storageProvider: string; filename: string; mimeType: string; sizeBytes: number }> = [];
  if (files.length > 0) {
    const provider = await getProviderForTenant(args.tenantId);
    for (const f of files) {
      const storageKey = tenantStorageKey(
        args.tenantId,
        'question-attachments',
        `${crypto.randomUUID()}-${f.filename.replace(/[^A-Za-z0-9._-]/g, '_')}`,
      );
      await provider.upload(storageKey, f.buffer, {
        fileName: f.filename,
        mimeType: f.mimeType,
        sizeBytes: f.buffer.length,
      });
      stored.push({
        storageKey,
        storageProvider: provider.name,
        filename: f.filename,
        mimeType: f.mimeType,
        sizeBytes: f.buffer.length,
      });
    }
  }

  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(portalQuestionMessages)
      .values({
        questionId: q.id,
        senderType: 'contact',
        senderId: args.contactId,
        body: args.body.trim(),
      })
      .returning({ id: portalQuestionMessages.id });

    const row = inserted[0];
    if (!row) throw AppError.badRequest('Insert failed');

    if (stored.length > 0) {
      const attachmentRows = await tx.insert(portalQuestionAttachments).values(stored.map((f) => ({
        questionId: q.id,
        messageId: row.id,
        storageProvider: f.storageProvider,
        storageKey: f.storageKey,
        filename: f.filename,
        mimeType: f.mimeType,
        sizeBytes: f.sizeBytes,
        uploadedBy: args.contactId,
        uploadedByType: 'contact',
      }))).returning({ id: portalQuestionAttachments.id, filename: portalQuestionAttachments.filename, mimeType: portalQuestionAttachments.mimeType, sizeBytes: portalQuestionAttachments.sizeBytes });
      await tx.update(portalQuestionMessages)
        .set({
          attachmentsJson: attachmentRows.map((a) => ({
            attachmentId: a.id, filename: a.filename, mimeType: a.mimeType, sizeBytes: a.sizeBytes,
          })),
        })
        .where(eq(portalQuestionMessages.id, row.id));
    }

    await tx
      .update(portalQuestions)
      .set({ status: 'responded', respondedAt: new Date() })
      .where(eq(portalQuestions.id, q.id));

    return { messageId: row.id };
  });
}

// ── Question attachments: authorized read paths ─────────────────────
// The table has no tenant_id — isolation always hops through the
// parent question row.

async function loadQuestionAttachment(tenantId: string, questionId: string, attachmentId: string) {
  const [row] = await db.select({
    a: portalQuestionAttachments,
    q: portalQuestions,
  }).from(portalQuestionAttachments)
    .innerJoin(portalQuestions, eq(portalQuestionAttachments.questionId, portalQuestions.id))
    .where(and(
      eq(portalQuestionAttachments.id, attachmentId),
      eq(portalQuestionAttachments.questionId, questionId),
      eq(portalQuestions.tenantId, tenantId),
    ))
    .limit(1);
  if (!row) throw AppError.notFound('Attachment not found');
  return row;
}

async function downloadStoredAttachment(tenantId: string, a: typeof portalQuestionAttachments.$inferSelect) {
  const provider = await getProviderForTenant(tenantId);
  const buffer = await provider.download(a.storageKey);
  return {
    buffer,
    filename: a.filename,
    mimeType: a.mimeType ?? 'application/octet-stream',
  };
}

// Contact download: same visibility guards as reading the question.
export async function getQuestionAttachmentForContact(args: {
  tenantId: string;
  contactId: string;
  questionId: string;
  attachmentId: string;
  /** When set (Vibe PM peer requests), the question must belong to this company. */
  companyId?: string;
}) {
  const { a, q } = await loadQuestionAttachment(args.tenantId, args.questionId, args.attachmentId);
  if (args.companyId && q.companyId !== args.companyId) throw AppError.notFound('Attachment not found');
  if (q.assignedContactId && q.assignedContactId !== args.contactId) {
    throw AppError.forbidden('You are not assigned this question');
  }
  if (!q.assignedContactId) {
    await ensureContactLinkedToCompany(args.tenantId, args.contactId, q.companyId);
  }
  if (!q.notifiedAt) throw AppError.notFound('Attachment not found');
  return downloadStoredAttachment(args.tenantId, a);
}

// Staff download: tenant scoping only (staff router already gates
// client-type users and readonly writes).
export async function getQuestionAttachmentForStaff(tenantId: string, questionId: string, attachmentId: string) {
  const { a } = await loadQuestionAttachment(tenantId, questionId, attachmentId);
  return downloadStoredAttachment(tenantId, a);
}

// 11.1 — bulk-ask: create the same body against many transactions.
// Honors the deferred-notification pattern (no notified_at set).
export interface BulkAskInput {
  companyId: string;
  body: string;
  transactionIds: string[];
  assignedContactId?: string | null;
}

export async function bulkAsk(
  tenantId: string,
  bookkeeperUserId: string,
  input: BulkAskInput,
): Promise<{ created: number }> {
  if (!input.body || !input.body.trim()) throw AppError.badRequest('Body required');
  if (!input.transactionIds || input.transactionIds.length === 0) {
    throw AppError.badRequest('Select at least one transaction');
  }
  if (input.transactionIds.length > 200) {
    throw AppError.badRequest('Bulk ask is limited to 200 transactions per batch');
  }
  await ensureCompanyInTenant(tenantId, input.companyId);
  if (input.assignedContactId) {
    await ensureContactLinkedToCompany(tenantId, input.assignedContactId, input.companyId);
  }
  await assertTransactionsInCompany(tenantId, input.companyId, input.transactionIds);
  const period = currentClosePeriod();
  const rows = input.transactionIds.map((txnId) => ({
    tenantId,
    companyId: input.companyId,
    transactionId: txnId,
    splitLineId: null,
    assignedContactId: input.assignedContactId ?? null,
    body: input.body.trim(),
    status: 'open',
    createdBy: bookkeeperUserId,
    currentClosePeriod: period,
  }));
  const inserted = await db.insert(portalQuestions).values(rows).returning({ id: portalQuestions.id });
  await auditLog(tenantId, 'create', 'portal_question_bulk', null, null, { count: inserted.length, companyId: input.companyId });
  return { created: inserted.length };
}

// 11.6 — bookkeeper follow-up after client responded. Reply +
// flip status back to 'open' so it shows as actionable on the
// client side.
export async function bookkeeperFollowUp(
  tenantId: string,
  bookkeeperUserId: string,
  questionId: string,
  body: string,
): Promise<{ messageId: string }> {
  const result = await bookkeeperReply(tenantId, bookkeeperUserId, questionId, body);
  await db
    .update(portalQuestions)
    .set({ status: 'open' })
    .where(and(eq(portalQuestions.tenantId, tenantId), eq(portalQuestions.id, questionId)));
  return result;
}

// 11.7 — contact-initiated question (Questions-for-Us). Created
// with status='responded' so it lands directly in the bookkeeper
// "needs attention" view, with the contact's body as the first
// message rather than the question text (the question body is
// generated as a one-line summary).
export interface ContactAskInput {
  companyId: string;
  body: string;
  transactionId?: string | null;
}

export async function contactAsk(
  tenantId: string,
  contactId: string,
  input: ContactAskInput,
): Promise<{ id: string }> {
  if (!input.body || !input.body.trim()) throw AppError.badRequest('Body required');
  await ensureContactLinkedToCompany(tenantId, contactId, input.companyId);

  // Questions-for-Us must be granted for this company; the route comment
  // always promised this, the service now enforces it.
  const grant = await db
    .select({ on: portalContactCompanies.questionsForUsAccess })
    .from(portalContactCompanies)
    .where(and(
      eq(portalContactCompanies.contactId, contactId),
      eq(portalContactCompanies.companyId, input.companyId),
    ))
    .limit(1);
  if (!grant[0]?.on) {
    throw AppError.forbidden('Asking questions is not enabled for your account', 'QUESTIONS_NOT_ENABLED');
  }

  // The transaction id is client-supplied: it must be a transaction of this
  // tenant and company, or a client could attach a question to another
  // client's books.
  if (input.transactionId) {
    const txn = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(and(
        eq(transactions.id, input.transactionId),
        eq(transactions.tenantId, tenantId),
        eq(transactions.companyId, input.companyId),
      ))
      .limit(1);
    if (txn.length === 0) throw AppError.notFound('Transaction not found');
  }

  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(portalQuestions)
      .values({
        tenantId,
        companyId: input.companyId,
        transactionId: input.transactionId ?? null,
        assignedContactId: contactId,
        body: input.body.trim().slice(0, 200),
        status: 'responded',
        createdBy: contactId,
        currentClosePeriod: currentClosePeriod(),
        // Already "released" — bookkeeper can see immediately.
        notifiedAt: new Date(),
        respondedAt: new Date(),
      })
      .returning({ id: portalQuestions.id });

    const row = inserted[0];
    if (!row) throw AppError.badRequest('Insert failed');

    await tx.insert(portalQuestionMessages).values({
      questionId: row.id,
      senderType: 'contact',
      senderId: contactId,
      body: input.body.trim(),
    });

    return { id: row.id };
  });
}

// ── Templates (11.2) ─────────────────────────────────────────────

export interface TemplateInput {
  title: string;
  body: string;
  companyId?: string | null;
  variables?: string[];
}

export async function listTemplates(tenantId: string, companyId?: string) {
  const filters: ReturnType<typeof eq>[] = [eq(portalQuestionTemplates.tenantId, tenantId)];
  if (companyId) {
    // company-scoped query: include practice templates (companyId IS NULL) and
    // company-specific overrides.
    filters.push(
      sql`(${portalQuestionTemplates.companyId} IS NULL OR ${portalQuestionTemplates.companyId} = ${companyId})` as unknown as ReturnType<typeof eq>,
    );
  }
  return db
    .select()
    .from(portalQuestionTemplates)
    .where(and(...filters))
    .orderBy(portalQuestionTemplates.title);
}

export async function createTemplate(
  tenantId: string,
  bookkeeperUserId: string,
  input: TemplateInput,
): Promise<{ id: string }> {
  if (!input.title?.trim() || !input.body?.trim()) throw AppError.badRequest('Title and body required');
  if (input.companyId) await ensureCompanyInTenant(tenantId, input.companyId);
  const inserted = await db
    .insert(portalQuestionTemplates)
    .values({
      tenantId,
      companyId: input.companyId ?? null,
      title: input.title.trim(),
      body: input.body.trim(),
      variablesJsonb: input.variables ?? [],
      createdBy: bookkeeperUserId,
    })
    .returning({ id: portalQuestionTemplates.id });
  const row = inserted[0];
  if (!row) throw AppError.badRequest('Insert failed');
  return { id: row.id };
}

export async function updateTemplate(
  tenantId: string,
  templateId: string,
  bookkeeperUserId: string,
  input: Partial<TemplateInput>,
): Promise<void> {
  const before = await db.query.portalQuestionTemplates.findFirst({
    where: and(eq(portalQuestionTemplates.tenantId, tenantId), eq(portalQuestionTemplates.id, templateId)),
  });
  if (!before) throw AppError.notFound('Template not found');
  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (input.title !== undefined) patch['title'] = input.title.trim();
  if (input.body !== undefined) patch['body'] = input.body.trim();
  if (input.variables !== undefined) patch['variablesJsonb'] = input.variables;
  if (input.companyId !== undefined) {
    if (input.companyId) await ensureCompanyInTenant(tenantId, input.companyId);
    patch['companyId'] = input.companyId;
  }
  await db.update(portalQuestionTemplates).set(patch).where(eq(portalQuestionTemplates.id, templateId));
  await auditLog(tenantId, 'update', 'portal_question_template', templateId, before, patch, bookkeeperUserId);
}

export async function deleteTemplate(
  tenantId: string,
  templateId: string,
  bookkeeperUserId: string,
): Promise<void> {
  const before = await db.query.portalQuestionTemplates.findFirst({
    where: and(eq(portalQuestionTemplates.tenantId, tenantId), eq(portalQuestionTemplates.id, templateId)),
  });
  if (!before) throw AppError.notFound('Template not found');
  await db.delete(portalQuestionTemplates).where(eq(portalQuestionTemplates.id, templateId));
  await auditLog(tenantId, 'delete', 'portal_question_template', templateId, before, null, bookkeeperUserId);
}

// 11.2 variable substitution. Variables not present in `vars` are
// left as literal `{name}` so the bookkeeper notices and edits.
export function renderTemplate(body: string, vars: Record<string, string>): string {
  return body.replace(/\{(\w+)\}/g, (m, key: string) => {
    const v = vars[key];
    return v === undefined ? m : String(v);
  });
}

// ── Recurring schedules (11.4) ───────────────────────────────────

export interface RecurringInput {
  companyId: string;
  templateBody: string;
  cadence: 'monthly' | 'quarterly' | 'custom';
  dayOfPeriod: number;
  startDate: string;
}

function nextFireFor(cadence: 'monthly' | 'quarterly' | 'custom', dayOfPeriod: number, after: Date): string {
  const d = new Date(after);
  d.setUTCHours(0, 0, 0, 0);
  if (cadence === 'monthly') {
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, dayOfPeriod));
    return next.toISOString().slice(0, 10);
  }
  if (cadence === 'quarterly') {
    const month = d.getUTCMonth();
    const nextQuarterMonth = Math.floor(month / 3) * 3 + 3; // 0,3,6,9 → 3,6,9,12
    const next = new Date(Date.UTC(d.getUTCFullYear(), nextQuarterMonth, dayOfPeriod));
    return next.toISOString().slice(0, 10);
  }
  // 'custom' — caller manages nextFire externally; default to +30 days.
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 30));
  return next.toISOString().slice(0, 10);
}

export async function createRecurring(
  tenantId: string,
  input: RecurringInput,
): Promise<{ id: string }> {
  await ensureCompanyInTenant(tenantId, input.companyId);
  const inserted = await db
    .insert(portalRecurringQuestionSchedules)
    .values({
      tenantId,
      companyId: input.companyId,
      templateBody: input.templateBody.trim(),
      cadence: input.cadence,
      dayOfPeriod: String(input.dayOfPeriod),
      nextFire: input.startDate,
      active: true,
    })
    .returning({ id: portalRecurringQuestionSchedules.id });
  const row = inserted[0];
  if (!row) throw AppError.badRequest('Insert failed');
  return { id: row.id };
}

export async function listRecurring(tenantId: string) {
  return db
    .select()
    .from(portalRecurringQuestionSchedules)
    .where(eq(portalRecurringQuestionSchedules.tenantId, tenantId))
    .orderBy(portalRecurringQuestionSchedules.nextFire);
}

export async function pauseRecurring(tenantId: string, id: string, active: boolean) {
  await db
    .update(portalRecurringQuestionSchedules)
    .set({ active })
    .where(
      and(
        eq(portalRecurringQuestionSchedules.tenantId, tenantId),
        eq(portalRecurringQuestionSchedules.id, id),
      ),
    );
}

// Scheduler tick — call on a 1h cadence from the worker. Fires every
// active recurring schedule whose nextFire <= today, advances nextFire,
// and creates a portal_questions row tied to the system user (no
// human createdBy).
export async function tickRecurring(): Promise<{ fired: number }> {
  const today = new Date().toISOString().slice(0, 10);
  const due = await db
    .select()
    .from(portalRecurringQuestionSchedules)
    .where(
      and(
        eq(portalRecurringQuestionSchedules.active, true),
        lte(portalRecurringQuestionSchedules.nextFire, today),
      ),
    );

  let fired = 0;
  for (const sched of due) {
    await db.transaction(async (tx) => {
      await tx.insert(portalQuestions).values({
        tenantId: sched.tenantId,
        companyId: sched.companyId,
        transactionId: null,
        assignedContactId: null,
        body: sched.templateBody,
        status: 'open',
        createdBy: sched.tenantId, // system marker — no real user
        currentClosePeriod: currentClosePeriod(),
      });
      const next = nextFireFor(
        sched.cadence as 'monthly' | 'quarterly' | 'custom',
        Number(sched.dayOfPeriod),
        new Date(`${sched.nextFire}T00:00:00Z`),
      );
      await tx
        .update(portalRecurringQuestionSchedules)
        .set({ nextFire: next, updatedAt: new Date() })
        .where(eq(portalRecurringQuestionSchedules.id, sched.id));
    });
    fired++;
  }
  return { fired };
}

// 12.2 — append a portal-question response to a transaction's memo.
// Format follows the build-plan convention: `//<existing>// [response]`.
// Returns the updated memo.
export async function appendResponseToMemo(
  tenantId: string,
  bookkeeperUserId: string,
  args: { questionId: string; messageId: string },
): Promise<{ memo: string }> {
  const q = await db.query.portalQuestions.findFirst({
    where: and(
      eq(portalQuestions.tenantId, tenantId),
      eq(portalQuestions.id, args.questionId),
    ),
  });
  if (!q) throw AppError.notFound('Question not found');
  if (!q.transactionId) throw AppError.badRequest('Question is not attached to a transaction');

  const m = await db.query.portalQuestionMessages.findFirst({
    where: and(
      eq(portalQuestionMessages.id, args.messageId),
      eq(portalQuestionMessages.questionId, args.questionId),
    ),
  });
  if (!m) throw AppError.notFound('Message not found');

  const txn = await db.query.transactions.findFirst({
    where: and(eq(transactions.tenantId, tenantId), eq(transactions.id, q.transactionId)),
  });
  if (!txn) throw AppError.notFound('Transaction not found');

  const prior = txn.memo ?? '';
  const next = prior
    ? `${prior}\n//Comment// ${m.body.trim()}`
    : `//Comment// ${m.body.trim()}`;

  await db
    .update(transactions)
    .set({ memo: next })
    .where(eq(transactions.id, q.transactionId));

  await auditLog(
    tenantId,
    'update',
    'transaction',
    q.transactionId,
    { memo: prior },
    { memo: next, fromQuestionId: q.id, fromMessageId: m.id },
    bookkeeperUserId,
  );
  return { memo: next };
}

// Cross-tenant variant — the scheduler tick runs this so orphans
// across every tenant are picked up without us iterating tenants in
// the worker. Returns the total count cleaned.
export async function resolveOrphansAllTenants(): Promise<number> {
  const orphaned = await db
    .select({ id: portalQuestions.id })
    .from(portalQuestions)
    .leftJoin(transactions, eq(portalQuestions.transactionId, transactions.id))
    .where(
      and(
        sql`${portalQuestions.status} != 'resolved'`,
        sql`${portalQuestions.transactionId} IS NOT NULL`,
        sql`${transactions.id} IS NULL`,
      ),
    );
  if (orphaned.length === 0) return 0;
  await db
    .update(portalQuestions)
    .set({ status: 'resolved', resolvedAt: new Date() })
    .where(inArray(portalQuestions.id, orphaned.map((o) => o.id)));
  return orphaned.length;
}

// 10.8 — auto-resolve when the underlying transaction is gone.
// Called from the existing transaction void/delete path; can also
// run on demand as a periodic cleaner.
export async function resolveOrphans(tenantId: string): Promise<number> {
  const orphaned = await db
    .select({ id: portalQuestions.id, transactionId: portalQuestions.transactionId })
    .from(portalQuestions)
    .leftJoin(transactions, eq(portalQuestions.transactionId, transactions.id))
    .where(
      and(
        eq(portalQuestions.tenantId, tenantId),
        sql`${portalQuestions.status} != 'resolved'`,
        sql`${portalQuestions.transactionId} IS NOT NULL`,
        sql`${transactions.id} IS NULL`,
      ),
    );

  if (orphaned.length === 0) return 0;
  await db
    .update(portalQuestions)
    .set({ status: 'resolved', resolvedAt: new Date() })
    .where(inArray(portalQuestions.id, orphaned.map((o) => o.id)));

  return orphaned.length;
}
