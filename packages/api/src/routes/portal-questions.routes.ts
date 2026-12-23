// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import { requireResource } from '../middleware/permission.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import * as svc from '../services/portal-question.service.js';
import { pickEnum } from '../utils/list-query.js';

// VIBE_MYBOOKS_PRACTICE_BUILD_PLAN Phase 10 — bookkeeper-side
// Question CRUD endpoints. Mounted at /api/v1/practice/portal/questions.

export const portalQuestionsRouter = Router();
portalQuestionsRouter.use(authenticate);

portalQuestionsRouter.use((req, _res, next) => {
  if (req.userType === 'client') {
    throw AppError.notFound('Feature not available');
  }
  if (req.userRole === 'readonly' && req.method !== 'GET') {
    throw AppError.forbidden('Read-only role cannot manage questions');
  }
  next();
});
// Permission matrix (practice-permission-matrix-v1): this Practice router follows the
// 'contacts' resource, view for GET and full for everything else. After the gate above,
// so its answers (404 for client users, flag off) stay as they were.
portalQuestionsRouter.use(requireResource('contacts'));

const createSchema = z.object({
  companyId: z.string().uuid(),
  body: z.string().min(1).max(4000),
  transactionId: z.string().uuid().nullable().optional(),
  splitLineId: z.string().uuid().nullable().optional(),
  assignedContactId: z.string().uuid().nullable().optional(),
});

portalQuestionsRouter.get('/', async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const result = await svc.listForBookkeeper(req.tenantId, {
    status: (q['status'] as 'open' | 'viewed' | 'responded' | 'resolved' | 'unresolved' | 'all' | undefined),
    companyId: q['companyId'],
    assignedContactId: q['contactId'],
    transactionId: q['transactionId'],
    closePeriod: q['closePeriod'],
    sortBy: pickEnum(q['sortBy'], svc.QUESTION_SORT_KEYS),
    sortDir: pickEnum(q['sortDir'], ['asc', 'desc'] as const),
    limit: q['limit'] ? Number(q['limit']) : undefined,
    offset: q['offset'] ? Number(q['offset']) : undefined,
  });
  // Preserve legacy `{ questions }` shape alongside new pagination meta
  // so existing frontend hooks keep working.
  res.json({ questions: result.data, total: result.total, limit: result.limit, offset: result.offset });
});

portalQuestionsRouter.get('/pending-batches', async (req, res) => {
  const batches = await svc.listPendingBatches(req.tenantId);
  res.json({ batches });
});

portalQuestionsRouter.post('/pending-batches/mark-notified', async (req, res) => {
  const ids = (req.body?.questionIds ?? []) as unknown;
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string')) {
    throw AppError.badRequest('questionIds must be string[]');
  }
  // Releasing now actually emails the people who can answer, instead of
  // only stamping notified_at and hoping the client logs in.
  const result = await svc.sendQuestionNotices(req.tenantId, ids as string[], req.userId);
  res.json({ ok: true, ...result });
});

portalQuestionsRouter.get('/:id', async (req, res) => {
  const q = await svc.getQuestionForBookkeeper(req.tenantId, req.params['id']!);
  res.json({ question: q });
});

// Download a client-answer attachment (staff side).
portalQuestionsRouter.get('/:id/attachments/:attachmentId/download', async (req, res) => {
  const file = await svc.getQuestionAttachmentForStaff(req.tenantId, req.params['id']!, req.params['attachmentId']!);
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/[\r\n"]/g, '_')}"`);
  res.send(file.buffer);
});

portalQuestionsRouter.post('/', validate(createSchema), async (req, res) => {
  const result = await svc.createQuestion(req.tenantId, req.userId, req.body);
  res.status(201).json(result);
});

const replySchema = z.object({ body: z.string().min(1).max(4000) });

portalQuestionsRouter.post('/:id/replies', validate(replySchema), async (req, res) => {
  const result = await svc.bookkeeperReply(req.tenantId, req.userId, req.params['id']!, req.body.body);
  res.status(201).json(result);
});

portalQuestionsRouter.post('/:id/resolve', async (req, res) => {
  await svc.resolveQuestion(req.tenantId, req.userId, req.params['id']!);
  res.json({ ok: true });
});

const followUpSchema = z.object({ body: z.string().min(1).max(4000) });
portalQuestionsRouter.post('/:id/follow-up', validate(followUpSchema), async (req, res) => {
  const result = await svc.bookkeeperFollowUp(req.tenantId, req.userId, req.params['id']!, req.body.body);
  res.status(201).json(result);
});

const bulkAskSchema = z.object({
  companyId: z.string().uuid(),
  body: z.string().min(1).max(4000),
  transactionIds: z.array(z.string().uuid()).min(1).max(200),
  assignedContactId: z.string().uuid().nullable().optional(),
});
portalQuestionsRouter.post('/bulk', validate(bulkAskSchema), async (req, res) => {
  const result = await svc.bulkAsk(req.tenantId, req.userId, req.body);
  res.status(201).json(result);
});

// ── Templates (11.2) ─────────────────────────────────────────────

const templateRouter = Router();

const createTemplateSchema = z.object({
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(4000),
  companyId: z.string().uuid().nullable().optional(),
  variables: z.array(z.string()).optional(),
});
const updateTemplateSchema = createTemplateSchema.partial();

templateRouter.get('/', async (req, res) => {
  const companyId = req.query['companyId'] as string | undefined;
  const list = await svc.listTemplates(req.tenantId, companyId);
  res.json({ templates: list });
});
templateRouter.post('/', validate(createTemplateSchema), async (req, res) => {
  const result = await svc.createTemplate(req.tenantId, req.userId, req.body);
  res.status(201).json(result);
});
templateRouter.put('/:id', validate(updateTemplateSchema), async (req, res) => {
  await svc.updateTemplate(req.tenantId, req.params['id']!, req.userId, req.body);
  res.json({ ok: true });
});
templateRouter.delete('/:id', async (req, res) => {
  await svc.deleteTemplate(req.tenantId, req.params['id']!, req.userId);
  res.json({ ok: true });
});

portalQuestionsRouter.use('/templates', templateRouter);

// ── Recurring schedules (11.4) ──────────────────────────────────

const recurringRouter = Router();

const createRecurringSchema = z.object({
  companyId: z.string().uuid(),
  templateBody: z.string().min(1).max(4000),
  cadence: z.enum(['monthly', 'quarterly', 'custom']),
  dayOfPeriod: z.number().int().min(1).max(31),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

recurringRouter.get('/', async (req, res) => {
  const list = await svc.listRecurring(req.tenantId);
  res.json({ schedules: list });
});
recurringRouter.post('/', validate(createRecurringSchema), async (req, res) => {
  const result = await svc.createRecurring(req.tenantId, req.body);
  res.status(201).json(result);
});
recurringRouter.post('/:id/pause', async (req, res) => {
  await svc.pauseRecurring(req.tenantId, req.params['id']!, false);
  res.json({ ok: true });
});
recurringRouter.post('/:id/resume', async (req, res) => {
  await svc.pauseRecurring(req.tenantId, req.params['id']!, true);
  res.json({ ok: true });
});

portalQuestionsRouter.use('/recurring', recurringRouter);

// 12.2 — append client response to transaction memo.
portalQuestionsRouter.post('/:id/messages/:msgId/append-to-memo', async (req, res) => {
  const result = await svc.appendResponseToMemo(req.tenantId, req.userId, {
    questionId: req.params['id']!,
    messageId: req.params['msgId']!,
  });
  res.json(result);
});

// Cross-tenant orphan sweep (12.5) — admin-triggered for safety.
// The scheduler also runs this hourly per-tenant.
portalQuestionsRouter.post('/orphans/resolve', async (req, res) => {
  if (req.userRole !== 'owner' && !req.isSuperAdmin) throw AppError.forbidden('Owner role required');
  const count = await svc.resolveOrphans(req.tenantId);
  res.json({ resolvedCount: count });
});
