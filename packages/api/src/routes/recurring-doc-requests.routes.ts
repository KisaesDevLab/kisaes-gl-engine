// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import { z } from 'zod';
import {
  recurringDocRequestCreateSchema,
  recurringDocRequestUpdateSchema,
  documentRequestListFiltersSchema,
  oneOffDocRequestCreateSchema,
  RECURRING_FREQUENCIES,
  type RecurringFrequency,
  can,
} from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { requireResource, resolvePermissionsForRequest } from '../middleware/permission.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import * as svc from '../services/recurring-doc-request.service.js';
import * as remind from '../services/portal-reminders.service.js';
import * as flags from '../services/feature-flags.service.js';
import * as stmtRouting from '../services/statement-routing.service.js';

// RECURRING_DOC_REQUESTS_V1 — bookkeeper-side admin for the calendar-
// cadence document-request feature. Two routers under the same prefix:
//   /api/v1/practice/recurring-doc-requests  → standing rules CRUD
//   /api/v1/practice/document-requests       → issued-instance grid

export const recurringDocRequestsRouter = Router();
recurringDocRequestsRouter.use(authenticate);

// Common gate: client user_type doesn't see this; readonly can read but not write;
// feature flag must be on for this tenant.
recurringDocRequestsRouter.use(async (req, _res, next) => {
  if (req.userType === 'client') throw AppError.notFound('Feature not available');
  if (req.userRole === 'readonly' && req.method !== 'GET') {
    throw AppError.forbidden('Read-only role cannot manage document requests');
  }
  const enabled = await flags.isEnabled(req.tenantId, 'RECURRING_DOC_REQUESTS_V1');
  if (!enabled) throw AppError.notFound('Feature not enabled');
  next();
});
// Permission matrix (practice-permission-matrix-v1): this Practice router follows the
// 'contacts' resource, view for GET and full for everything else. After the gate above,
// so its answers (404 for client users, flag off) stay as they were.
// Two routes here serve the Receipts Inbox, whose own router follows
// 'attachments': routing a statement receipt needs attachments (full), and
// the bank connection list is read by both screens, so either resource opens it.
const followContacts = requireResource('contacts');
const followAttachments = requireResource('attachments');
recurringDocRequestsRouter.use(async (req, res, next) => {
  if (req.path.startsWith('/portal-receipts/')) return followAttachments(req, res, next);
  if (req.path === '/bank-connections') {
    const perms = await resolvePermissionsForRequest(req);
    if (can(perms, 'contacts', 'read') || can(perms, 'attachments', 'read')) return next();
    throw AppError.forbidden('You do not have permission for this feature', 'PERMISSION_DENIED');
  }
  return followContacts(req, res, next);
});

// ── Standing rules CRUD ─────────────────────────────────────────

recurringDocRequestsRouter.get('/recurring-doc-requests', async (req, res) => {
  const list = await svc.listRules(req.tenantId);
  res.json({ rules: list });
});

recurringDocRequestsRouter.post(
  '/recurring-doc-requests',
  validate(recurringDocRequestCreateSchema),
  async (req, res) => {
    const result = await svc.createRule(req.tenantId, req.userId, req.body);
    res.status(201).json(result);
  },
);

recurringDocRequestsRouter.patch(
  '/recurring-doc-requests/:id',
  validate(recurringDocRequestUpdateSchema),
  async (req, res) => {
    await svc.updateRule(req.tenantId, req.userId, req.params['id']!, req.body);
    res.json({ ok: true });
  },
);

// Hard delete. Historical issued document_requests rows are preserved
// (recurring_id FK is ON DELETE SET NULL) so the audit trail isn't
// lost; pausing is the PATCH { active: false } path.
recurringDocRequestsRouter.delete('/recurring-doc-requests/:id', async (req, res) => {
  await svc.deleteRule(req.tenantId, req.userId, req.params['id']!);
  res.json({ ok: true });
});

// "Send now" — issue the current-period request immediately and send
// the opener. If this period's request already exists and is still
// pending, send a forced nudge instead so the button always results in
// outreach. Closed (received/cancelled) periods are reported back
// without sending anything.
recurringDocRequestsRouter.post('/recurring-doc-requests/:id/send-now', async (req, res) => {
  const issue = await svc.issueNow(req.tenantId, req.userId, req.params['id']!);
  if (issue.outcome === 'issued') {
    const sendResult = await remind.sendOpenerForDocRequest(req.tenantId, issue.requestId);
    res.json({ result: 'issued', sendResult, requestId: issue.requestId, periodLabel: issue.periodLabel });
    return;
  }
  if (issue.outcome === 'already_pending') {
    // Racing the 5-minute scheduler: if this period's request was
    // created moments ago, the scheduler just sent the opener — a
    // forced nudge on top would double-email the contact. Report
    // instead of sending.
    const ageMs = Date.now() - new Date(issue.createdAt).getTime();
    if (ageMs < 10 * 60 * 1000) {
      res.json({ result: 'just_issued', requestId: issue.requestId, periodLabel: issue.periodLabel });
      return;
    }
    const sendResult = await remind.forceNudgeForDocRequest(req.tenantId, issue.requestId, req.userId);
    res.json({ result: 'reminded', sendResult, requestId: issue.requestId, periodLabel: issue.periodLabel });
    return;
  }
  res.json({ result: 'already_closed', status: issue.status, requestId: issue.requestId, periodLabel: issue.periodLabel });
});

const previewSchema = z.object({
  cadenceKind: z.enum(['frequency', 'cron']).default('frequency'),
  frequency: z.enum(RECURRING_FREQUENCIES).default('monthly'),
  intervalValue: z.number().int().min(1).max(12).default(1),
  dayOfMonth: z.number().int().min(1).max(28).nullable().optional(),
  cronExpression: z.string().min(1).max(120).nullable().optional(),
  cronTimezone: z.string().max(64).nullable().optional(),
  startAt: z.string().datetime().optional(),
  count: z.number().int().min(1).max(12).default(3),
});

recurringDocRequestsRouter.post(
  '/recurring-doc-requests/preview',
  validate(previewSchema),
  (req, res) => {
    const body = req.body as z.infer<typeof previewSchema>;
    const out = svc.previewNext(
      body.cadenceKind,
      body.frequency as RecurringFrequency,
      body.intervalValue,
      body.dayOfMonth ?? null,
      body.cronExpression ?? null,
      body.cronTimezone ?? null,
      body.startAt ? new Date(body.startAt) : undefined,
      body.count,
    );
    res.json({ next: out });
  },
);

// ── Issued document_requests grid + actions ─────────────────────

recurringDocRequestsRouter.get('/document-requests', async (req, res) => {
  const filters = documentRequestListFiltersSchema.parse(req.query);
  const result = await svc.listOpenRequests(req.tenantId, filters);
  res.json(result);
});

// One-off request: create a single request (no standing rule) and send
// the opener right away — the same opener a rule's issuance sends. The
// request then lives in the Open requests grid like any other: nudges on
// the firm's doc-request reminder schedule, unread on upload, cancel /
// mark received by hand.
recurringDocRequestsRouter.post(
  '/document-requests',
  validate(oneOffDocRequestCreateSchema),
  async (req, res) => {
    const { id } = await svc.createOneOffRequest(req.tenantId, req.userId, req.body);
    const sendResult = await remind.sendOpenerForDocRequest(req.tenantId, id);
    res.status(201).json({ requestId: id, sendResult });
  },
);

recurringDocRequestsRouter.get('/document-requests/dashboard', async (req, res) => {
  const counts = await svc.dashboardCounts(req.tenantId);
  res.json(counts);
});

recurringDocRequestsRouter.get('/document-requests/:id/sends', async (req, res) => {
  const sends = await svc.listSendsForRequest(req.tenantId, req.params['id']!);
  res.json({ sends });
});

recurringDocRequestsRouter.post('/document-requests/:id/remind', async (req, res) => {
  const result = await remind.forceNudgeForDocRequest(
    req.tenantId,
    req.params['id']!,
    req.userId,
  );
  if (result === 'not_found') throw AppError.notFound('Document request not found');
  res.json({ result });
});

recurringDocRequestsRouter.post('/document-requests/:id/mark-received', async (req, res) => {
  await svc.markReceivedManually(req.tenantId, req.userId, req.params['id']!);
  res.json({ ok: true });
});

recurringDocRequestsRouter.post('/document-requests/:id/cancel', async (req, res) => {
  await svc.cancelRequest(req.tenantId, req.userId, req.params['id']!);
  res.json({ ok: true });
});

// Staff acknowledgement of a client submission — clears the "unread"
// badge for one request, or (mark-all) for every unread submission in
// the tenant / for one contact.
recurringDocRequestsRouter.post('/document-requests/:id/mark-reviewed', async (req, res) => {
  await svc.markReviewed(req.tenantId, req.userId, req.params['id']!);
  res.json({ ok: true });
});

const markAllReviewedSchema = z.object({
  contactId: z.string().uuid().optional(),
});
recurringDocRequestsRouter.post(
  '/document-requests/mark-all-reviewed',
  validate(markAllReviewedSchema),
  async (req, res) => {
    const count = await svc.markAllReviewed(req.tenantId, req.userId, req.body.contactId);
    res.json({ ok: true, count });
  },
);

// Per-contact rollup for the ContactDetailPage panel.
recurringDocRequestsRouter.get('/contacts/:contactId/document-requests', async (req, res) => {
  const items = await svc.listForContactDetail(req.tenantId, req.params['contactId']!);
  res.json({ items });
});

// STATEMENT_AUTO_IMPORT_V1 — list the firm's bank connections so the
// rule editor can populate its picker. Read-only, tenant-scoped.
// Carries the backing GL account: manual connections are all named
// "Statement Import" with no mask, so without the account the picker
// showed identical options and a card statement was bound to Cash.
recurringDocRequestsRouter.get('/bank-connections', async (req, res) => {
  const rows = await svc.listBankConnections(req.tenantId);
  res.json({
    connections: rows.map(({ id, institutionName, mask, companyId, accountName, accountNumber, accountType }) => (
      { id, institutionName, mask, companyId, accountName, accountNumber, accountType })),
  });
});

// STATEMENT_AUTO_IMPORT_V1 — manual route action for a receipt that
// landed in awaits_routing. The CPA picks the bank connection from
// the inbox and the parsed transactions land in bank_feed_items.
const manualRouteSchema = z.object({
  bankConnectionId: z.string().uuid(),
});
recurringDocRequestsRouter.post(
  '/portal-receipts/:receiptId/route-statement',
  validate(manualRouteSchema),
  async (req, res) => {
    const result = await stmtRouting.manualRouteStatement(
      req.tenantId,
      req.userId,
      req.params['receiptId']!,
      req.body.bankConnectionId,
    );
    res.json(result);
  },
);
