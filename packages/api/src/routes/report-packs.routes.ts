// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Report Packs — bulk multi-report combined PDF.
//
// Mounted at /api/v1/reports alongside reportsRouter. Its sub-paths
// (/catalog, /packs*) don't collide with the report slugs, and this router
// keeps its own middleware chain so the guard is explicit.
//
// Permission note: the `reports` resource is declared writable:false in the
// shared permission catalog, so `can(perms,'reports','update'|'create'|
// 'delete')` can NEVER be satisfied (cap() limits reports to 'view'). Report
// packs perform no ledger mutation — they save config and render data the
// caller can already read — so every endpoint gates on reports:read.
//
// Tax Estimator (R4-01 / R4-10): a pack that contains the Tax Estimate section, and any
// run that rendered it (allow_tax_estimate), carries a taxpayer's personal return
// information. For those, every read and write here additionally requires the Tax
// Estimator gates (taxEstimateReportScope: session auth, not a client user, the
// tax_estimator resource, TAX_ESTIMATOR_V1, membership in the managing firm, tenant in
// D1 scope) and answers 404 otherwise — the pack is not listed, its config (taxpayer id)
// is not returned, it cannot be edited, copied, deleted or run, and the section cannot
// be added. A run that rendered the section is further readable only by the user who
// requested it, in the company it was run for (runs are otherwise tenant-scoped).

import { Router, type Request } from 'express';
import { z } from 'zod';
import { can, reportPackItemOptionsSchema } from '@kis-books/shared';
import { authenticate, requireSuperAdmin } from '../middleware/auth.js';
import { AppError } from '../utils/errors.js';
import { companyContext } from '../middleware/company.js';
import { requirePermission, resolvePermissionsForRequest } from '../middleware/permission.js';
import { expensiveOpLimiter } from '../middleware/expensive-op-limiter.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import * as packService from '../services/report-pack.service.js';
import * as templateService from '../services/report-pack-templates.service.js';
import { listActiveLetters } from '../services/report-letter.service.js';
import { getReportPackQueueHealth } from '../services/extraction/queue.js';
import { FINANCIAL_STATEMENT_REPORT_IDS, REPORT_CATALOG, TAX_ESTIMATOR_REPORT_IDS } from '@kis-books/shared';
import * as featureFlags from '../services/feature-flags.service.js';
import { taxEstimateReportScope } from '../middleware/tax-estimator-scope.js';

export const reportPacksRouter = Router();
reportPacksRouter.use(authenticate);
reportPacksRouter.use(companyContext);
// Path-scoped: this router mounts at /api/v1/reports BEFORE the main
// reports router, so a router-wide limiter here would double-count
// every fallthrough /reports/* request (halving the shared budget).
// All of this router's own routes live under /catalog, /letters, and
// /packs.
reportPacksRouter.use(['/catalog', '/letters', '/packs', '/pack-templates'], expensiveOpLimiter);

const readPerm = requirePermission('reports', 'read');

// ─── Tax Estimator gate (R4-01) ───
const taxGateCache = new WeakMap<Request, Promise<boolean>>();
/** Does this caller pass the Tax Estimator gates for the active tenant? (memoized per request) */
function passesTaxGate(req: Request): Promise<boolean> {
  let p = taxGateCache.get(req);
  if (!p) {
    p = taxEstimateReportScope(req).then((scope) => scope !== null);
    taxGateCache.set(req, p);
  }
  return p;
}
const packNotFound = () => AppError.notFound('Report pack not found');
const runNotFound = () => AppError.notFound('Report pack run not found');

/** Load a pack for any per-pack endpoint; a tax-bearing pack is 404 to callers outside the gate. */
async function loadGatedPack(req: Request, id: string) {
  const pack = await packService.getPack(req.tenantId, id);
  if (packService.hasTaxEstimateItem(pack.items) && !(await passesTaxGate(req))) throw packNotFound();
  return pack;
}

/** Financial Statements sections need both the Trial Balance and Financial Statements flags. */
async function financialStatementsEnabled(req: Request): Promise<boolean> {
  return (await featureFlags.isEnabled(req.tenantId, 'TRIAL_BALANCE_V1')) && (await featureFlags.isEnabled(req.tenantId, 'FINANCIAL_STATEMENTS_V1'));
}

/** The section cannot be added by a caller who could not see it in the catalog. */
async function assertItemsAllowed(req: Request, items: Array<{ reportId: string }>) {
  const fsItem = items.find((i) => FINANCIAL_STATEMENT_REPORT_IDS.includes(i.reportId));
  if (fsItem && !(await financialStatementsEnabled(req))) {
    throw AppError.badRequest(`Unknown report id: ${fsItem.reportId}`, 'PACK_UNKNOWN_REPORT');
  }
  if (!packService.hasTaxEstimateItem(items) || (await passesTaxGate(req))) return;
  const id = items.find((i) => TAX_ESTIMATOR_REPORT_IDS.includes(i.reportId))!.reportId;
  throw AppError.badRequest(`Unknown report id: ${id}`, 'PACK_UNKNOWN_REPORT');
}

/**
 * Load a run for status / download. Runs that rendered (or may render) the Tax Estimate
 * section — allow_tax_estimate, or the pack has the section — need the gate; one that
 * rendered it is readable only by its requester, in the run's company (R4-10).
 */
async function loadGatedRun(req: Request, runId: string) {
  const run = await packService.getRun(req.tenantId, runId);
  const taxPack = packService.hasTaxEstimateItem((await packService.packItemReportIds(run.packId)).map((reportId) => ({ reportId })));
  if (run.allowTaxEstimate || taxPack) {
    if (!(await passesTaxGate(req))) throw runNotFound();
    if (run.allowTaxEstimate && (run.requestedBy !== req.userId || run.companyId !== req.companyId)) throw runNotFound();
  }
  return run;
}

const packItemSchema = z.object({
  reportId: z.string().min(1),
  options: reportPackItemOptionsSchema.optional(),
});

const packBodySchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullable().optional(),
  periodPreset: z.enum(['this-month', 'last-month', 'qtd', 'last-quarter', 'ytd', 'last-year', 'custom']).optional(),
  customRangeStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  customRangeEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  asOfMode: z.enum(['range-end', 'custom']).optional(),
  asOfCustom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  defaultBasis: z.enum(['accrual', 'cash']).optional(),
  defaultTagId: z.string().uuid().nullable().optional(),
  coverPage: z.boolean().optional(),
  toc: z.boolean().optional(),
  pageNumbers: z.boolean().optional(),
  pageFooter: z.string().max(500).nullable().optional(),
  filenameTemplate: z.string().max(255).optional(),
  onError: z.enum(['skip', 'fail']).optional(),
  // Optional engagement letter (SSARS 21) to render as the pack's first
  // content section. null / omitted = no letter.
  letterId: z.string().uuid().nullable().optional(),
  items: z.array(packItemSchema).max(30),
});

// PUT also takes the stale stamp (report-packs-memorized-v1).
const packUpdateSchema = packBodySchema.extend({
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional()
    .describe('the pack\'s updatedAt as read; when sent and the pack changed since, 409 STALE {updatedAt}'),
});

const PACK_ITEM_DOC = 'Items: {reportId, options}. A `memorized-report` item names a saved report of the company in '
  + 'options.definitionId (required; a deleted, unknown or other-company id is 400 PACK_UNKNOWN_DEFINITION {index}) and may set '
  + 'options.ownPeriod (keep the report\'s own dates; default the pack\'s period). definitionId or ownPeriod on any other item '
  + 'is 400 VALIDATION_ERROR. An item naming an account hidden from the viewer is 403 SENSITIVE_ACCOUNT; a pack whose stored items '
  + 'name one can\'t be replaced, copied or deleted by that viewer (403 SENSITIVE_DEFINITION). ';
const PACK_REPLY_DOC = 'The reply is the pack with items[]; every item carries `missing` (true for a memorized-report item '
  + 'whose saved report was deleted; such a section is skipped when the pack is made until it is replaced or removed). An item '
  + 'naming an account hidden from the viewer is returned without options.accountId and with hiddenRefs: true.';

const runBodySchema = z.object({
  rangeStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  rangeEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).default({});

// ─── Catalog ───
// The Tax Estimator section (Phase 13) is listed only for callers who pass its gates.
reportPacksRouter.get('/catalog', readPerm, async (req, res) => {
  const taxOk = await passesTaxGate(req);
  const fsOk = await financialStatementsEnabled(req);
  res.json({
    catalog: REPORT_CATALOG.filter((d) => (taxOk || !TAX_ESTIMATOR_REPORT_IDS.includes(d.id)) && (fsOk || !FINANCIAL_STATEMENT_REPORT_IDS.includes(d.id))),
  });
});

// Active engagement letters, for the pack builder's letter picker. Read-only
// projection (id + name + type) — the full body/CRUD lives on the admin API.
reportPacksRouter.get('/letters', readPerm, async (_req, res) => {
  const letters = await listActiveLetters();
  res.json({ letters: letters.map((l) => ({ id: l.id, name: l.name, letterType: l.letterType })) });
});

// ─── Pack CRUD ───
reportPacksRouter.get('/packs', readPerm, async (req, res) => {
  const packs = await packService.listPacks(req.tenantId, req.companyId, { includeTaxEstimate: await passesTaxGate(req) });
  res.json({ packs });
});

reportPacksRouter.post('/packs', readPerm, validate(packBodySchema), describe({
  summary: 'Create a report pack',
  description: PACK_ITEM_DOC + PACK_REPLY_DOC,
}), async (req, res) => {
  await assertItemsAllowed(req, req.body.items);
  const pack = await packService.createPack(req.tenantId, req.companyId, req.userId, req.body);
  res.status(201).json(pack);
});

// Background-worker health (declared before '/packs/:id' so it isn't captured
// as a pack id). Reports whether Redis + a report-pack worker are reachable;
// when they aren't, packs still generate inline in the API.
reportPacksRouter.get('/packs/worker-health', readPerm, async (_req, res) => {
  const health = await getReportPackQueueHealth();
  res.json(health);
});

reportPacksRouter.get('/packs/:id', readPerm, describe({
  summary: 'Read a report pack',
  description: PACK_REPLY_DOC,
}), async (req, res) => {
  const pack = await loadGatedPack(req, req.params['id']!);
  res.json(pack);
});

reportPacksRouter.put('/packs/:id', readPerm, validate(packUpdateSchema), describe({
  summary: 'Replace a report pack (settings and items)',
  description: 'expectedUpdatedAt (optional; required in desktop LAN mode): when sent and the pack changed since, 409 STALE '
    + '{updatedAt} and nothing changes. The check, the update and the item replace are one transaction; updatedAt moves on by at '
    + 'least a millisecond. ' + PACK_ITEM_DOC + PACK_REPLY_DOC,
}), async (req, res) => {
  await loadGatedPack(req, req.params['id']!);
  await assertItemsAllowed(req, req.body.items);
  const pack = await packService.updatePack(req.tenantId, req.params['id']!, req.userId, req.body);
  res.json(pack);
});

const deleteQuerySchema = z.object({
  expectedUpdatedAt: z.string().optional().describe('the pack\'s updatedAt as read; when sent and the pack changed since, 409 STALE {updatedAt}'),
});

reportPacksRouter.delete('/packs/:id', readPerm, describe({
  summary: 'Delete a report pack',
  query: deleteQuerySchema,
}), async (req, res) => {
  await loadGatedPack(req, req.params['id']!);
  const stamp = typeof req.query['expectedUpdatedAt'] === 'string' ? req.query['expectedUpdatedAt'] : undefined;
  await packService.softDeletePack(req.tenantId, req.params['id']!, req.userId, stamp);
  res.status(204).end();
});

reportPacksRouter.post('/packs/:id/duplicate', readPerm, async (req, res) => {
  await loadGatedPack(req, req.params['id']!);
  const pack = await packService.duplicatePack(req.tenantId, req.params['id']!, req.userId);
  res.status(201).json(pack);
});

// ─── Pack templates (migration 0200) ───
// Super admin saves a pack as an install-wide template and manages the list;
// staff (never client users) apply one to create a pack in this client.
const staffOnly = (req: { userType?: string }) => {
  if (req.userType === 'client') throw AppError.notFound('Not found');
};
const templateMetaSchema = z.object({
  name: z.string().trim().max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
});

reportPacksRouter.post('/packs/:id/save-as-template', requireSuperAdmin, validate(templateMetaSchema), async (req, res) => {
  await loadGatedPack(req, req.params['id']!);
  const template = await templateService.saveAsTemplate(req.tenantId, req.params['id']!, req.userId, req.body);
  res.status(201).json({ template });
});

reportPacksRouter.get('/pack-templates', readPerm, async (req, res) => {
  staffOnly(req);
  const templates = await templateService.listTemplates();
  res.json({ templates });
});

reportPacksRouter.post('/pack-templates/:id/apply', readPerm, validate(z.object({ name: z.string().trim().max(200).optional() })), async (req, res) => {
  staffOnly(req);
  // A template's Tax Estimate section is applied only for callers who pass its gates.
  const pack = await templateService.applyTemplate(req.tenantId, req.companyId, req.userId, req.params['id']!, req.body, {
    allowTaxEstimate: await passesTaxGate(req),
  });
  res.status(201).json(pack);
});

reportPacksRouter.put('/pack-templates/:id', requireSuperAdmin, validate(templateMetaSchema), async (req, res) => {
  const template = await templateService.updateTemplate(req.tenantId, req.params['id']!, req.userId, req.body);
  res.json({ template });
});

reportPacksRouter.delete('/pack-templates/:id', requireSuperAdmin, async (req, res) => {
  await templateService.deleteTemplate(req.tenantId, req.params['id']!, req.userId);
  res.status(204).end();
});

// ─── Runs ───
reportPacksRouter.post('/packs/:id/runs', readPerm, validate(runBodySchema), async (req, res) => {
  await loadGatedPack(req, req.params['id']!);
  // The run renders in the worker; record what THIS requester may see so
  // source-document sections honour it (files, transaction detail).
  const perms = await resolvePermissionsForRequest(req);
  const run = await packService.createRun(req.tenantId, req.companyId, req.params['id']!, req.userId, req.body, {
    attachments: can(perms, 'attachments', 'read'),
    transactions: can(perms, 'transactions', 'read'),
    // Tax Estimator (Phase 13): gates passed now; the worker re-derives the firm scope.
    taxEstimate: await passesTaxGate(req),
    requestedBy: req.userId,
  });
  res.status(202).json(run);
});

reportPacksRouter.get('/packs/runs/:runId', readPerm, async (req, res) => {
  const run = await loadGatedRun(req, req.params['runId']!);
  res.json(run);
});

reportPacksRouter.get('/packs/runs/:runId/pdf', readPerm, async (req, res) => {
  await loadGatedRun(req, req.params['runId']!);
  const { buffer, filename } = await packService.readRunArtifact(req.tenantId, req.params['runId']!);
  res.setHeader('Content-Type', 'application/pdf');
  // filename is already ASCII-safe (renderPackFilename); filename* for
  // clients that prefer the RFC 5987 form.
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.send(buffer);
});
