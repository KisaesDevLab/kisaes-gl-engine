// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { expectStamp } from '../services/stale-context.js';
import { Router } from 'express';
import { z } from 'zod';
import type { Request } from 'express';
import type { FirmRole, RuleScope } from '@kis-books/shared';
import {
  createConditionalRuleSchema,
  updateConditionalRuleSchema,
  reorderConditionalRulesSchema,
  conditionAstSchema,
  actionsFieldSchema,
  evaluateConditionalRulesSchema,
} from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, contacts, conditionalRules } from '../db/schema/index.js';
import * as applyService from '../services/conditional-rules-apply.service.js';
import { assertContactsInScope } from '../services/line-contacts.service.js';
import { companyContext, resolveRequestCompanyId } from '../middleware/company.js';
import { withAcceptCheck, bodyObject, referencedCreateBody, isStepRef } from '../middleware/accept-check.js';
import { agentReadCompany, isAgentPrincipal } from '../services/principal-context.js';
import { auditLog } from '../middleware/audit.js';
import { requirePracticeAccess } from '../middleware/practice-access.js';
import { AppError } from '../utils/errors.js';
import * as crudService from '../services/conditional-rules.service.js';
import * as sandboxService from '../services/rule-test-sandbox.service.js';
import * as suggestionsService from '../services/rule-suggestions.service.js';
import * as importExportService from '../services/rule-import-export.service.js';
import * as featureFlagsService from '../services/feature-flags.service.js';
import * as tenantFirmAssignmentService from '../services/tenant-firm-assignment.service.js';
import * as firmUsersService from '../services/firm-users.service.js';
import * as tiersService from '../services/conditional-rule-tiers.service.js';
import * as globalMatchService from '../services/global-rule-match.service.js';
import { idempotent } from '../middleware/idempotent.js';

export const conditionalRulesRouter = Router();

conditionalRulesRouter.use(authenticate);
conditionalRulesRouter.use(requirePracticeAccess('CONDITIONAL_RULES_V1'));

// mcp-accept-guard-v2 (security scope 3): a rule stamped with another company of the tenant is 404 on every write by
// id (edit, delete, promote, demote, fork), for every caller, before any stale-stamp answer; on reads by id, for an AI
// connection. A rule with no company is shared. People keep reading every rule of the file (the list shows them).
const RULE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
conditionalRulesRouter.use('/:id', async (req, _res, next) => {
  const id = req.params['id'] ?? '';
  if (!RULE_ID.test(id) || (req.method === 'GET' && !isAgentPrincipal(req))) return next();
  const [row] = await db.select({ companyId: conditionalRules.companyId }).from(conditionalRules)
    .where(and(eq(conditionalRules.tenantId, req.tenantId), eq(conditionalRules.id, id))).limit(1);
  if (row?.companyId && row.companyId !== (await resolveRequestCompanyId(req))) throw AppError.notFound('Rule not found');
  next();
});

// 3-tier rules plan, Phase 2 — firm-context resolver. Looks up
// the current tenant's managing firm + the caller's role within
// it. Returns null fields when:
//   - the tenant has no active firm assignment (solo book), or
//   - the caller has no firm_users membership in the managing
//     firm (and isn't super-admin).
// Solo books and non-firm members can still author tenant_user
// rules; only tenant_firm / global_firm operations require a
// non-null firmId.
async function resolveFirmContext(req: Request): Promise<{
  firmId: string | null;
  firmRole: FirmRole | null;
  tieredEnabled: boolean;
}> {
  const tieredEnabled = await featureFlagsService
    .isEnabled(req.tenantId, 'RULES_TIERED_V1')
    .catch(() => false);
  if (!tieredEnabled) {
    return { firmId: null, firmRole: null, tieredEnabled: false };
  }
  const assignment = await tenantFirmAssignmentService.getActiveForTenant(req.tenantId);
  if (!assignment) {
    return { firmId: null, firmRole: null, tieredEnabled: true };
  }
  if (req.isSuperAdmin) {
    return { firmId: assignment.firmId, firmRole: 'firm_admin', tieredEnabled: true };
  }
  const role = await firmUsersService.getRoleForUser(assignment.firmId, req.userId);
  return { firmId: assignment.firmId, firmRole: role ?? null, tieredEnabled: true };
}

// Asserts the caller can author rules at the given scope. The
// service-layer create() ALSO enforces (CHECK constraint + ctx
// validation) but the route raises a clean 403 before the insert
// attempt for a friendlier error.
function assertCanAuthorScope(
  scope: RuleScope,
  ctx: { firmId: string | null; firmRole: FirmRole | null },
): void {
  if (scope === 'tenant_user') return; // any practice-access user
  if (!ctx.firmId) {
    throw AppError.notFound('This tenant is not managed by a firm');
  }
  if (scope === 'tenant_firm') {
    if (ctx.firmRole !== 'firm_admin' && ctx.firmRole !== 'firm_staff') {
      throw AppError.forbidden(
        'Firm staff or admin role required to author tenant_firm rules',
        'NOT_FIRM_STAFF',
      );
    }
    return;
  }
  // global_firm
  if (ctx.firmRole !== 'firm_admin') {
    throw AppError.forbidden(
      'Firm admin role required to author global_firm rules',
      'NOT_FIRM_ADMIN',
    );
  }
}

// GET / — list rules. Stats merged in for one-call rendering.
//
// 3-tier rules plan, Phase 2 — accepts ?scope=tenant_user|
// tenant_firm|global_firm. Default behavior (no scope filter):
//   - When RULES_TIERED_V1 is OFF: returns tenant_user rules
//     only, preserving Phase-1 semantics.
//   - When ON: returns every rule visible from the current
//     tenant + the managing firm's globals.
const scopeFilterSchema = z.enum(['tenant_user', 'tenant_firm', 'global_firm']).optional();
conditionalRulesRouter.get('/', async (req, res) => {
  const ctx = await resolveFirmContext(req);
  const scope = scopeFilterSchema.parse(req.query['scope']);
  // Flag-OFF compatibility: when the tier flag is disabled, force
  // scope to 'tenant_user' so the response shape and contents match
  // Phase 1 even if the caller passed ?scope=...
  const effectiveScope = ctx.tieredEnabled ? scope : 'tenant_user';
  const [rules, stats] = await Promise.all([
    crudService.listForTenant(req.tenantId, {
      scope: effectiveScope,
      firmId: ctx.firmId,
    }),
    crudService.statsForTenant(req.tenantId),
  ]);
  const statsById = new Map(stats.map((s) => [s.ruleId, s]));
  // company-scope: an AI connection lists its company's rules and the shared ones (people: every rule, as before).
  const agentCompany = agentReadCompany(req);
  const merged = rules.filter((r) => !agentCompany || !r.companyId || r.companyId === agentCompany)
    .map((r) => ({ ...r, stats: statsById.get(r.id) ?? null }));
  res.json({ rules: merged, firmId: ctx.firmId, firmRole: ctx.firmRole });
});

// Phase 5b §5.7 — auto-suggest. Computed on-demand; the
// frontend caches with a 5-min staleTime. Registered BEFORE the
// `:id` route so "suggestions" isn't matched as a uuid.
conditionalRulesRouter.get('/suggestions', async (req, res) => {
  const suggestions = await suggestionsService.detectSuggestions(req.tenantId);
  res.json({ suggestions });
});

// Permanently dismiss a computed suggestion. Suggestions have no id, so
// the client identifies one by its (payeePattern, accountId) tuple. Also
// registered BEFORE `:id`. Idempotent server-side.
const dismissSuggestionSchema = z.object({
  payeePattern: z.string().min(1).max(255),
  accountId: z.string().uuid(),
});
conditionalRulesRouter.post(
  '/suggestions/dismiss',
  validate(dismissSuggestionSchema),
  async (req, res) => {
    const { payeePattern, accountId } = req.body as z.infer<typeof dismissSuggestionSchema>;
    await suggestionsService.dismissSuggestion(req.tenantId, payeePattern, accountId, req.userId);
    // entity_id is uuid-typed; use the target account and carry the pattern
    // in the payload.
    await auditLog(
      req.tenantId,
      'create',
      'rule_suggestion_dismissal',
      accountId,
      null,
      { payeePattern, accountId },
      req.userId,
    );
    res.status(204).send();
  },
);

// Phase 5b §5.5 — recent feed items the sandbox dropdown lists.
conditionalRulesRouter.get('/sandbox/recent-samples', async (req, res) => {
  const samples = await sandboxService.recentFeedItemsForPicker(req.tenantId);
  res.json({ samples });
});

// Bank-source account picker for the rule builder. The Phase-4
// condition field `account_source_id` tests against the GL
// account behind a bank connection (not the connection PK), so
// the UI needs the account uuid + a human label. Returns one
// row per active bank connection in the tenant.
conditionalRulesRouter.get('/bank-source-accounts', async (req, res) => {
  const rows = await sandboxService.bankSourceAccountsForPicker(req.tenantId);
  res.json({ accounts: rows });
});

// Phase 5b §5.8 — bulk export.
conditionalRulesRouter.get('/export.json', async (req, res) => {
  const bundle = await importExportService.exportToJson(req.tenantId);
  res.setHeader('Content-Disposition', `attachment; filename="conditional-rules-${Date.now()}.json"`);
  res.json(bundle);
});

conditionalRulesRouter.get('/export.csv', async (req, res) => {
  const csv = await importExportService.exportToCsv(req.tenantId);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="conditional-rules-${Date.now()}.csv"`);
  // Prepend UTF-8 BOM so Excel detects encoding on open and
  // doesn't mangle non-ASCII characters in rule names / memos.
  res.send('﻿' + csv);
});

conditionalRulesRouter.get('/:id', async (req, res) => {
  const ctx = await resolveFirmContext(req);
  const rule = await crudService.getById(req.tenantId, req.params['id']!, {
    firmId: ctx.firmId,
  });
  res.json(rule);
});

// Phase 5b §5.6 — paginated audit log per rule.
const auditQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
conditionalRulesRouter.get('/:id/audit', async (req, res) => {
  const parsed = auditQuerySchema.safeParse({
    cursor: req.query['cursor'],
    limit: req.query['limit'],
  });
  // Bad query params resolve to defaults rather than 400 — the
  // audit pane re-uses the URL-encoded cursor on refresh, so a
  // stale cursor shouldn't kill the page.
  const cursor = parsed.success ? parsed.data.cursor : undefined;
  const limit = parsed.success ? parsed.data.limit : undefined;
  // Verify the rule is visible to the caller before returning
  // audit rows that reference it. Audit listing is currently
  // tenant-scoped only — Phase 5 adds firm-aggregated audit
  // surfaces alongside the per-rule list.
  const ctxForAudit = await resolveFirmContext(req);
  await crudService.getById(req.tenantId, req.params['id']!, { firmId: ctxForAudit.firmId });
  const result = await crudService.listAudit(req.tenantId, req.params['id']!, { cursor, limit });
  res.json(result);
});

// 3-tier rules plan, Phase 3 — tier transition endpoints.
//
// Promote / demote / fork are gated behind `RULES_TIERED_V1`. When
// the flag is OFF, every transition returns 404 so the surface
// looks unavailable to clients that haven't opted into the tier
// model yet. The service layer per-tier role gates run on top.

const promoteBodySchema = z.object({
  // Required when promoting tenant_firm → global_firm because
  // the action shape stores tenant-specific UUIDs that won't
  // resolve cross-tenant until Phase 4 ships the resolver.
  confirmActionShapes: z.boolean().optional(),
});

conditionalRulesRouter.post('/:id/promote', async (req, res) => {
  const ctx = await resolveFirmContext(req);
  if (!ctx.tieredEnabled) {
    throw AppError.notFound('Feature not available');
  }
  const body = promoteBodySchema.parse(req.body ?? {});
  const before = await crudService.getById(req.tenantId, req.params['id']!, {
    firmId: ctx.firmId,
  });
  const after = await tiersService.promote(
    req.params['id']!,
    {
      currentUserId: req.userId,
      firmId: ctx.firmId,
      firmRole: ctx.firmRole,
      tenantId: req.tenantId,
    },
    body,
  );
  await auditLog(
    req.tenantId,
    'update',
    'conditional_rule_tier',
    after.id,
    { scope: before.scope },
    { scope: after.scope, ownerFirmId: after.ownerFirmId, ownerUserId: after.ownerUserId },
    req.userId,
  );
  res.json(after);
});

// Global-rule ranked matching: for each client the firm manages that the
// caller can work, rank that client's accounts / vendors against text for
// each of the rule's targets (preview), then save the confirmed choices as
// per-client mappings. Behind RULES_TIERED_V1 like promote.
const matchTargetSchema = z.object({
  kind: z.enum(['account', 'vendor']),
  sourceId: z.string().uuid(),
  matchText: z.string().max(100).optional(),
});
const globalMatchPreviewSchema = z.object({
  targets: z.array(matchTargetSchema).max(40).optional(),
  limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().min(0).default(0),
});
const globalMatchSaveSchema = z.object({
  choices: z.array(z.object({
    tenantId: z.string().uuid(),
    kind: z.enum(['account', 'vendor']),
    sourceId: z.string().uuid(),
    targetId: z.string().uuid(),
  })).min(1).max(500),
});

conditionalRulesRouter.post('/:id/global-match/preview', async (req, res) => {
  const ctx = await resolveFirmContext(req);
  if (!ctx.tieredEnabled) throw AppError.notFound('Feature not available');
  const body = globalMatchPreviewSchema.parse(req.body ?? {});
  const rule = await crudService.getById(req.tenantId, req.params['id']!, { firmId: ctx.firmId });
  const out = await globalMatchService.previewGlobalMatches(
    { userId: req.userId, tenantId: req.tenantId, firmId: ctx.firmId, firmRole: ctx.firmRole },
    rule,
    body,
  );
  res.json(out);
});

conditionalRulesRouter.post('/:id/global-match', async (req, res) => {
  const ctx = await resolveFirmContext(req);
  if (!ctx.tieredEnabled) throw AppError.notFound('Feature not available');
  const body = globalMatchSaveSchema.parse(req.body ?? {});
  const rule = await crudService.getById(req.tenantId, req.params['id']!, { firmId: ctx.firmId });
  const out = await globalMatchService.saveGlobalMatches(
    { userId: req.userId, tenantId: req.tenantId, firmId: ctx.firmId, firmRole: ctx.firmRole },
    rule,
    body.choices,
  );
  // Each client's mapping is audited in that client; this records the batch on the rule's own client.
  await auditLog(req.tenantId, 'update', 'conditional_rule_global_match', rule.id, null,
    { saved: out.saved, clients: [...new Set(body.choices.map((c) => c.tenantId))].length }, req.userId);
  res.json(out);
});

const demoteBodySchema = z.object({
  // Required when demoting global_firm → tenant_firm. The
  // service rejects with TENANT_ID_REQUIRED if missing.
  tenantId: z.string().uuid().optional(),
});

conditionalRulesRouter.post('/:id/demote', async (req, res) => {
  const ctx = await resolveFirmContext(req);
  if (!ctx.tieredEnabled) {
    throw AppError.notFound('Feature not available');
  }
  const body = demoteBodySchema.parse(req.body ?? {});
  const before = await crudService.getById(req.tenantId, req.params['id']!, {
    firmId: ctx.firmId,
  });
  const after = await tiersService.demote(
    req.params['id']!,
    {
      currentUserId: req.userId,
      firmId: ctx.firmId,
      firmRole: ctx.firmRole,
      tenantId: req.tenantId,
    },
    body,
  );
  await auditLog(
    req.tenantId,
    'update',
    'conditional_rule_tier',
    after.id,
    { scope: before.scope },
    { scope: after.scope, tenantId: after.tenantId, ownerUserId: after.ownerUserId },
    req.userId,
  );
  res.json(after);
});

const forkBodySchema = z.object({
  tenantId: z.string().uuid(),
});

conditionalRulesRouter.post('/:id/fork-to-tenant', async (req, res) => {
  const ctx = await resolveFirmContext(req);
  if (!ctx.tieredEnabled) {
    throw AppError.notFound('Feature not available');
  }
  const body = forkBodySchema.parse(req.body ?? {});
  // The forked rule lands on `body.tenantId`, not necessarily
  // the caller's current tenant. Verify the caller's firm
  // manages the target tenant before allowing the fork.
  const targetAssignment = await tenantFirmAssignmentService.getActiveForTenant(body.tenantId);
  if (!targetAssignment || targetAssignment.firmId !== ctx.firmId) {
    throw AppError.forbidden(
      'Target tenant is not managed by your firm',
      'TARGET_NOT_MANAGED',
    );
  }
  const fork = await tiersService.forkToTenant(
    req.params['id']!,
    {
      currentUserId: req.userId,
      firmId: ctx.firmId,
      firmRole: ctx.firmRole,
      tenantId: req.tenantId,
    },
    { tenantId: body.tenantId },
  );
  await auditLog(
    body.tenantId,
    'create',
    'conditional_rule',
    fork.id,
    null,
    {
      forkedFromGlobalId: fork.forkedFromGlobalId,
      name: fork.name,
      scope: fork.scope,
    },
    req.userId,
  );
  res.status(201).json(fork);
});

conditionalRulesRouter.get('/:id/tenant-overrides', async (req, res) => {
  const ctx = await resolveFirmContext(req);
  if (!ctx.tieredEnabled) {
    throw AppError.notFound('Feature not available');
  }
  const overrides = await tiersService.listTenantOverrides(req.params['id']!, {
    currentUserId: req.userId,
    firmId: ctx.firmId,
    firmRole: ctx.firmRole,
    tenantId: req.tenantId,
  });
  res.json({ overrides });
});

// Phase 5b §5.5 — sandbox runners. Both endpoints accept an
// UNSAVED rule body so authors can test before saving.
const sandboxRuleBodySchema = z.object({
  conditions: conditionAstSchema,
  actions: actionsFieldSchema,
});

// POST /evaluate (U-51, capability rules-evaluate-v1) — what the active
// rules would set for a description / amount / bank account, e.g. while a
// check or expense is being entered. Read-only: nothing is staged and no
// fire is recorded. Tenant-scoped: the bank account and contact must be
// this tenant's and in the active company's scope (400 VALIDATION_ERROR
// otherwise; the company comes from X-Company-Id as on company routes).
// Same gate as every conditional-rules route (CONDITIONAL_RULES_V1; 404
// when off).
const evaluateMatchSchema = z.object({
  ruleId: z.string().uuid(),
  ruleName: z.string(),
  accountId: z.string().uuid().nullable(),
  tagId: z.string().uuid().nullable(),
  contactId: z.string().uuid().nullable(),
});

conditionalRulesRouter.post('/evaluate', companyContext, validate(evaluateConditionalRulesSchema), describe({
  summary: 'Evaluate the active conditional rules for one entry, read-only (rules-evaluate-v1)',
  response: z.object({ match: evaluateMatchSchema.nullable() }),
}), async (req, res) => {
  const body = req.body as z.infer<typeof evaluateConditionalRulesSchema>;
  // Bank account and payee: this tenant's, and tenant-wide or the active
  // company's (the assertAccountsInScope rule) — 400 VALIDATION_ERROR.
  const account = await db.query.accounts.findFirst({
    where: and(eq(accounts.tenantId, req.tenantId), eq(accounts.id, body.bankAccountId)),
    columns: { id: true, companyId: true },
  });
  if (!account || (account.companyId !== null && account.companyId !== req.companyId)) {
    throw AppError.badRequest('Bank account not found', 'VALIDATION_ERROR');
  }
  let payeeName: string | null = null;
  if (body.contactId) {
    await assertContactsInScope(db, req.tenantId, req.companyId, [body.contactId], 'Contact not found');
    const contact = await db.query.contacts.findFirst({
      where: and(eq(contacts.tenantId, req.tenantId), eq(contacts.id, body.contactId)),
      columns: { displayName: true },
    });
    payeeName = contact?.displayName ?? null;
  }
  const match = await applyService.evaluateForInput(req.tenantId, {
    description: body.description,
    amount: body.amount,
    bankAccountId: body.bankAccountId,
    payeeName,
    date: body.txnDate,
  }, { currentUserId: req.userId });
  res.json({ match });
});

conditionalRulesRouter.post('/sandbox/run', async (req, res) => {
  const rule = sandboxRuleBodySchema.parse(req.body?.rule ?? {});
  const sampleFeedItemId = typeof req.body?.sampleFeedItemId === 'string' ? req.body.sampleFeedItemId : undefined;
  const sampleContext = req.body?.sampleContext;
  const result = await sandboxService.runOnSample(req.tenantId, rule, {
    sampleFeedItemId,
    sampleContext,
  });
  res.json(result);
});

conditionalRulesRouter.post('/sandbox/run-batch', async (req, res) => {
  const rule = sandboxRuleBodySchema.parse(req.body?.rule ?? {});
  const limit = typeof req.body?.limit === 'number' ? req.body.limit : 100;
  const result = await sandboxService.runOnLast100(req.tenantId, rule, limit);
  res.json(result);
});

// Phase 5b §5.8 — JSON import. Atomic; partial validation
// failures roll back. The error handler surfaces the per-rule
// errors via the AppError details payload that the existing
// errorHandler already passes through.
conditionalRulesRouter.post('/import', async (req, res) => {
  const report = await importExportService.importJson(req.tenantId, req.body, req.userId);
  await auditLog(
    req.tenantId,
    'create',
    'conditional_rule_import',
    null,
    null,
    { imported: report.imported },
    req.userId,
  );
  res.status(201).json(report);
});

/** The tier a create asks for: the body's scope with tiers on, else tenant_user (the handler's rule). */
function createScopeOf(body: unknown, ctx: { tieredEnabled: boolean }): RuleScope {
  const s = (body as { scope?: unknown } | null | undefined)?.scope;
  return ctx.tieredEnabled && typeof s === 'string' && s ? s as RuleScope : 'tenant_user';
}

function canAuthorScope(scope: RuleScope, ctx: { firmId: string | null; firmRole: FirmRole | null }): boolean {
  try {
    assertCanAuthorScope(scope, ctx);
    return true;
  } catch {
    return false;
  }
}

// The create's authoring-scope check ahead of idempotent() (the handler checks again), tagged with the same rule for
// a person accepting an AI connection's proposed rule (mcp-accept-guard-v2).
const requireRuleCreateScope = withAcceptCheck(async (req: Request, _res: unknown, next: () => void) => {
  const ctx = await resolveFirmContext(req);
  assertCanAuthorScope(createScopeOf(req.body, ctx), ctx);
  next();
}, async (req, step) => {
  const ctx = await resolveFirmContext(req);
  if (!ctx.tieredEnabled) return true; // always tenant_user: practice access (the router guard) decides
  const body = bodyObject(step);
  return body !== null && canAuthorScope(createScopeOf(body, ctx), ctx);
});

conditionalRulesRouter.post('/', requireRuleCreateScope, idempotent({ successStatus: 201 }), validate(createConditionalRuleSchema), async (req, res) => {
  const ctx = await resolveFirmContext(req);
  // Default scope is 'tenant_user' — preserves the Phase-1 wire
  // contract for clients that pre-date scope. Server-side gate
  // rejects illegal tier requests before the DB insert.
  const scope: RuleScope =
    ctx.tieredEnabled && req.body.scope ? (req.body.scope as RuleScope) : 'tenant_user';
  assertCanAuthorScope(scope, ctx);
  const rule = await crudService.create(
    req.tenantId,
    req.body,
    {
      scope,
      currentUserId: req.userId,
      firmId: ctx.firmId,
    },
    req.userId,
  );
  await auditLog(
    req.tenantId,
    'create',
    'conditional_rule',
    rule.id,
    null,
    { name: rule.name, priority: rule.priority, scope: rule.scope },
    req.userId,
  );
  res.status(201).json(rule);
});

// Authoring-scope check of an edit, as middleware ahead of idempotent() so a
// replay is checked too (the handler checks again).
async function visibleRule(req: Request, id: string, ctx: { firmId: string | null }) {
  // A rule the caller can't see is left to validation and the handler (400 before 404, as before).
  return crudService.getById(req.tenantId, id, { firmId: ctx.firmId }).catch((err: unknown) => {
    if (err instanceof AppError && err.statusCode === 404) return null;
    throw err;
  });
}

const requireRuleEditScope = withAcceptCheck(async (req: Request, _res: unknown, next: () => void) => {
  const ctx = await resolveFirmContext(req);
  const before = await visibleRule(req, req.params['id']!, ctx);
  if (before) assertCanAuthorScope(before.scope, ctx);
  next();
}, async (req, step) => {
  // mcp-accept-guard-v2: the same rule for a person accepting a proposed edit. An edit of a rule made earlier in the
  // same change takes that create's tier; a rule not found is left to the route (404, nothing changes).
  const ctx = await resolveFirmContext(req);
  if (isStepRef(step)) {
    const created = referencedCreateBody(step, 'POST /api/v1/practice/conditional-rules');
    return created !== null && canAuthorScope(createScopeOf(created, ctx), ctx);
  }
  const id = step.params['id'] ?? '';
  if (!RULE_ID.test(id)) return false;
  const before = await visibleRule(req, id, ctx);
  return !before || canAuthorScope(before.scope, ctx);
});

// Idempotency-Key (U-300): the edit and its audit row commit in one
// transaction with the key.
conditionalRulesRouter.put('/:id', requireRuleEditScope, idempotent({
  successStatus: 200,
  replay: async (req) => {
    const ctx = await resolveFirmContext(req);
    return crudService.getById(req.tenantId, req.params['id']!, { firmId: ctx.firmId });
  },
}), expectStamp('conditional_rules', 'id', { precheck: true }), validate(updateConditionalRuleSchema), async (req, res) => {
  const ctx = await resolveFirmContext(req);
  const before = await crudService.getById(req.tenantId, req.params['id']!, {
    firmId: ctx.firmId,
  });
  // Authoring-scope check: editing a tenant_firm or global_firm
  // rule requires the appropriate firm role.
  assertCanAuthorScope(before.scope, ctx);
  // The audit row is written by the service, in the edit's transaction.
  const after = await crudService.update(req.tenantId, req.params['id']!, req.body, {
    firmId: ctx.firmId, userId: req.userId,
  });
  res.json(after);
});

conditionalRulesRouter.delete('/:id', expectStamp('conditional_rules', 'id', { precheck: true }), async (req, res) => {
  // Owner-only for tenant_user; firm_admin for tenant_firm /
  // global_firm. Destructive op cascades per-fire audit history.
  // Bookkeepers should mark inactive instead.
  const ctx = await resolveFirmContext(req);
  const before = await crudService.getById(req.tenantId, req.params['id']!, {
    firmId: ctx.firmId,
  });
  if (before.scope === 'tenant_user') {
    if (req.userRole !== 'owner' && !req.isSuperAdmin) {
      throw AppError.forbidden('Owner role required to delete tenant_user rules');
    }
  } else if (ctx.firmRole !== 'firm_admin') {
    throw AppError.forbidden(
      'Firm admin role required to delete tenant_firm / global_firm rules',
      'NOT_FIRM_ADMIN',
    );
  }
  await crudService.remove(req.tenantId, req.params['id']!, { firmId: ctx.firmId });
  await auditLog(
    req.tenantId,
    'delete',
    'conditional_rule',
    before.id,
    { name: before.name, scope: before.scope },
    null,
    req.userId,
  );
  res.json({ deleted: true });
});

conditionalRulesRouter.post(
  '/reorder',
  validate(reorderConditionalRulesSchema),
  async (req, res) => {
    await crudService.reorder(req.tenantId, req.body.orderedIds);
    await auditLog(
      req.tenantId,
      'update',
      'conditional_rule_order',
      null,
      null,
      { orderedIds: req.body.orderedIds },
      req.userId,
    );
    res.json({ reordered: req.body.orderedIds.length });
  },
);
