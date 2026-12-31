// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { getRateLimitStore } from '../utils/rate-limit-store.js';
import {
  aiConfigUpdateSchema,
  aiCategorizeSchema,
  aiBatchCategorizeSchema,
  aiCategorizePreviewSchema,
  aiCategorizeAcceptSchema,
  aiOcrSchema,
  aiClassifySchema,
  aiParseStatementSchema,
  aiImportStatementSchema,
  aiPromptTemplateSchema,
  aiUpdatePromptTemplateSchema,
  aiTaskTogglesSchema,
  aiEditStatementTransactionsSchema,
} from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { requireTenantCapability } from '../middleware/firm-capabilities.js';
import { requireSuperAdmin } from '../middleware/auth.js';
import { companyContext } from '../middleware/company.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { requirePermission, requireResource } from '../middleware/permission.js';
import { requireDesktopDocumentTextConsent } from '../middleware/desktop-document-consent.js';
import * as aiConfigService from '../services/ai-config.service.js';
import * as aiCategorization from '../services/ai-categorization.service.js';
import * as aiReceiptOcr from '../services/ai-receipt-ocr.service.js';
import * as aiStatementParser from '../services/ai-statement-parser.service.js';
import { pickEnum, parseCsvSet } from '../utils/list-query.js';
import * as aiDocClassifier from '../services/ai-document-classifier.service.js';
import * as attachmentService from '../services/attachment.service.js';
import * as aiOrchestrator from '../services/ai-orchestrator.service.js';
import * as bankConnectionService from '../services/bank-connection.service.js';
import * as bankStatementsService from '../services/bank-statements.service.js';
import * as aiPrompt from '../services/ai-prompt.service.js';
import * as aiConsent from '../services/ai-consent.service.js';
import { AppError } from '../utils/errors.js';
import { log } from '../utils/logger.js';
import { db } from '../db/index.js';
import { companies } from '../db/schema/index.js';
import { eq, and } from 'drizzle-orm';
import { isTenantFenced, releaseLiveStream } from '../services/tenant-portability/tenant-fence.js';

export const aiRouter = Router();

// U-90: a route that reads one attachment by `attachmentId` (body) reads
// only a file the request's company may see (attachmentService.companyScope):
// 404 otherwise, before any AI runs. Use after companyContext.
async function attachmentInCompany(req: Request, _res: Response, next: NextFunction) {
  const id = req.body?.attachmentId;
  if (typeof id !== 'string') throw AppError.notFound('Attachment not found');
  await attachmentService.getById(req.tenantId, id, req.companyId);
  next();
}

// U-90 review M6: a statement-parse job (`:jobId`, or body `jobId` on
// import) whose statement file the request's company may not see is 404.
// Use after companyContext.
async function statementJobInCompany(req: Request, _res: Response, next: NextFunction) {
  const raw = req.params['jobId'] ?? req.body?.jobId;
  if (typeof raw === 'string' && raw) {
    await aiStatementParser.assertJobInCompany(req.tenantId, raw, req.companyId);
  }
  next();
}

// Per-user rate limit for AI processing endpoints. Each call hits a
// paid LLM, so uncapped access is a direct billing DoS. 60 requests
// per minute is generous for a human working through a bank feed but
// bounds the per-user cost ceiling.
const aiProcessingLimiter = rateLimit({
  store: getRateLimitStore('ai:aiProcessing'),
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).userId || req.ip || 'anonymous',
  message: {
    error: {
      message: 'Too many AI requests, please slow down',
      code: 'AI_RATE_LIMIT',
    },
  },
});

// Tighter rate limit for the admin test endpoint. testProvider hits
// real upstream APIs (Anthropic, OpenAI, etc.) with a "ping" message —
// a hostile or compromised super-admin session could otherwise exhaust
// the per-key quota on the configured upstream. 10/minute per user is
// enough for an admin manually checking provider status while bounding
// the worst case.
//
// Keyed on userId (not tenant) per the plan's risk callout — super
// admin actions are global, and tenants don't apply here.
const aiAdminTestLimiter = rateLimit({
  store: getRateLimitStore('ai:aiAdminTest'),
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).userId || req.ip || 'anonymous',
  message: {
    error: {
      message: 'Too many provider test requests — wait a moment before retrying',
      code: 'AI_RATE_LIMIT',
    },
  },
});

// ─── Admin — AI Configuration ──────────────────────────────────

aiRouter.get('/admin/config', authenticate, requireSuperAdmin, async (req, res) => {
  const config = await aiConfigService.getConfig();
  res.json(config);
});

aiRouter.put('/admin/config', authenticate, requireSuperAdmin, validate(aiConfigUpdateSchema), async (req, res) => {
  const config = await aiConfigService.updateConfig(req.body, req.userId);
  res.json(config);
});

// Read-only self-test action: runs testConnection for every task that
// has a provider configured. Reuses aiAdminTestLimiter so a stuck admin
// browser hitting "Run self-test" 11 times in a minute can't burn
// upstream quotas; each call internally does up to 4 testProvider runs.
aiRouter.post('/admin/test-all', authenticate, requireSuperAdmin, aiAdminTestLimiter, async (req, res) => {
  const result = await aiConfigService.testAll();
  log.warn({
    component: 'ai',
    event: 'ai_self_test_all',
    userId: req.userId, ip: req.ip, at: result.runAt,
    summary: result.rows.map((r) => ({ task: r.task, provider: r.provider, success: r.success, skipped: r.skipped })),
  });
  res.json(result);
});

aiRouter.post('/admin/test/:provider', authenticate, requireSuperAdmin, aiAdminTestLimiter, async (req, res) => {
  const provider = req.params['provider']!;
  const result = await aiConfigService.testProvider(provider);
  // audit_log is tenant-scoped and doesn't fit a super-admin action;
  // a structured warn keeps the trail grep-able from operator logs.
  log.warn({
    component: 'ai',
    event: 'ai_provider_test',
    provider, success: result.success, error: result.error,
    userId: req.userId, ip: req.ip,
  });
  res.json(result);
});

// Available models for a provider, for the settings model dropdowns. Returns
// { models, error? } — an empty list (not a 500) when the provider can't be
// reached so the UI can fall back to free-text.
aiRouter.get('/admin/models/:provider', authenticate, requireSuperAdmin, async (req, res) => {
  const result = await aiConfigService.listProviderModels(String(req.params['provider']));
  res.json(result);
});

// "Check for new Claude models": configured Claude models vs Anthropic's
// live list, proposing the newest model of the same family for each.
aiRouter.get('/admin/models/anthropic/upgrades', authenticate, requireSuperAdmin, aiAdminTestLimiter, async (_req, res) => {
  const result = await aiConfigService.checkClaudeModelUpgrades();
  res.json(result);
});

const applyClaudeUpgradesSchema = z.object({ slots: z.array(z.string().max(60)).max(20).optional() });
aiRouter.post('/admin/models/anthropic/upgrade', authenticate, requireSuperAdmin, aiAdminTestLimiter,
  validate(applyClaudeUpgradesSchema), async (req, res) => {
    const result = await aiConfigService.applyClaudeModelUpgrades(req.body.slots, req.userId);
    log.warn({
      component: 'ai', event: 'ai_claude_models_upgraded', userId: req.userId, ip: req.ip,
      changes: result.applied.map((u) => `${u.slot}: ${u.current} -> ${u.latest}`),
    });
    res.json(result);
  });

aiRouter.get('/admin/glm-ocr/models', authenticate, requireSuperAdmin, async (_req, res) => {
  const result = await aiConfigService.listGlmOcrModels();
  res.json(result);
});

// Test the GLM-OCR statement engine: /health + /v1/models (no sample image).
aiRouter.post('/admin/test-glm-ocr', authenticate, requireSuperAdmin, aiAdminTestLimiter, async (req, res) => {
  const result = await aiConfigService.testGlmOcr();
  log.warn({
    component: 'ai',
    event: 'ai_glm_ocr_test',
    success: result.success, error: result.error,
    userId: req.userId, ip: req.ip,
  });
  res.json(result);
});

// Reachability test for the Vibe AI Router (GET /healthz on the router).
aiRouter.post('/admin/test-router', authenticate, requireSuperAdmin, aiAdminTestLimiter, async (req, res) => {
  const { routerAvailable, routerProvider } = await import('../services/ai-providers/vibe-router.provider.js');
  await aiConfigService.getRawConfig(); // loads the Admin -> AI router connection
  if (!routerAvailable()) {
    res.json({ success: false, error: 'The AI Router is not connected. Enter its URL and app token above.' });
    return;
  }
  const result = await routerProvider().testConnection();
  log.warn({ component: 'ai', event: 'ai_router_test', success: result.success, error: result.error, userId: req.userId, ip: req.ip });
  res.json(result);
});

// Real end-to-end test for a single function ("task"). Runs an actual
// JSON completion through the function's resolved provider + options +
// thinking + timeout + fallback chain, unlike test/:provider which only
// checks reachability. Surfaces the per-provider error detail.
const AI_FUNCTION_KEYS = ['categorization', 'ocr', 'document_classification', 'chat', 'close_review'] as const;
aiRouter.post('/admin/test-function/:fn', authenticate, requireSuperAdmin, aiAdminTestLimiter, async (req, res) => {
  const fn = req.params['fn'] as (typeof AI_FUNCTION_KEYS)[number];
  if (!AI_FUNCTION_KEYS.includes(fn)) {
    return res.status(400).json({ error: `Unknown function. Expected one of: ${AI_FUNCTION_KEYS.join(', ')}` });
  }
  const result = await aiConfigService.testFunction(fn);
  log.warn({
    component: 'ai',
    event: 'ai_function_test',
    fn, provider: result.provider, success: result.success, error: result.error,
    userId: req.userId, ip: req.ip,
  });
  return res.json(result);
});

// ─── Admin — System AI Disclosure (Tier 1) ─────────────────────
//
// The super admin must accept this before ai_config.is_enabled can
// flip to true (enforced inside updateConfig). Version bumps happen
// via invalidateCompanyConsent when data-flow config changes.

aiRouter.get('/admin/disclosure', authenticate, requireSuperAdmin, async (_req, res) => {
  const d = await aiConsent.getSystemDisclosure();
  res.json(d);
});

aiRouter.post('/admin/disclosure/accept', authenticate, requireSuperAdmin, async (req, res) => {
  await aiConsent.acceptSystemDisclosure(req.userId!);
  const d = await aiConsent.getSystemDisclosure();
  res.json(d);
});

aiRouter.get('/admin/usage', authenticate, requireSuperAdmin, async (req, res) => {
  const months = parseInt(req.query['months'] as string) || 1;
  // Usage across all tenants
  const { sql } = await import('drizzle-orm');
  const { db } = await import('../db/index.js');
  // Sanitize months to a safe integer range to prevent SQL injection
  const safeMonths = Math.max(1, Math.min(months, 24));
  const cutoffDate = new Date();
  cutoffDate.setMonth(cutoffDate.getMonth() - safeMonths);
  const rows = await db.execute(sql`
    SELECT provider, job_type, COUNT(*) as calls, SUM(input_tokens) as input_tokens,
      SUM(output_tokens) as output_tokens, SUM(estimated_cost::numeric) as cost
    FROM ai_usage_log WHERE created_at >= ${cutoffDate.toISOString()}
    GROUP BY provider, job_type
  `);
  res.json({ rows: rows.rows });
});

// ─── Admin — Prompt Templates ──────────────────────────────────

aiRouter.get('/admin/prompts', authenticate, requireSuperAdmin, async (req, res) => {
  const prompts = await aiPrompt.listPrompts();
  res.json({ prompts });
});

// The task types whose system prompt can be customized (drives the admin
// prompt-editor dropdown). Each function falls back to its built-in
// prompt until an admin saves a custom one for that taskType.
aiRouter.get('/admin/prompts/task-types', authenticate, requireSuperAdmin, async (_req, res) => {
  res.json({ taskTypes: aiPrompt.CUSTOMIZABLE_TASK_TYPES });
});

aiRouter.post('/admin/prompts', authenticate, requireSuperAdmin, validate(aiPromptTemplateSchema), async (req, res) => {
  const prompt = await aiPrompt.createPrompt(req.body);
  res.status(201).json(prompt);
});

aiRouter.put('/admin/prompts/:id', authenticate, requireSuperAdmin, validate(aiUpdatePromptTemplateSchema), async (req, res) => {
  const prompt = await aiPrompt.updatePrompt(req.params['id']!, req.body);
  res.json(prompt);
});

aiRouter.delete('/admin/prompts/:id', authenticate, requireSuperAdmin, async (req, res) => {
  await aiPrompt.deletePrompt(req.params['id']!);
  res.json({ deleted: true });
});

// ─── Processing — Categorization ───────────────────────────────

// ai-categorize-permission-v1: categorization works on the bank feed, so
// these four routes need what the bank feed's own write routes need
// (banking: full). Before the limiter and the body check, so a refused
// caller gets 403 PERMISSION_DENIED and spends nothing.
const requireBankingWrite = requirePermission('banking', 'update');

aiRouter.post('/categorize', authenticate, requireBankingWrite, aiProcessingLimiter, validate(aiCategorizeSchema), async (req, res) => {
  // categorize() throws AppError on AI failure; null is reserved for
  // the "no description, nothing to categorize" case. FIX 5: the result now
  // carries a discriminated `status` ('suggested' | 'no_confident_match') so
  // the UI can tell a real suggestion from an honest no-match; the
  // no-description case is surfaced as its own status here.
  const result = await aiCategorization.categorize(req.tenantId, req.body.feedItemId);
  if (result) {
    res.json(result);
    return;
  }
  res.json({ status: 'no_description', accountId: null, reason: 'no_description' });
});

aiRouter.post('/categorize/batch', authenticate, requireBankingWrite, aiProcessingLimiter, validate(aiBatchCategorizeSchema), async (req, res) => {
  // FIX 4: either an explicit id list OR allPending (optionally scoped to one
  // bank connection), enumerated server-side so the bulk action covers every
  // pending-without-suggestion row, not just the page the client can see.
  const { feedItemIds, allPending, bankConnectionId } = req.body as {
    feedItemIds?: string[]; allPending?: boolean; bankConnectionId?: string;
  };
  const ids = allPending
    ? await aiCategorization.enumeratePendingWithoutSuggestion(req.tenantId, bankConnectionId)
    : feedItemIds ?? [];
  const results = await aiCategorization.batchCategorize(req.tenantId, ids);
  res.json({ results });
});

// Dry-run categorization for transient rows (statement review preview). Returns
// per-row suggestions without touching the bank feed. Runs under the same
// governance as /categorize: consent (scoped to the active company via
// companyContext), monthly budget, and usage logging.
aiRouter.post('/categorize/preview', authenticate, requireBankingWrite, companyContext, aiProcessingLimiter, validate(aiCategorizePreviewSchema), async (req, res) => {
  const rows = await aiCategorization.previewCategorize(req.tenantId, req.body.transactions, req.companyId);
  res.json({ rows });
});

aiRouter.post('/categorize/accept', authenticate, requireBankingWrite, validate(aiCategorizeAcceptSchema), async (req, res) => {
  await aiCategorization.recordUserDecision(
    req.tenantId, req.body.feedItemId, req.body.accountId,
    req.body.contactId ?? null, req.body.accepted, req.body.modified ?? false,
  );
  res.json({ recorded: true });
});

// ─── Processing — Receipt OCR ──────────────────────────────────

aiRouter.post('/ocr/receipt', authenticate, aiProcessingLimiter, validate(aiOcrSchema), companyContext, requireDesktopDocumentTextConsent, attachmentInCompany, async (req, res) => {
  const result = await aiReceiptOcr.processReceipt(req.tenantId, req.body.attachmentId);
  res.json(result);
});

// ─── Processing — Statement Parsing ────────────────────────────

// Kick off an async parse and return the job id immediately. The browser then
// follows /parse/statement/:jobId/progress (SSE) for staged progress and the
// final result, rather than holding this request open for a slow multi-page
// OCR. Validation/consent/budget errors still surface synchronously here.
// ai-statement-permission-v1: the statement routes read and write bank
// statements and bank feed lines, so they need the Banking permission like
// every /banking route: view for the GETs, full for everything else (the
// guard derives it from the method). Before this they needed only a
// sign-in, so a read-only user or a bookkeeper without Banking could import
// a statement into the feed, delete a reading job or edit its lines. Right
// after authenticate, so a refused caller gets 403 PERMISSION_DENIED before
// the limiter, the body check and any AI work.
const requireBankingForStatements = requireResource('banking');

aiRouter.post('/parse/statement', authenticate, requireBankingForStatements, aiProcessingLimiter, validate(aiParseStatementSchema), companyContext, attachmentInCompany, async (req, res) => {
  const { jobId } = await aiStatementParser.startStatementParse(req.tenantId, req.body.attachmentId, { forceOcr: req.body.forceOcr === true });
  res.status(202).json({ jobId });
});

// SSE progress stream for a statement parse job. Emits a status snapshot every
// 1.5s while the job advances through its stages, a heartbeat comment when
// unchanged, and a final snapshot (with `result`) on completion — then closes.
// Matches the transaction-converter's /:id/progress design.
aiRouter.get('/parse/statement/:jobId/progress', authenticate, requireBankingForStatements, companyContext, statementJobInCompany, async (req, res) => {
  const jobId = String(req.params['jobId']);
  const initial = await aiOrchestrator.getJobForTenant(req.tenantId, jobId);
  if (!initial) {
    res.status(404).json({ error: { message: 'Job not found', code: 'NOT_FOUND' } });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  // `no-transform` makes the global compression middleware skip this response
  // (otherwise it buffers and SSE never flushes); `X-Accel-Buffering: no`
  // does the same for an nginx reverse proxy.
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const TERMINAL = new Set(['complete', 'failed', 'cancelled']);
  const MAX_DURATION_MS = 30 * 60_000;
  const startedAt = Date.now();
  let cancelled = false;
  req.on('close', () => { cancelled = true; });

  // Up-front heartbeat so proxies don't kill the connection before the first event.
  res.write(': heartbeat\n\n');

  releaseLiveStream(res);
  let lastSerialized = '';
  while (!cancelled && !isTenantFenced(req.tenantId) && Date.now() - startedAt < MAX_DURATION_MS) {
    const row = await aiOrchestrator.getJobForTenant(req.tenantId, jobId);
    if (!row) {
      res.write(`event: error\ndata: ${JSON.stringify({ message: 'job not found' })}\n\n`);
      break;
    }
    const isTerminal = TERMINAL.has(row.status ?? '');
    const snapshot = {
      status: row.status,
      stage: row.stage,
      confidence: row.confidenceScore != null ? Number(row.confidenceScore) : null,
      error: row.errorMessage ?? null,
      // Only ship the (potentially large) result payload once, on success.
      result: isTerminal && row.status === 'complete' ? row.outputData : null,
    };
    const serialized = JSON.stringify(snapshot);
    if (serialized !== lastSerialized) {
      res.write(`data: ${serialized}\n\n`);
      lastSerialized = serialized;
    } else {
      res.write(`: heartbeat\n\n`);
    }
    if (isTerminal) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  if (!cancelled && Date.now() - startedAt >= MAX_DURATION_MS) {
    res.write(`event: timeout\ndata: ${JSON.stringify({ message: 'progress stream timed out — reconnect to resume' })}\n\n`);
  }
  res.end();
});

// Plain JSON status snapshot for a statement parse job. The browser polls this
// (proxy-safe everywhere, unlike SSE which a reverse proxy may buffer). Returns
// the final result on the terminal `complete` snapshot.
aiRouter.get('/parse/statement/:jobId/status', authenticate, requireBankingForStatements, companyContext, statementJobInCompany, async (req, res) => {
  const job = await aiOrchestrator.getJobForTenant(req.tenantId, String(req.params['jobId']));
  if (!job) {
    res.status(404).json({ error: { message: 'Job not found', code: 'NOT_FOUND' } });
    return;
  }
  const isTerminal = ['complete', 'failed', 'cancelled'].includes(job.status ?? '');
  res.json({
    status: job.status,
    stage: job.stage,
    confidence: job.confidenceScore != null ? Number(job.confidenceScore) : null,
    error: job.errorMessage ?? null,
    result: isTerminal && job.status === 'complete' ? job.outputData : null,
  });
});

aiRouter.post('/parse/statement/import', authenticate, requireBankingForStatements, aiProcessingLimiter, validate(aiImportStatementSchema), companyContext, statementJobInCompany, async (req, res) => {
  // Reconciliation-only mode (Statement Match Engine wave 1): the books are
  // already entered (manual entry / live bank feed), so create the
  // bank_statements record + bank_statement_lines for matching and import
  // NOTHING into the bank feed. The Zod schema guarantees jobId is present.
  if (req.body.importMode === 'reconcile_only') {
    const result = await bankStatementsService.importReconcileOnly(req.tenantId, {
      jobId: req.body.jobId,
      accountId: req.body.accountId ?? null,
      bankConnectionId: req.body.bankConnectionId ?? null,
      userId: req.userId,
    });
    await aiStatementParser.markStatementJobImported(req.tenantId, req.body.jobId);
    res.json({
      imported: 0,
      skipped: 0,
      reconcileOnly: true,
      statementId: result.statementId,
      lineCount: result.lineCount,
      ...(result.duplicateWarning ? { duplicateWarning: result.duplicateWarning } : {}),
    });
    return;
  }
  // Resolve the target connection: an explicit bankConnectionId, or find-or-
  // create the manual connection for the chosen GL account (same pattern the
  // CSV/OFX importer uses) so statement rows land under that account.
  let connectionId: string | undefined = req.body.bankConnectionId;
  if (!connectionId && req.body.accountId) {
    const conn = await bankConnectionService.getOrCreateManualConnection(
      req.tenantId, req.body.accountId, 'Statement Import',
    );
    connectionId = conn.id;
  }
  if (!connectionId) {
    res.status(400).json({ error: { message: 'accountId or bankConnectionId is required', code: 'VALIDATION_ERROR' } });
    return;
  }
  // Statement-driven reconciliation: capture the bank_statements record from
  // the parse job's persisted result (period, balances, masked number,
  // institution, Golden-Rule status) so it can seed reconciliations later.
  // Best-effort — a capture failure must never block the import itself.
  let capture: Awaited<ReturnType<typeof bankStatementsService.captureStatementOnImport>> = null;
  if (req.body.jobId) {
    try {
      capture = await bankStatementsService.captureStatementOnImport(req.tenantId, {
        jobId: req.body.jobId,
        accountId: req.body.accountId ?? null,
        bankConnectionId: req.body.bankConnectionId ?? null,
        userId: req.userId,
      });
    } catch (err) {
      log.warn({
        component: 'ai-routes', event: 'statement_capture_failed', jobId: req.body.jobId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // STATEMENT_CHECK_PAYEE_V1: forward the parse job's check-image payees so
  // applyCheckImagePayees runs for interactively-uploaded statements too.
  // The auto-routing path always forwarded them; this path passed [] and
  // silently dropped every payee the OCR had already read.
  let rawChecks: import('../services/ai-statement-parser.service.js').StatementCheckImage[] = [];
  if (req.body.jobId) {
    try {
      const job = await aiStatementParser.getStatementJobResult(req.tenantId, req.body.jobId);
      rawChecks = (job.result as { checks?: typeof rawChecks } | null)?.checks ?? [];
    } catch (err) {
      log.warn({
        component: 'ai-routes', event: 'statement_checks_load_failed', jobId: req.body.jobId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // Preview-edited payees override the parse job's read for that check —
  // what the user saw and approved is what the import applies. Keys are
  // normalized numerically only when the number IS numeric ('0234' → '234');
  // non-numeric check refs ('1042A') keep their raw string key — coercing
  // through Number() collapsed all of them onto one 'NaN' entry.
  const checkKey = (raw: string): string => {
    const t = raw.trim();
    return /^\d+$/.test(t) ? String(parseInt(t, 10)) : t;
  };
  const editedByNumber = new Map<string, { checkNumber: string; payee: string; amount?: string }>();
  for (const t of req.body.transactions as Array<{ checkNumber?: string | null; checkPayee?: string | null; amount?: string }>) {
    if (t.checkNumber?.trim() && t.checkPayee?.trim()) {
      editedByNumber.set(checkKey(t.checkNumber), {
        checkNumber: t.checkNumber.trim(),
        payee: t.checkPayee.trim(),
        amount: t.amount,
      });
    }
  }
  if (editedByNumber.size > 0) {
    const merged = new Map(rawChecks.map((c) => [checkKey(c.checkNumber), c]));
    for (const [n, c] of editedByNumber) merged.set(n, c);
    rawChecks = [...merged.values()];
  }
  const result = await aiStatementParser.importStatementTransactions(
    req.tenantId, connectionId, req.body.transactions, rawChecks, capture?.statement.id ?? null,
  );
  // Resume support: when the import came from a saved statement parse job, mark
  // it imported so the Statement Imports list shows it as done (not pending).
  if (req.body.jobId) {
    await aiStatementParser.markStatementJobImported(req.tenantId, req.body.jobId);
  }
  res.json({
    ...result,
    ...(capture?.statement ? { statementId: capture.statement.id } : {}),
    ...(capture?.duplicateWarning ? { duplicateWarning: capture.duplicateWarning } : {}),
  });
});

// ─── Statement Imports history (list / resume / delete) ─────────
// Surfaces persisted statement parses so a user can upload a batch and work the
// imports over multiple sessions. NOTE: registered with the literal "jobs"
// segment, distinct from /parse/statement/:jobId/{progress,status}.
aiRouter.get('/parse/statement/jobs', authenticate, requireBankingForStatements, companyContext, async (req, res) => {
  const limit = req.query['limit'] ? Number(req.query['limit']) : undefined;
  const offset = req.query['offset'] ? Number(req.query['offset']) : undefined;
  const data = await aiStatementParser.listStatementJobs(req.tenantId, {
    limit, offset,
    sortBy: pickEnum(req.query['sortBy'], aiStatementParser.STATEMENT_JOB_SORT_KEYS),
    sortDir: pickEnum(req.query['sortDir'], ['asc', 'desc'] as const),
    status: parseCsvSet(req.query['status'], aiStatementParser.STATEMENT_JOB_DISPOSITIONS),
    companyId: req.companyId,
  });
  res.json(data);
});

aiRouter.get('/parse/statement/jobs/:jobId', authenticate, requireBankingForStatements, companyContext, statementJobInCompany, async (req, res) => {
  const data = await aiStatementParser.getStatementJobResult(req.tenantId, String(req.params['jobId']));
  res.json(data);
});

aiRouter.delete('/parse/statement/jobs/:jobId', authenticate, requireBankingForStatements, companyContext, statementJobInCompany, async (req, res) => {
  await aiStatementParser.deleteStatementJob(req.tenantId, String(req.params['jobId']));
  res.json({ deleted: true });
});

// Re-run a failed or pending-review parse from its original attachment. Rides
// the same limiter as /parse/statement — it starts the identical pipeline.
aiRouter.post('/parse/statement/jobs/:jobId/reprocess', authenticate, requireBankingForStatements, aiProcessingLimiter, companyContext, statementJobInCompany, async (req, res) => {
  const result = await aiStatementParser.reprocessStatementJob(req.tenantId, String(req.params['jobId']));
  res.status(202).json(result);
});

// STATEMENT_CHECK_PAYEE_REREAD — re-run ONLY the check-image pass for one
// statement. Unlike /reprocess this creates nothing and is safe on a statement
// that has already been saved, so it is not gated on importedAt: the crop
// reads are the pass that fails transiently (single-slot vision engine), and
// re-running them is how a statement that landed with zero payees recovers.
// Review-table corrections to a misread amount / direction, persisted onto
// the parse job so BOTH import paths (feed items and statement lines) use the
// corrected row. Re-runs the Golden Rule + suspect-row check and returns the
// new verdict for the review banner. 409 once the statement is saved.
aiRouter.patch('/parse/statement/jobs/:jobId/transactions', authenticate, requireBankingForStatements, validate(aiEditStatementTransactionsSchema), companyContext, statementJobInCompany, async (req, res) => {
  const result = await aiStatementParser.updateStatementJobTransactions(
    req.tenantId, String(req.params['jobId']), req.body.edits, req.userId,
  );
  res.json(result);
});

aiRouter.post('/parse/statement/jobs/:jobId/reread-checks', authenticate, requireBankingForStatements, aiProcessingLimiter, companyContext, statementJobInCompany, async (req, res) => {
  const result = await aiStatementParser.rereadCheckImages(req.tenantId, String(req.params['jobId']));
  res.json(result);
});

// ─── Processing — Document Classification ──────────────────────

aiRouter.post('/classify', authenticate, aiProcessingLimiter, validate(aiClassifySchema), companyContext, attachmentInCompany, async (req, res) => {
  const result = await aiDocClassifier.classifyAndRoute(req.tenantId, req.body.attachmentId);
  res.json(result);
});

// ─── Feature availability (non-admin) ──────────────────────────
//
// A minimal, authenticated "can this user see AI features?" endpoint
// that every tenant user can hit — unlike /admin/config which is
// gated to super admins. Returns booleans only, no keys or provider
// details. The frontend uses this to decide whether to show the
// bill-OCR drop zone, receipt camera button, bank-statement AI
// importer, etc.
// Non-admin diagnostics view. Returns the latest cached test result
// per task→provider so a company owner can self-diagnose ("which AI
// features will work for me right now?") without contacting the super
// admin. Read-only — does NOT ping upstream. The admin can refresh the
// matrix with `POST /admin/test-all` from System Settings.
//
// Non-super-admins get a sanitized view (no `error` / `modelInfo`)
// because upstream error messages can leak keys, IPs, or other internal
// detail.
aiRouter.get('/diagnostics', authenticate, async (req, res) => {
  const result = await aiConfigService.getDiagnostics();
  if (req.isSuperAdmin) {
    res.json(result);
    return;
  }
  const sanitized = {
    ...result,
    rows: result.rows.map((row) => {
      // Keep status/task/provider/lastVerifiedAt — those are informational.
      // Drop `error` and `modelInfo` which can leak provider-internal data.
      const { error: _error, modelInfo: _modelInfo, ...safe } = row;
      return safe;
    }),
  };
  res.json(sanitized);
});

aiRouter.get('/status', authenticate, async (_req, res) => {
  const config = await aiConfigService.getConfig();
  const hasAnyProvider =
    !!config.categorizationProvider ||
    !!config.ocrProvider ||
    !!config.documentClassificationProvider;
  const hasAnyKey =
    config.hasAnthropicKey ||
    config.hasOpenaiKey ||
    config.hasGeminiKey ||
    !!config.ollamaBaseUrl ||
    // openai_compat is configured by URL — its base URL being set is
    // equivalent to "credentials present" for readiness purposes. (An
    // optional bearer key may also be configured.)
    !!config.openaiCompatBaseUrl;
  const ocrProvider = config.ocrProvider || config.categorizationProvider;
  res.json({
    isEnabled: config.isEnabled && hasAnyKey && hasAnyProvider,
    hasBillOcr: config.isEnabled && hasAnyKey && !!ocrProvider,
    hasReceiptOcr: config.isEnabled && hasAnyKey && !!ocrProvider,
    hasCategorization: config.isEnabled && hasAnyKey && !!config.categorizationProvider,
    hasStatementParser: config.isEnabled && hasAnyKey && !!ocrProvider,
    hasDocumentClassifier: config.isEnabled && hasAnyKey && !!config.documentClassificationProvider,
  });
});

// ─── Company AI Consent (Tier 2) ───────────────────────────────
//
// Per-tenant endpoints for the company owner. Disclosure text is
// generated dynamically from the current system config so the owner
// always sees which providers will handle their data when they accept.

aiRouter.get('/consent', authenticate, async (req, res) => {
  const status = await aiConsent.getTenantConsentStatus(req.tenantId);
  res.json(status);
});

// Verify a companyId belongs to the authenticated tenant before
// proceeding. Without this, a member of tenant A could accept consent
// on behalf of a company owned by tenant B.
async function assertCompanyInTenant(tenantId: string, companyId: string): Promise<void> {
  const [row] = await db.select({ id: companies.id }).from(companies)
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
    .limit(1);
  if (!row) {
    throw AppError.notFound('Company not found in this tenant');
  }
}

aiRouter.get('/consent/:companyId/disclosure', authenticate, async (req, res) => {
  const companyId = req.params['companyId']!;
  await assertCompanyInTenant(req.tenantId, companyId);
  const d = await aiConsent.getCompanyDisclosure(req.tenantId, companyId);
  res.json(d);
});

// M14: accepting, revoking, or re-scoping a company's AI disclosure is a
// binding data-sharing decision — gate it to the company owner, the same way
// payment-settings mutations are owner-only (company.routes). Without this any
// tenant member (bookkeeper, read-only) could opt a company in to (or out of)
// external AI processing.
// Super-admins run the installation (they accept the system disclosure and
// configure providers) and can already impersonate an owner, so they pass —
// otherwise a practice/appliance operator who isn't the literal company owner
// gets a silent 403 and "Accept and enable" appears to do nothing. Firm
// members holding the `integrations_payments` access right on this tenant
// pass too (owner parity; middleware/firm-capabilities.ts).
const requireConsentAdmin = requireTenantCapability(
  'integrations_payments',
  'Only the company owner or a super-admin can change AI processing consent',
  'PERMISSION_DENIED',
);

aiRouter.post('/consent/:companyId/accept', authenticate, requireConsentAdmin, async (req, res) => {
  const companyId = req.params['companyId']!;
  await assertCompanyInTenant(req.tenantId, companyId);
  const d = await aiConsent.acceptCompanyDisclosure(req.tenantId, companyId, req.userId!);
  res.json(d);
});

aiRouter.post('/consent/:companyId/revoke', authenticate, requireConsentAdmin, async (req, res) => {
  const companyId = req.params['companyId']!;
  await assertCompanyInTenant(req.tenantId, companyId);
  await aiConsent.revokeCompanyConsent(req.tenantId, companyId, req.userId!);
  res.json({ revoked: true });
});

aiRouter.patch('/consent/:companyId/tasks', authenticate, requireConsentAdmin, validate(aiTaskTogglesSchema), async (req, res) => {
  const companyId = req.params['companyId']!;
  await assertCompanyInTenant(req.tenantId, companyId);
  const toggles = req.body as Partial<Record<aiConsent.AiTaskKey, boolean>>;
  const next = await aiConsent.setCompanyTaskToggles(req.tenantId, companyId, toggles, req.userId!);
  res.json({ tasks: next });
});

// ─── Usage ─────────────────────────────────────────────────────

aiRouter.get('/usage', authenticate, async (req, res) => {
  const months = parseInt(req.query['months'] as string) || 1;
  const summary = await aiOrchestrator.getUsageSummary(req.tenantId, months);
  res.json(summary);
});

// Integer token totals per provider/model/job type for a date range (U-09).
// `from` and `to` are ISO dates or date-times; `to` is exclusive. Defaults:
// the first of the current month to now. No dollar figures.
const usageSummaryQuery = z.object({
  from: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  to: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
});
const usageSummaryResponse = z.object({
  from: z.string(),
  to: z.string(),
  totals: z.object({ calls: z.number().int(), inputTokens: z.number().int(), outputTokens: z.number().int() }),
  rows: z.array(z.object({
    provider: z.string(), model: z.string(), jobType: z.string(),
    calls: z.number().int(), inputTokens: z.number().int(), outputTokens: z.number().int(),
  })),
});
// Usage figures are a settings concern: the same right that edits company
// settings (read-only users and restricted users are refused).
aiRouter.get('/usage/summary', authenticate, requirePermission('company_settings', 'update'),
  describe({ summary: 'AI token usage per provider, model and job type for a date range', query: usageSummaryQuery, response: usageSummaryResponse }),
  async (req, res) => {
    const q = usageSummaryQuery.parse({ from: req.query['from'], to: req.query['to'] });
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const from = q.from ? new Date(q.from) : monthStart;
    const to = q.to ? new Date(q.to) : new Date();
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw AppError.badRequest('from and to must be valid dates');
    }
    if (to <= from) throw AppError.badRequest('to must be after from');
    res.json(await aiOrchestrator.getUsageSummaryByRange(req.tenantId, from, to));
  });
