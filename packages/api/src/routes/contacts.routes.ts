// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { expectStamp, expectItemStamps } from '../services/stale-context.js';
import { Router } from 'express';
import { z } from 'zod';
import { createContactSchema, updateContactSchema, contactFiltersSchema, mergeContactsSchema, contactsImportSchema, bulkUpdateContactTypeSchema } from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { requireResource } from '../middleware/permission.js';
import { companyContext, importFenceForTenantLists } from '../middleware/company.js';
import { validate } from '../middleware/validate.js';
import { idempotent } from '../middleware/idempotent.js';
import * as contactsService from '../services/contacts.service.js';
import { aiOriginOf } from '../services/ai-origin.js';
import * as batchService from '../services/batch.service.js';
import * as checkPdfService from '../services/check-pdf.service.js';
import { parseLimit, parseOffset } from '../utils/pagination.js';
import { describe } from '../middleware/describe.js';
import { closingPasswordLimiter } from '../middleware/closing-password-limiter.js';
import { lockContextMiddleware } from '../services/lock-context.js';
import { agentReadCompany } from '../services/principal-context.js';

export const contactsRouter = Router();
contactsRouter.use(authenticate);
contactsRouter.use(requireResource('contacts'));
contactsRouter.use(importFenceForTenantLists); // U-310; P35.1 review E-M4: after the permission guard, so only a caller with the right sees the running batch.

const balanceDoc = 'Each contact carries its open balances (contact-balance-v1): openBalance (A/R: posted lines on the receivable account named for the contact, '
  + 'invoices less payments and credits) and oldestOpenDate (oldest posted invoice with a balance due), payableBalance and oldestOpenBillDate (A/P, bills). '
  + 'Money as 4-place decimal strings; void and deleted transactions are out; the request company (X-Company-Id) and rows without a company.';

contactsRouter.get('/', companyContext, describe({
  summary: 'List contacts',
  description: balanceDoc,
  query: contactFiltersSchema,
}), async (req, res) => {
  const filters = contactFiltersSchema.parse(req.query);
  // company-scope-v2: an AI connection lists its company's and shared contacts; people the whole file.
  const result = await contactsService.list(req.tenantId, filters, req.companyId, agentReadCompany(req));
  res.json(result);
});

// Idempotency-Key (idempotency-v1, U-18).
// companyContext (U-130): the price level and default invoice layout are
// checked against the request's company.
contactsRouter.post('/', companyContext, idempotent({
  successStatus: 201,
  replay: async (req, entity) => ({ contact: await contactsService.getById(req.tenantId, entity!.id) }),
}), validate(createContactSchema), async (req, res) => {
  const contact = await contactsService.create(req.tenantId, req.body, req.userId, req.companyId);
  res.status(201).json({ contact });
});

contactsRouter.get('/export', async (req, res) => {
  const csv = await contactsService.exportToCsv(req.tenantId, req.query['contactType'] as string | undefined);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="contacts.csv"');
  res.send(csv);
});

contactsRouter.post('/import', validate(contactsImportSchema), async (req, res) => {
  const result = await contactsService.importFromCsv(
    req.tenantId,
    req.body.contacts,
    req.body.contactType || 'customer',
    req.userId,
  );
  res.status(201).json({ imported: result.length, contacts: result });
});

// A merge repoints the duplicate's transactions of every date. When one is
// dated on or before the closing date it is a closed-period edit (U-47,
// merge-closing-date-v1): 423 TB_PERIOD_LOCKED without `closingPassword`,
// 403 CLOSING_PASSWORD_INVALID when wrong (rate limited, 429); nothing
// changes either way.
const mergeContactsBodyDoc = mergeContactsSchema.extend({
  closingPassword: z.string().optional().describe('closing-date password (closing-password-v1); needed when a moved transaction is in a closed period; never stored or echoed'),
});

contactsRouter.post('/merge', expectItemStamps('contacts', 'refuse'), closingPasswordLimiter, lockContextMiddleware, validate(mergeContactsSchema), describe({
  summary: 'Merge a duplicate contact into another (closing date enforced; merge-closing-date-v1)',
  description: 'report-refs-v1: saved reports (memorized, builder and standard) of every company that can see the kept contact now name it instead of the duplicate (version + 1), in the same transaction; the merge audit row counts them (after.moved.reportDefinitions, reportDefinitionsSkipped). projects-v1: the duplicate\'s projects move to the kept contact (renamed "Name (2)", "Name (3)" ... on a clash); response moved {projects, projectsRenamed}.',
  body: mergeContactsBodyDoc,
}), async (req, res) => {
  const result = await contactsService.merge(req.tenantId, req.body.sourceId, req.body.targetId, req.userId);
  // projects-v1: moved.projects (the duplicate's projects now under the kept customer; a clash renamed "Name (2)").
  const moved = contactsService.mergeMoved(result);
  res.json({ contact: result, moved: { projects: moved['projects'] ?? 0, projectsRenamed: moved['projectsRenamed'] ?? 0 } });
});

// Bulk-change the customer/vendor/both type on the selected contacts. Placed
// before /:id so the literal path wins over the param route.
contactsRouter.post('/bulk-type', expectItemStamps('contacts', 'drop'), validate(bulkUpdateContactTypeSchema), async (req, res) => {
  const result = await contactsService.bulkUpdateType(req.tenantId, req.body.ids, req.body.contactType, req.userId);
  res.json(result);
});

contactsRouter.get('/:id', companyContext, describe({
  summary: 'Get a contact',
  description: `${balanceDoc} mcp-pra3-v1: createdByAi, createdByAiAt, createdByAiAccepted and aiUnreviewed (an AI connection created it `
    + 'and no person has saved it since), from the audit trail.',
  params: z.object({ id: z.string().uuid() }),
}), async (req, res) => {
  const contact = await contactsService.getWithBalance(req.tenantId, req.params['id']!, req.companyId, agentReadCompany(req));
  res.json({ contact: { ...contact, ...(await aiOriginOf(req.tenantId, 'contact', req.params['id']!)) } });
});

contactsRouter.put('/:id', companyContext, idempotent({
  successStatus: 200,
  replay: async (req) => ({ contact: await contactsService.getById(req.tenantId, req.params['id']!) }),
}), expectStamp('contacts'), validate(updateContactSchema), async (req, res) => {
  const contact = await contactsService.update(req.tenantId, req.params['id']!, req.body, req.userId, req.companyId);
  res.json({ contact });
});

contactsRouter.delete('/:id', companyContext, expectStamp('contacts'), async (req, res) => {
  // PR-A3: a contact of another company in the tenant is 404 and stays active.
  const contact = await contactsService.deactivate(req.tenantId, req.params['id']!, req.userId, req.companyId);
  res.json({ contact });
});

// Category autofill for entry forms: the account to prefill when this contact
// is selected — the contact's configured default, else the category account
// from its most recent transaction. Delegates to the SHARED resolver that
// batch-entry and the bank feed also use, so behavior stays identical across
// surfaces. Read-only; rides the `contacts` permission. Returns
// { accountId: string | null, source: 'default' | 'recent' | null }.
contactsRouter.get('/:id/suggest-account', async (req, res) => {
  await contactsService.assertContactReadable(req.tenantId, req.params['id']!, agentReadCompany(req));
  const result = await batchService.suggestAccountForContact(req.tenantId, req.params['id']!);
  res.json(result);
});

// #10 envelope PDF addressed to this contact: company return address
// top-left, contact mailing address in the USPS read zone. Same renderer
// as the check-batch envelopes (POST /checks/envelopes).
contactsRouter.get('/:id/envelope', async (req, res) => {
  const pdf = await checkPdfService.generateContactEnvelopePdf(req.tenantId, req.params['id']!);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="envelope.pdf"');
  res.send(pdf);
});

// companyContext scopes the history to the active company (X-Company-Id),
// matching what the Transactions page shows for the same payee.
contactsRouter.get('/:id/transactions', companyContext, async (req, res) => {
  await contactsService.assertContactReadable(req.tenantId, req.params['id']!, agentReadCompany(req));
  const result = await contactsService.getTransactionHistory(req.tenantId, req.params['id']!, {
    limit: parseLimit(req.query['limit']),
    offset: parseOffset(req.query['offset']),
  }, req.companyId);
  res.json(result);
});
