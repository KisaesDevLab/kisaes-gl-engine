// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import multer from 'multer';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  createFirmTaxCodeSchema, updateFirmTaxCodeSchema,
  upsertTaxProfileSchema, createActivityUnitSchema, updateActivityUnitSchema, mapTagSchema,
  createAjeSchema, createTaxEntrySchema, setAssignmentSchema, copyAssignmentsSchema, setDefaultUnitSchema,
} from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { companyContext } from '../middleware/company.js';
import { requireResource } from '../middleware/permission.js';
import { validate } from '../middleware/validate.js';
import { expensiveOpLimiter } from '../middleware/expensive-op-limiter.js';
import * as featureFlags from '../services/feature-flags.service.js';
import { AppError } from '../utils/errors.js';
import { verifyAttachmentContent } from './attachments.routes.js';
import * as firmCodesService from '../services/tb/firm-tax-codes.service.js';
import * as taxProfileService from '../services/tb/tax-profile.service.js';
import * as seedService from '../services/tb/tax-code-seed.service.js';
import * as unitsService from '../services/tb/activity-units.service.js';
import * as balanceEngine from '../services/tb/balance-engine.service.js';
import * as ajeService from '../services/tb/aje.service.js';
import { pickEnum } from '../utils/list-query.js';
import * as attachmentService from '../services/attachment.service.js';
import * as assignmentsService from '../services/tb/assignments.service.js';
import * as diagnosticsService from '../services/tb/diagnostics.service.js';
import * as signoffsService from '../services/tb/signoffs.service.js';
import { listClosedPeriodChanges } from '../services/tb/closed-period.service.js';
import * as aiTaxAssign from '../services/tb/ai-tax-assign.service.js';
import * as groupingsService from '../services/tb/groupings.service.js';
import * as taxEntriesService from '../services/tb/tax-entries.service.js';
import * as m1Service from '../services/tb/m1.service.js';
import * as exportsService from '../services/tb/exports.service.js';
import * as rowAttachmentsService from '../services/tb/row-attachments.service.js';
import { periodEndSchema, resolvePeriodScope } from '../services/tb/period-scope.js';
import { db } from '../db/index.js';
import { companies, companyTaxProfiles } from '../db/schema/index.js';
import { and, eq } from 'drizzle-orm';
import { auditLog as auditLogFn } from '../middleware/audit.js';
import { closingPasswordLimiter } from '../middleware/closing-password-limiter.js';
import { takeClosingPassword, lockContextMiddleware } from '../services/lock-context.js';
import { authorizeLockDateChange, canChangeClosingDate, resetNeedsAccountPassword } from '../services/closing-password.service.js';
import { fsRouter } from './tb-fs.routes.js';
import { agentNotAllowed, isAgentPrincipal } from '../services/principal-context.js';
import { ownerOnlyGates } from '../services/owner-only-gates.js';
import { isTenantFenced, releaseLiveStream } from '../services/tenant-portability/tenant-fence.js';

// Trial Balance module router (docs/tb/BUILD_PLAN.md). Firm-side only:
// client-type users get a 404 (surface hidden, same pattern as
// portal-reports.routes.ts), portal contacts never reach /api/v1 at all.
// Company scope = the plan's "entity" (CLAUDE.md rule TB2).
export const tbRouter = Router();
tbRouter.use(authenticate);
tbRouter.use((req, _res, next) => {
  if (req.userType === 'client') {
    next(AppError.notFound('Feature not available'));
    return;
  }
  next();
});
// Server-side flag gate (not just hidden nav): with TRIAL_BALANCE_V1
// off, the whole module API is absent — including AJE posting, which
// is closing-date-exempt and must not be reachable early.
tbRouter.use(async (req, _res, next) => {
  try {
    if (!(await featureFlags.isEnabled(req.tenantId, 'TRIAL_BALANCE_V1'))) {
      next(AppError.notFound('Feature not available'));
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
});
tbRouter.use(companyContext);
tbRouter.use(requireResource('trial_balance'));
// expensiveOpLimiter is applied PER-ROUTE to the heavy computes below —
// router-wide it throttled ordinary page loads (a workpaper screen
// fires ~8 cheap reads alongside the one expensive compute).

// Tenant-owner gate (plan 13.1 calls this "firm admin", but it is the
// TENANT role `owner`, not the firm_users `firm_admin` role that
// middleware/firm-access.ts#requireFirmAdmin checks — hence the distinct
// name): closing date, seed pinning, and custom codes are owner-level
// acts. Bookkeeper/accountant staff do TB work but don't reshape the
// firm's code library.
export function requireTenantOwnerForTb(req: Request, _res: Response, next: NextFunction) {
  // U-297 / Q-332: an AI connection is never the firm administrator.
  if (isAgentPrincipal(req)) {
    next(agentNotAllowed());
    return;
  }
  if (req.isSuperAdmin || req.userRole === 'owner') {
    next();
    return;
  }
  next(AppError.forbidden('Firm administrator access required', 'TB_FIRM_ADMIN_REQUIRED'));
}

// Closing-date gate (closing-date-editors-v1): the same rule as the lock
// date in company settings (closing-password.service canChangeClosingDate):
// owner or super admin; in server mode also the accountant role and a firm
// admin of the managing firm. Bookkeepers and below are refused. Desktop
// mode keeps the owner-only rule this route always had.
export async function requireClosingDateEditor(req: Request, _res: Response, next: NextFunction) {
  try {
    // U-297 / Q-332: an AI connection never moves the closing date.
    if (isAgentPrincipal(req)) {
      next(agentNotAllowed());
      return;
    }
    const allowed = await canChangeClosingDate(req.tenantId, {
      userId: req.userId, userRole: req.userRole, isSuperAdmin: req.isSuperAdmin, principalKind: req.principalKind,
    });
    if (!allowed) {
      next(AppError.forbidden(
        ownerOnlyGates()
          ? 'Firm administrator access required'
          : 'Only the owner, an accountant or a firm administrator can change the closing date.',
        'TB_FIRM_ADMIN_REQUIRED',
      ));
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
}

// ── Firm custom tax codes (Phase 2.4, rule TB8) ────────────────────

tbRouter.get('/firm-codes', async (req, res) => {
  const includeInactive = req.query['includeInactive'] === 'true';
  const result = await firmCodesService.listFirmCodes(req.tenantId, includeInactive);
  res.json(result);
});

tbRouter.post('/firm-codes', requireTenantOwnerForTb, validate(createFirmTaxCodeSchema), async (req, res) => {
  const code = await firmCodesService.createFirmCode(req.tenantId, req.body, req.userId);
  res.status(201).json({ code });
});

tbRouter.put('/firm-codes/:id', requireTenantOwnerForTb, validate(updateFirmTaxCodeSchema), async (req, res) => {
  const code = await firmCodesService.updateFirmCode(req.tenantId, String(req.params['id']), req.body, req.userId);
  res.json({ code });
});

tbRouter.delete('/firm-codes/:id', requireTenantOwnerForTb, async (req, res) => {
  const code = await firmCodesService.deactivateFirmCode(req.tenantId, String(req.params['id']), req.userId);
  res.json({ code });
});

// Staff-readable seed-version list (the profile screen's pinning
// selector). Import/browse stay super-admin on /admin/tb.
tbRouter.get('/seed-versions', async (_req, res) => {
  const versions = await seedService.listVersions();
  res.json({ versions });
});

// ── AJEs (Phase 5, D10/D17, rule TB3) ──────────────────────────────
// Firm-only by router construction; independent of the closing date
// (ledger exempts txn_type 'aje') unless the company has a closing-date
// password (U-15): then `closingPassword` in the body opens the closed
// period, as on /transactions.

tbRouter.get('/ajes', async (req, res) => {
  const limit = Math.min(Number(req.query['limit']) || 50, 500);
  const offset = Number(req.query['offset']) || 0;
  const result = await ajeService.listAjes(req.tenantId, req.companyId!, {
    fiscalYear: req.query['fiscalYear'] ? Number(req.query['fiscalYear']) : undefined,
    includeVoid: req.query['includeVoid'] === 'true',
    sortBy: pickEnum(req.query['sortBy'], ajeService.AJE_SORT_KEYS),
    sortDir: pickEnum(req.query['sortDir'], ['asc', 'desc'] as const),
    limit,
    offset,
  });
  res.json({ ...result, limit, offset });
});

tbRouter.post('/ajes', closingPasswordLimiter, lockContextMiddleware, validate(createAjeSchema), async (req, res) => {
  const aje = await ajeService.createAje(req.tenantId, req.companyId!, req.body, req.userId);
  if (req.body.draftAttachmentId) {
    await attachmentService.reassignDraftAttachments(req.tenantId, req.body.draftAttachmentId, 'journal_entry', aje.id, undefined, req.companyId);
  }
  res.status(201).json({ aje });
});

tbRouter.put('/ajes/:id', closingPasswordLimiter, lockContextMiddleware, validate(createAjeSchema), async (req, res) => {
  const aje = await ajeService.updateAje(req.tenantId, req.companyId!, String(req.params['id']), req.body, req.userId);
  res.json({ aje });
});

tbRouter.post('/ajes/:id/void', closingPasswordLimiter, lockContextMiddleware, async (req, res) => {
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : null;
  if (!reason) throw AppError.badRequest('Void reason is required');
  const aje = await ajeService.voidAje(req.tenantId, req.companyId!, String(req.params['id']), reason, req.userId);
  res.json({ aje });
});

// One live reversal per AJE: 409 AJE_ALREADY_REVERSED (details.reversalId,
// reversalNumber, reversalDate) while a reversal of this entry is not void.
tbRouter.post('/ajes/:id/reverse', closingPasswordLimiter, lockContextMiddleware, async (req, res) => {
  const aje = await ajeService.reverseAje(req.tenantId, req.companyId!, String(req.params['id']), req.userId);
  res.status(201).json({ aje });
});

tbRouter.post('/ajes/:id/duplicate', closingPasswordLimiter, lockContextMiddleware, async (req, res) => {
  const aje = await ajeService.duplicateAje(req.tenantId, req.companyId!, String(req.params['id']), req.userId);
  res.status(201).json({ aje });
});

// ── Balance engine (Phase 4, ADR-TB-01) ────────────────────────────

const workpaperQuerySchema = z.object({
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  basis: z.enum(['accrual', 'cash']).default('accrual'),
  taxYear: z.coerce.number().int().min(2000).max(2100).optional(),
  // TB-by-tag view (rule TB7 transaction-level semantics).
  tagId: z.string().uuid().optional(),
});

tbRouter.get('/workpaper', expensiveOpLimiter, async (req, res) => {
  const q = workpaperQuerySchema.parse(req.query);
  const workpaper = await balanceEngine.computeWorkpaper(req.tenantId, req.companyId!, {
    periodEnd: q.periodEnd,
    basis: q.basis,
    taxYear: q.taxYear,
    tagId: q.tagId ?? null,
  });
  res.json({ workpaper });
});

tbRouter.get('/assignments', async (req, res) => {
  const assignments = await balanceEngine.listAssignments(req.tenantId, req.companyId!);
  res.json({ assignments });
});

// Cheap change probe (ADR-TB-06 fallback poll + staleness banners).
tbRouter.get('/version', async (req, res) => {
  const glVersionStamp = await balanceEngine.getGlVersionStamp(req.tenantId, req.companyId!);
  res.json({ glVersionStamp });
});

// ── Assignments & available codes (Phase 6.2 / 6C.1) ───────────────

// THE filtered code surface (ADR-TB-02). Pickers and the AI assignment
// service consume this — never the raw seed table.
tbRouter.get('/tax-codes/available', async (req, res) => {
  const result = await assignmentsService.listAvailableCodes(req.tenantId, req.companyId!);
  res.json(result);
});

tbRouter.put('/assignments', validate(setAssignmentSchema), async (req, res) => {
  const assignment = await assignmentsService.setAssignment(req.tenantId, req.companyId!, req.body, req.userId);
  res.json({ assignment });
});

tbRouter.delete('/assignments/:accountId', async (req, res) => {
  const raw = typeof req.query['activityUnitId'] === 'string' ? req.query['activityUnitId'] : null;
  const unitId = raw ? z.string().uuid().parse(raw) : null;
  await assignmentsService.clearAssignment(req.tenantId, req.companyId!, String(req.params['accountId']), unitId, req.userId);
  res.status(204).end();
});

tbRouter.post('/assignments/bulk', validate(z.object({ assignments: z.array(setAssignmentSchema).max(500) })), async (req, res) => {
  const results = await assignmentsService.bulkAssign(
    req.tenantId, req.companyId!,
    (req.body.assignments as assignmentsService.SetAssignmentInput[]).map((a) => ({ ...a, source: 'manual' as const })),
    req.userId,
  );
  res.json({ results });
});

// Copy mappings between activity units (unit mapping mode): dryRun
// powers the dialog preview; the per-row "apply to all <type> units"
// action is the same call with accountIds.
tbRouter.post('/assignments/copy', validate(copyAssignmentsSchema), async (req, res) => {
  const result = await assignmentsService.copyAssignments(req.tenantId, req.companyId!, req.body, req.userId);
  res.json(result);
});

// ── AI assignment + diagnostics (Phase 6C — advisory) ──────────────

// Batched: each call analyzes a capped slice of the unassigned
// accounts and reports `remaining`; the panel loops, passing the
// already-analyzed ids back via excludeAccountIds.
const aiSuggestSchema = z.object({
  excludeAccountIds: z.array(z.string().uuid()).max(20000).optional(),
  // Unit mapping mode: run for one activity unit (its codes only).
  activityUnitId: z.string().uuid().nullable().optional(),
});

tbRouter.post('/ai/suggest-assignments', expensiveOpLimiter, async (req, res) => {
  const q = workpaperQuerySchema.parse(req.body);
  const body = req.body as Record<string, unknown>;
  const extra = aiSuggestSchema.parse({ excludeAccountIds: body['excludeAccountIds'], activityUnitId: body['activityUnitId'] });
  const result = await aiTaxAssign.suggestAssignments(req.tenantId, req.companyId!, {
    periodEnd: q.periodEnd, basis: q.basis, excludeAccountIds: extra.excludeAccountIds, activityUnitId: extra.activityUnitId ?? null,
  });
  res.json(result);
});

tbRouter.post('/ai/diagnostics', expensiveOpLimiter, async (req, res) => {
  const q = workpaperQuerySchema.parse(req.body);
  const result = await aiTaxAssign.aiDiagnostics(req.tenantId, req.companyId!, {
    periodEnd: q.periodEnd, basis: q.basis,
  });
  res.json(result);
});

// ── Diagnostics (Phase 6.4 — authoritative for export gating) ──────

tbRouter.get('/diagnostics', expensiveOpLimiter, async (req, res) => {
  const q = workpaperQuerySchema.parse(req.query);
  const result = await diagnosticsService.runDiagnostics(req.tenantId, req.companyId!, {
    periodEnd: q.periodEnd, basis: q.basis, taxYear: q.taxYear,
  });
  res.json(result);
});

// ── Workflow status (Phase 6.6; 'complete' gate hardens in 7.8) ────

tbRouter.get('/status', async (req, res) => {
  const taxYear = Number(req.query['taxYear']) || new Date().getUTCFullYear();
  res.json({ status: await signoffsService.getWorkflowStatus(req.tenantId, req.companyId!, taxYear) });
});

const statusSchema = z.object({
  taxYear: z.coerce.number().int().min(2000).max(2100),
  workflowState: z.enum(['open', 'in_review', 'complete']),
  // Firm-admin gate override (7.8) — must be IN the schema or
  // validate() strips it before the handler can read it.
  overrideConfirmed: z.boolean().optional(),
});

tbRouter.put('/status', validate(statusSchema), async (req, res) => {
  const { taxYear, workflowState, overrideConfirmed } = req.body as { taxYear: number; workflowState: 'open' | 'in_review' | 'complete'; overrideConfirmed?: boolean };
  if (workflowState === 'complete') {
    // 7.8: completion requires reviewer sign-off on every grouping;
    // only a FIRM ADMIN may override, and the override is audited.
    // tb_status is per tax year → gate on the tax year's FY-end period.
    const scope = await resolvePeriodScope(req.tenantId, req.companyId!, { taxYear });
    const gate = await signoffsService.checkCompletionGate(req.tenantId, req.companyId!, scope.periodEnd);
    const isFirmAdmin = req.isSuperAdmin || req.userRole === 'owner';
    if (!gate.ok) {
      if (!(overrideConfirmed && isFirmAdmin)) {
        throw AppError.unprocessableEntity(gate.reason ?? 'Reviewer sign-offs incomplete', 'TB_STATUS_GATE', { missing: gate.missing, canOverride: isFirmAdmin });
      }
      await auditLogFn(req.tenantId, 'override', 'tb_status_gate_override', req.companyId!,
        { missing: gate.missing }, { taxYear, workflowState }, req.userId);
    }
  }
  // The upsert and its audit entry live in the service.
  const status = await signoffsService.setWorkflowState(req.tenantId, req.companyId!, taxYear, workflowState, req.userId);
  res.json({ status });
});

// ── Live change stream (Phase 6B.4, ADR-TB-06) ─────────────────────
// SSE emitting glVersionStamp bumps. Poll-based over the stamp table
// (1.5s — the stamp read is a two-row indexed lookup), mirroring the
// ai.routes SSE conventions: no-transform disables compression
// buffering, heartbeats keep proxies open, 30-min ceiling.

tbRouter.get('/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(': connected\n\n');

  const tenantId = req.tenantId;
  const companyId = req.companyId!;
  releaseLiveStream(res);
  let last = await balanceEngine.getGlVersionStamp(tenantId, companyId);
  res.write(`event: stamp\ndata: ${JSON.stringify({ glVersionStamp: last })}\n\n`);

  let closed = false;
  const started = Date.now();
  const MAX_MS = 30 * 60 * 1000;
  const poll = setInterval(async () => {
    if (closed) return;
    if (isTenantFenced(tenantId)) {
      cleanup();
      res.end();
      return;
    }
    try {
      const current = await balanceEngine.getGlVersionStamp(tenantId, companyId);
      if (closed) return;
      if (current !== last) {
        last = current;
        res.write(`event: stamp\ndata: ${JSON.stringify({ glVersionStamp: current })}\n\n`);
      }
      if (Date.now() - started > MAX_MS) {
        res.write('event: close\ndata: {}\n\n');
        cleanup();
        res.end();
      }
    } catch {
      // Transient DB hiccup — keep the stream; the next tick retries.
    }
  }, 1500);
  const heartbeat = setInterval(() => {
    if (!closed) res.write(': hb\n\n');
  }, 15000);
  const cleanup = () => {
    closed = true;
    clearInterval(poll);
    clearInterval(heartbeat);
  };
  req.on('close', cleanup);
});

// ── Vendor exports (Phase 11) ──────────────────────────────────────

const exportQuerySchema = z.object({
  taxYear: z.coerce.number().int().min(2000).max(2100),
  basis: z.enum(['accrual', 'cash']).default('accrual'),
  software: z.enum(['ultratax', 'lacerte', 'cch', 'gosystem', 'generic', 'workingtb']),
  // Working TB only — the workpaper screen's Download passes its
  // period end, tag filter, activity view ('' | 'tags' | unit id)
  // and toolbar filters so the workbook matches the screen.
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  tagId: z.string().uuid().optional(),
  view: z.object({
    activityView: z.union([z.literal(''), z.literal('tags'), z.string().uuid()]).optional(),
    accountType: z.string().max(40).optional(),
    search: z.string().max(200).optional(),
    nonZeroOnly: z.boolean().optional(),
  }).optional(),
});

tbRouter.get('/exports/validate', expensiveOpLimiter, async (req, res) => {
  const q = exportQuerySchema.parse(req.query);
  const { validation, dataset } = await exportsService.validateForExport(req.tenantId, req.companyId!, q);
  // The consolidation panel needs the line detail: key, amounts,
  // member accounts, and current consolidation state.
  res.json({
    validation,
    lineCount: dataset.lines.length,
    glVersionStamp: dataset.glVersionStamp,
    lines: dataset.lines.map((l) => ({
      key: l.key,
      code: l.code,
      description: l.description,
      accountCount: l.accounts.length,
      bookAmount: l.bookAmount,
      taxAmount: l.amount,
      consolidated: l.consolidated,
      accounts: l.accounts.map((a) => ({ accountNumber: a.accountNumber, name: a.name, amount: a.amount })),
    })),
  });
});

// ── Consolidation options (Vibe TB parity) ─────────────────────────
// Per-entity: { [datasetLineKey]: { exportCode, description } }. A
// consolidated code exports as ONE line under the custom export code.

const consolidationPrefsSchema = z.object({
  prefs: z.record(
    z.string().max(160),
    z.object({
      exportCode: z.string().min(1).max(50),
      description: z.string().max(200).default(''),
    }),
  ).refine((r) => Object.keys(r).length <= 500, 'Too many consolidation entries'),
});

tbRouter.get('/exports/consolidation', async (req, res) => {
  const [profile] = await db.select({ prefs: companyTaxProfiles.consolidationPrefs }).from(companyTaxProfiles)
    .where(and(eq(companyTaxProfiles.tenantId, req.tenantId), eq(companyTaxProfiles.companyId, req.companyId!)))
    .limit(1);
  res.json({ prefs: profile?.prefs ?? {} });
});

tbRouter.put('/exports/consolidation', validate(consolidationPrefsSchema), async (req, res) => {
  const [before] = await db.select().from(companyTaxProfiles)
    .where(and(eq(companyTaxProfiles.tenantId, req.tenantId), eq(companyTaxProfiles.companyId, req.companyId!)))
    .limit(1);
  if (!before) throw AppError.unprocessableEntity('Set the company tax profile (return form) first', 'TB_NOT_ASSIGNABLE');
  const [row] = await db.update(companyTaxProfiles)
    .set({ consolidationPrefs: req.body.prefs, updatedAt: new Date() })
    .where(eq(companyTaxProfiles.id, before.id)).returning();
  await auditLogFn(req.tenantId, 'update', 'tb_consolidation_prefs', before.id,
    { prefs: before.consolidationPrefs }, { prefs: row!.consolidationPrefs }, req.userId);
  res.json({ prefs: row!.consolidationPrefs });
});

tbRouter.post('/exports', expensiveOpLimiter, validate(exportQuerySchema.extend({ overrideConfirmed: z.boolean().optional() })), async (req, res) => {
  const record = await exportsService.generateExport(req.tenantId, req.companyId!, {
    ...req.body,
    isFirmAdmin: req.isSuperAdmin || req.userRole === 'owner',
  }, req.userId);
  res.status(201).json({ export: record });
});

tbRouter.get('/exports', async (req, res) => {
  const taxYear = req.query['taxYear'] ? Number(req.query['taxYear']) : undefined;
  const exports = await exportsService.listExports(req.tenantId, req.companyId!, taxYear);
  const glVersionStamp = await balanceEngine.getGlVersionStamp(req.tenantId, req.companyId!);
  res.json({ exports, glVersionStamp });
});

tbRouter.get('/exports/:id/download', async (req, res) => {
  const { record, buffer } = await exportsService.downloadExport(req.tenantId, req.companyId!, String(req.params['id']));
  res.setHeader('Content-Type', record.fileName.endsWith('.xlsx')
    ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    : 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${record.fileName}"`);
  res.send(buffer);
});

// ── Closing date (Phase 10, ADR-TB-04 / rule TB5) ──────────────────
// companies.lock_date IS the closing date; enforcement lives at the
// ledger choke point. These routes manage it (firm-admin) and surface
// closed-period drift for the workpaper banner.

tbRouter.get('/closing-date', async (req, res) => {
  const [row] = await db.select({
    lockDate: companies.lockDate,
    setBy: companies.lockDateSetBy,
    setAt: companies.lockDateSetAt,
    passwordHash: companies.closingPasswordHash,
  }).from(companies)
    .where(and(eq(companies.tenantId, req.tenantId), eq(companies.id, req.companyId!)))
    .limit(1);
  if (!row) throw AppError.notFound('Company not found');
  res.json({
    closingDate: row.lockDate, setBy: row.setBy, setAt: row.setAt, closingPasswordSet: !!row.passwordHash,
    // closing-date-editors-v1: whether this caller may set or move the date.
    canChangeClosingDate: await canChangeClosingDate(req.tenantId, {
      userId: req.userId, userRole: req.userRole, isSuperAdmin: req.isSuperAdmin, principalKind: req.principalKind,
    }),
    // closing-password-reset-sso-v1: as GET /company/closing-password.
    resetNeedsAccountPassword: await resetNeedsAccountPassword({
      userId: req.userId, userRole: req.userRole, isSuperAdmin: req.isSuperAdmin, principalKind: req.principalKind,
      sessionChainId: req.sessionChainId,
    }),
  });
});

// With a closing-date password set (U-15), a change needs `closingPassword`
// in the body; it is taken out before validation and never stored.
tbRouter.put('/closing-date', requireClosingDateEditor, closingPasswordLimiter, (req, res, next) => {
  res.locals['closingPassword'] = takeClosingPassword(req);
  next();
}, validate(z.object({
  closingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
})), async (req, res) => {
  const closingDate = req.body.closingDate as string | null;
  const password = res.locals['closingPassword'] as string | undefined;
  // One transaction with the company row locked: the password check, the
  // new date and a first password can't interleave with another change
  // (or a password change) to the same company.
  const after = await db.transaction(async (tx) => {
    const [before] = await tx.select({ lockDate: companies.lockDate }).from(companies)
      .where(and(eq(companies.tenantId, req.tenantId), eq(companies.id, req.companyId!)))
      .for('update')
      .limit(1);
    if (!before) throw AppError.notFound('Company not found');
    let newHash: string | null = null;
    if ((before.lockDate ?? null) !== closingDate || password !== undefined) {
      ({ newHash } = await authorizeLockDateChange(tx, req.tenantId, req.companyId!, password, {
        userId: req.userId, userRole: req.userRole, isSuperAdmin: req.isSuperAdmin, principalKind: req.principalKind,
      }));
    }
    const [row] = await tx.update(companies).set({
      lockDate: closingDate,
      lockDateSetBy: req.userId ?? null,
      lockDateSetAt: new Date(),
      ...(newHash ? { closingPasswordHash: newHash } : {}),
    }).where(and(eq(companies.tenantId, req.tenantId), eq(companies.id, req.companyId!)))
      .returning({ lockDate: companies.lockDate });
    await auditLogFn(req.tenantId, 'update', 'closing_date', req.companyId!,
      { closingDate: before.lockDate }, { closingDate }, req.userId, tx);
    if (newHash) {
      await auditLogFn(req.tenantId, 'update', 'closing_password', req.companyId!,
        { closingDateProtected: false }, { closingDateProtected: true }, req.userId, tx);
    }
    return row;
  });
  res.json({ closingDate: after?.lockDate ?? null });
});

// 10.5: transactions dated inside the closed period but created/changed
// after it was closed — the "closed period modified since close" list.
tbRouter.get('/closed-period-changes', async (req, res) => {
  res.json(await listClosedPeriodChanges(req.tenantId, req.companyId!));
});

// ── Schedule M-1 / M-2 previews (Phase 9) ──────────────────────────

const mQuerySchema = z.object({
  taxYear: z.coerce.number().int().min(2000).max(2100),
  basis: z.enum(['accrual', 'cash']).default('accrual'),
});

tbRouter.get('/m1', expensiveOpLimiter, async (req, res) => {
  const q = mQuerySchema.parse(req.query);
  const m1 = await m1Service.buildM1(req.tenantId, req.companyId!, q);
  res.json({ m1 });
});

tbRouter.get('/m2', expensiveOpLimiter, async (req, res) => {
  const q = mQuerySchema.parse(req.query);
  const m2 = await m1Service.buildM2(req.tenantId, req.companyId!, q);
  res.json({ m2 });
});

tbRouter.get('/equity-roles', async (req, res) => {
  const roles = await m1Service.getEquityRoles(req.tenantId, req.companyId!);
  res.json({ roles });
});

tbRouter.put('/equity-roles', validate(z.object({
  roles: z.record(z.string().uuid(), z.enum(['retained', 'distributions', 'contributions', 'other'])),
})), async (req, res) => {
  await m1Service.setEquityRoles(req.tenantId, req.companyId!, req.body.roles, req.userId);
  res.json({ roles: req.body.roles });
});

// ── Tax RJEs (Phase 8, ADR-TB-03 — never touch the GL) ─────────────

tbRouter.get('/tax-entries', async (req, res) => {
  const taxYear = Number(req.query['taxYear']) || new Date().getUTCFullYear();
  const result = await taxEntriesService.listTaxEntries(req.tenantId, req.companyId!, taxYear);
  res.json(result);
});

tbRouter.post('/tax-entries', validate(createTaxEntrySchema), async (req, res) => {
  const entry = await taxEntriesService.createTaxEntry(req.tenantId, req.companyId!, req.body, req.userId);
  if (req.body.draftAttachmentId) {
    await attachmentService.reassignDraftAttachments(req.tenantId, req.body.draftAttachmentId, 'tb_tax_entry', entry.id, undefined, req.companyId);
  }
  res.status(201).json({ entry });
});

tbRouter.put('/tax-entries/:id', validate(createTaxEntrySchema), async (req, res) => {
  const entry = await taxEntriesService.updateTaxEntry(req.tenantId, req.companyId!, String(req.params['id']), req.body, req.userId);
  res.json({ entry });
});

tbRouter.delete('/tax-entries/:id', async (req, res) => {
  await taxEntriesService.deleteTaxEntry(req.tenantId, req.companyId!, String(req.params['id']), req.userId);
  res.status(204).end();
});

// ── Groupings / leadsheets / tickmarks / notes / sign-offs (Phase 7) ─

tbRouter.get('/groupings', async (req, res) => {
  const result = await groupingsService.listGroupings(req.tenantId, req.companyId!);
  res.json(result);
});

tbRouter.post('/groupings/seed-defaults', async (req, res) => {
  const result = await groupingsService.seedDefaultGroupings(req.tenantId, req.companyId!, req.userId);
  res.json(result);
});

const groupingSchema = z.object({
  name: z.string().min(1).max(200),
  leadsheetCode: z.string().max(10).nullable().optional(),
  parentId: z.string().uuid().nullable().optional(),
  sortOrder: z.coerce.number().int().optional(),
});

tbRouter.post('/groupings', validate(groupingSchema), async (req, res) => {
  const grouping = await groupingsService.createGrouping(req.tenantId, req.companyId!, req.body, req.userId);
  res.status(201).json({ grouping });
});

// Declared before /groupings/:id so 'order' isn't read as an id.
tbRouter.put('/groupings/order', validate(z.object({ ids: z.array(z.string().uuid()).max(500) })), async (req, res) => {
  res.json(await groupingsService.reorderGroupings(req.tenantId, req.companyId!, req.body.ids, req.userId));
});

tbRouter.put('/groupings/:id', validate(groupingSchema.partial()), async (req, res) => {
  const grouping = await groupingsService.updateGrouping(req.tenantId, req.companyId!, String(req.params['id']), req.body, req.userId);
  res.json({ grouping });
});

tbRouter.delete('/groupings/:id', async (req, res) => {
  await groupingsService.deleteGrouping(req.tenantId, req.companyId!, String(req.params['id']), req.userId);
  res.status(204).end();
});

tbRouter.put('/groupings/membership/:accountId', validate(z.object({ groupingId: z.string().uuid().nullable() })), async (req, res) => {
  await groupingsService.setAccountGrouping(req.tenantId, req.companyId!, String(req.params['accountId']), req.body.groupingId, req.userId);
  res.status(204).end();
});

tbRouter.get('/grouping-accounts', async (req, res) => {
  const accountsList = await groupingsService.listAccountsForGrouping(req.tenantId, req.companyId!);
  res.json({ accounts: accountsList });
});

// Tickmark library (tenant-level) + per-cell applications.
tbRouter.get('/tickmarks', async (req, res) => {
  const tickmarks = await groupingsService.listTickmarks(req.tenantId);
  res.json({ tickmarks });
});

tbRouter.post('/tickmarks/seed-defaults', async (req, res) => {
  const result = await groupingsService.seedStandardTickmarks(req.tenantId, req.userId);
  res.json(result);
});

const tickmarkSchema = z.object({
  id: z.string().uuid().optional(),
  symbol: z.string().min(1).max(8),
  description: z.string().min(1).max(300),
  color: z.string().max(20).nullable().optional(),
  sortOrder: z.coerce.number().int().optional(),
});

tbRouter.post('/tickmarks', validate(tickmarkSchema), async (req, res) => {
  const tickmark = await groupingsService.saveTickmark(req.tenantId, req.body, req.userId);
  res.status(201).json({ tickmark });
});

tbRouter.delete('/tickmarks/:id', async (req, res) => {
  await groupingsService.deleteTickmark(req.tenantId, String(req.params['id']), req.userId);
  res.status(204).end();
});

// Tickmark applications, notes and sign-offs are scoped to the workpaper
// PERIOD END (migration 0208). Reads take ?periodEnd=YYYY-MM-DD; a caller
// that omits it gets the FY end of ?taxYear (or of the current tax year)
// — documented fallback, the web always sends periodEnd. Writes REQUIRE
// periodEnd; tax_year is derived server-side (a client taxYear is ignored).
const periodReadSchema = z.object({
  periodEnd: periodEndSchema.optional(),
  taxYear: z.coerce.number().int().min(2000).max(2100).optional(),
});
async function readScope(req: Request) {
  const q = periodReadSchema.parse(req.query);
  return resolvePeriodScope(req.tenantId, req.companyId!, q);
}

tbRouter.get('/tickmark-applications', async (req, res) => {
  const scope = await readScope(req);
  const applications = await groupingsService.listTickmarkApplications(req.tenantId, req.companyId!, scope.periodEnd);
  res.json({ applications, periodEnd: scope.periodEnd, taxYear: scope.taxYear });
});

tbRouter.post('/tickmark-applications', validate(z.object({
  periodEnd: periodEndSchema,
  taxYear: z.coerce.number().int().optional(),
  accountId: z.string().uuid(),
  column: z.enum(['unadjusted', 'aje', 'adjusted', 'tax_rje', 'tax']),
  tickmarkId: z.string().uuid(),
  note: z.string().max(1000).nullable().optional(),
})), async (req, res) => {
  const application = await groupingsService.applyTickmark(req.tenantId, req.companyId!, req.body, req.userId);
  res.status(201).json({ application });
});

tbRouter.delete('/tickmark-applications/:id', async (req, res) => {
  await groupingsService.removeTickmarkApplication(req.tenantId, req.companyId!, String(req.params['id']));
  res.status(204).end();
});

// Notes.
tbRouter.get('/notes', async (req, res) => {
  const scope = await readScope(req);
  const notes = await groupingsService.listNotes(req.tenantId, req.companyId!, scope.periodEnd);
  res.json({ notes, periodEnd: scope.periodEnd, taxYear: scope.taxYear });
});

tbRouter.post('/notes', validate(z.object({
  periodEnd: periodEndSchema,
  taxYear: z.coerce.number().int().optional(),
  accountId: z.string().uuid().nullable().optional(),
  body: z.string().min(1).max(5000),
})), async (req, res) => {
  const note = await groupingsService.createNote(req.tenantId, req.companyId!, req.body, req.userId);
  res.status(201).json({ note });
});

tbRouter.post('/notes/:id/resolve', validate(z.object({ resolved: z.boolean() })), async (req, res) => {
  const note = await groupingsService.resolveNote(req.tenantId, req.companyId!, String(req.params['id']), req.body.resolved, req.userId);
  res.json({ note });
});

tbRouter.delete('/notes/:id', async (req, res) => {
  await groupingsService.deleteNote(req.tenantId, req.companyId!, String(req.params['id']));
  res.status(204).end();
});

// Sign-offs (7.6/7.7).
tbRouter.get('/signoffs', async (req, res) => {
  const scope = await readScope(req);
  const result = await signoffsService.listSignoffs(req.tenantId, req.companyId!, scope.periodEnd);
  res.json({ ...result, periodEnd: scope.periodEnd, taxYear: scope.taxYear });
});

tbRouter.post('/signoffs', validate(z.object({
  periodEnd: periodEndSchema,
  taxYear: z.coerce.number().int().optional(),
  groupingId: z.string().uuid(),
  role: z.enum(['preparer', 'reviewer']),
})), async (req, res) => {
  const signoff = await signoffsService.sign(req.tenantId, req.companyId!, req.body, req.userId!);
  res.status(201).json({ signoff });
});

tbRouter.delete('/signoffs/:id', async (req, res) => {
  await signoffsService.unsign(req.tenantId, req.companyId!, String(req.params['id']), req.userId!);
  res.status(204).end();
});

// ── Leadsheet row attachments (ref-coded PDFs + tickmark stamps) ───

const rowAttachUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype !== 'application/pdf') {
      cb(new Error('Only PDF files can be attached to leadsheet rows'));
      return;
    }
    cb(null, true);
  },
});

// Multer failures surface as 400s with the reason, not unhandled 500s.
function rowAttachFile(req: Request, res: Response, next: NextFunction) {
  rowAttachUpload.single('file')(req, res, (err: unknown) => {
    if (err) {
      next(AppError.badRequest(err instanceof Error ? err.message : 'File upload rejected'));
      return;
    }
    next();
  });
}

const rowAttachSchema = z.object({
  groupingId: z.string().uuid(),
  accountId: z.string().uuid(),
  taxYear: z.coerce.number().int().min(2000).max(2100),
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

tbRouter.post('/row-attachments', rowAttachFile, async (req, res) => {
  if (!req.file) throw AppError.badRequest('No file uploaded');
  verifyAttachmentContent('application/pdf', req.file.buffer);
  const body = rowAttachSchema.parse(req.body);
  const row = await rowAttachmentsService.attachRowPdf(req.tenantId, req.companyId!, {
    ...body,
    filename: req.file.originalname,
    buffer: req.file.buffer,
  }, req.userId);
  res.status(201).json({ attachment: row });
});

tbRouter.get('/row-attachments', async (req, res) => {
  const periodEnd = typeof req.query['periodEnd'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query['periodEnd'])
    ? req.query['periodEnd']
    : `${new Date().getUTCFullYear()}-12-31`;
  const attachments = await rowAttachmentsService.listRowAttachments(req.tenantId, req.companyId!, periodEnd);
  res.json({ attachments });
});

tbRouter.get('/row-attachments/:id/file', async (req, res) => {
  const stamped = req.query['stamped'] !== '0';
  const file = await rowAttachmentsService.renderRowAttachmentPdf(req.tenantId, req.companyId!, String(req.params['id']), stamped);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${file.fileName}"`);
  res.send(file.buffer);
});

tbRouter.delete('/row-attachments/:id', async (req, res) => {
  await rowAttachmentsService.removeRowAttachment(req.tenantId, req.companyId!, String(req.params['id']), req.userId);
  res.status(204).end();
});

const annotationSchema = z.object({
  page: z.coerce.number().int().min(1).max(2000),
  xPct: z.coerce.number().min(0).max(1),
  yPct: z.coerce.number().min(0).max(1),
  tickmarkId: z.string().uuid(),
  note: z.string().max(200).nullable().optional(),
});

tbRouter.post('/row-attachments/:id/annotations', validate(annotationSchema), async (req, res) => {
  const annotation = await rowAttachmentsService.addAnnotation(req.tenantId, req.companyId!, String(req.params['id']), req.body, req.userId);
  res.status(201).json({ annotation });
});

tbRouter.delete('/row-attachments/:id/annotations/:annotationId', async (req, res) => {
  await rowAttachmentsService.removeAnnotation(req.tenantId, req.companyId!, String(req.params['id']), String(req.params['annotationId']), req.userId);
  res.status(204).end();
});

// ── Company tax profile (Phase 3.1) ────────────────────────────────

tbRouter.get('/profile', async (req, res) => {
  const result = await taxProfileService.getProfile(req.tenantId, req.companyId!);
  res.json(result);
});

// Return form + seed pinning reshape every assignment's validity —
// firm-admin territory (13.1).
tbRouter.put('/profile', requireTenantOwnerForTb, validate(upsertTaxProfileSchema), async (req, res) => {
  const profile = await taxProfileService.upsertProfile(req.tenantId, req.companyId!, req.body, req.userId);
  res.json({ profile });
});

// ── Activity units (Phase 3.2) ─────────────────────────────────────

tbRouter.get('/activity-units', async (req, res) => {
  const units = await unitsService.listUnits(req.tenantId, req.companyId!, req.query['includeArchived'] === 'true');
  res.json({ units });
});

tbRouter.post('/activity-units', validate(createActivityUnitSchema), async (req, res) => {
  const unit = await unitsService.createUnit(req.tenantId, req.companyId!, req.body, req.userId);
  res.status(201).json({ unit });
});

tbRouter.put('/activity-units/:id', validate(updateActivityUnitSchema), async (req, res) => {
  const unit = await unitsService.renameUnit(req.tenantId, req.companyId!, String(req.params['id']), req.body.displayName, req.userId, req.body.instanceNumber);
  res.json({ unit });
});

// In unit mapping mode the response may be an impact preview
// ({ requiresConfirm: true, impact }) until the client re-posts with
// confirm: true (optionally convertOldDefault).
tbRouter.post('/activity-units/:id/set-default', validate(setDefaultUnitSchema), async (req, res) => {
  const result = await unitsService.setDefaultUnit(req.tenantId, req.companyId!, String(req.params['id']), req.userId, req.body);
  res.json(result);
});

tbRouter.delete('/activity-units/:id', async (req, res) => {
  const result = await unitsService.archiveUnit(req.tenantId, req.companyId!, String(req.params['id']), req.userId);
  res.json(result);
});

// ── Tag → activity unit mapping (Phase 3.3) ────────────────────────

tbRouter.get('/tag-mappings', async (req, res) => {
  const result = await unitsService.listTagMappings(req.tenantId, req.companyId!);
  res.json(result);
});

tbRouter.put('/tag-mappings/:tagId', validate(mapTagSchema), async (req, res) => {
  const mapping = await unitsService.mapTag(req.tenantId, req.companyId!, String(req.params['tagId']), req.body.activityUnitId, req.userId);
  res.json({ mapping });
});

tbRouter.delete('/tag-mappings/:tagId', async (req, res) => {
  await unitsService.unmapTag(req.tenantId, req.companyId!, String(req.params['tagId']), req.userId);
  res.status(204).end();
});

// ── Report-ready financial statements (FINANCIAL_STATEMENTS_V1) ────
// Inherits every gate above; adds its own flag gate.
tbRouter.use('/fs', fsRouter);
