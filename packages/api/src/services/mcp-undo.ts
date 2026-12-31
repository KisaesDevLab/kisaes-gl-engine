// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Reversing an AI connection change (U-302, mcp-undo-v1).
 *
 * Two callers reverse the entities an action's steps recorded
 * (mcp_action_steps), and both record per-entity progress in
 * mcp_action_reversals, in the reversal's own posting transaction (or just
 * after its 2xx when the reversal route never posts):
 *
 *   - Compensation (kind 'compensation'): the agent itself, while its row is
 *     `applying` (a later step failed). It sends the reversal with
 *     `X-CL-Action: <id>` and `Idempotency-Key: <id hex>_c<step>_<n>` (n:
 *     index of the entity in that step's ids). Only the reversal routes of
 *     REVERSAL_ROUTES marked `agent`, only for an entity the row's own step
 *     recorded, bypassing the route allow-list and the Delete/Void switch for
 *     that call only (MCP must still be on). Anything else is 409
 *     MCP_ACTION_MISMATCH. POST /mcp-actions/{id}/fail then reports
 *     `compensated` and `notReversed` steps.
 *   - Undo (kind 'undo'): a person, from Activity. POST /undo/start moves
 *     done | undo_partial -> undoing; the desktop then sends each reversal in
 *     the person's own session with `X-CL-Action: <id>` (the only use of the
 *     header a person has), so every route keeps its permission and closing
 *     date checks; POST /undo/finish moves undoing -> undone (every entity
 *     that can be undone was) or undo_partial (retry continues from the
 *     progress).
 *
 * A step that sent an email cannot be undone (MCP_UNDO_EMAIL); a step with
 * no reversal route (a statement match: untick it in the worksheet) is listed as cannot-undo too
 * (MCP_UNDO_NO_ROUTE). Both are left out of "every entity reversed" and
 * listed in `undo.cannotUndo`. A done ledger step that recorded no entity
 * (PR-A3) is listed as MCP_UNDO_NO_ENTITY and keeps the row from `undone`;
 * undo/start on a row with only such steps left is 409 MCP_UNDO_NO_ENTITY.
 */

import type { Request, Response } from 'express';
import { sql } from 'drizzle-orm';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import { AppError } from '../utils/errors.js';
import { log } from '../utils/logger.js';
import { MCP_AGENT_RULES } from '../desktop/route-classes.js';
import { ownerOnlyGates } from './owner-only-gates.js';
import { currentPrincipal, setPrincipalActionId } from './principal-context.js';
import * as store from './mcp-store.service.js';

export const X_CL_ACTION_HEADER = 'x-cl-action';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const A = '/api/v1';

export type ReversalKind = 'compensation' | 'undo';

export interface ReversalMark { step: number; entityId: string }

/** One reversal request bound to an action (agent compensation or a person's undo). */
export interface ReversalCtx {
  actionId: string;
  tenantId: string;
  userId: string;
  kind: ReversalKind;
  route: string;
  /** The reversal route's family (an edit reversal records only on its own write). */
  family?: Family;
  marks: ReversalMark[];
  /** Record only after a 2xx whose body passes this (feed undo answers 200 with failures). */
  resultCheck?: (body: unknown) => boolean;
  resultOk?: boolean;
  recordedTx?: Tx;
  recorded?: boolean;
}

declare global {
  namespace Express {
    interface Request {
      /** U-302: the reversal this request makes for an MCP action (compensation or undo). */
      mcpReversal?: ReversalCtx;
      /** U-302: the human X-CL-Action header was already checked (authenticate can run twice). */
      mcpReversalChecked?: boolean;
    }
  }
}

function mismatch(reason: string, extra: Record<string, unknown> = {}): AppError {
  return AppError.conflict('This request does not match the approved change.', 'MCP_ACTION_MISMATCH', { reason, ...extra });
}

// ── Reversal routes ─────────────────────────────────────────────────

export type Family =
  | 'void' | 'feedUndo' | 'reconCancel' | 'reconUndo' | 'inactivate' | 'listDelete' | 'attachDelete'
  | 'detach' | 'queueDelete' | 'ruleDelete' | 'draftDiscard' | 'reinstate' | 'reactivate' | 'edit' | 'salesDraftDelete';

/** `compensationOnly`: the agent's own compensation may use it; a person's undo may not (409 MCP_ACTION_MISMATCH path). */
interface RouteDef { pattern: string; family: Family; agent: boolean; target: 'path' | 'undoGroupId'; compensationOnly?: boolean }

const SALES_TAX_LISTS = ['agencies', 'codes', 'exemptions', 'items'];
const RECON_START = `POST ${A}/banking/reconciliations`;
const RECON_TICKS = `PUT ${A}/banking/reconciliations/{id}/lines`;
const RECON_COMPLETE = `POST ${A}/banking/reconciliations/{id}/complete`;
const RECON_TPLS = new Set([RECON_START, RECON_TICKS, RECON_COMPLETE]);
const FEED_ACCEPT = `POST ${A}/banking/feed/accept`;
const ATTACH_LINK = `POST ${A}/attachments/{id}/link`;

/** Every route that reverses an MCP step; `agent` ones are also the agent's compensation calls. */
export const REVERSAL_ROUTES: readonly RouteDef[] = [
  ...['transactions', 'bills', 'bill-payments', 'vendor-credits', 'invoices', 'payments', 'inventory/adjustments', 'daily-sales/entries']
    .map((b): RouteDef => ({ pattern: `POST ${A}/${b}/{id}/void`, family: 'void', agent: true, target: 'path' })),
  { pattern: `DELETE ${A}/transactions/{id}`, family: 'void', agent: true, target: 'path' },
  // A11 review: a daily-sales draft the change created (two-step: create, then post) cannot be voided (void refuses
  // unposted entries) and agents may not DELETE; as a compensation only, the agent deletes its own draft (the
  // route refuses a posted entry: that one is voided).
  { pattern: `DELETE ${A}/daily-sales/entries/{id}`, family: 'salesDraftDelete', agent: true, target: 'path', compensationOnly: true },
  { pattern: `POST ${A}/banking/feed/undo`, family: 'feedUndo', agent: true, target: 'undoGroupId' },
  { pattern: `POST ${A}/banking/reconciliations/{id}/cancel`, family: 'reconCancel', agent: true, target: 'path' },
  { pattern: `POST ${A}/banking/reconciliations/{id}/undo`, family: 'reconUndo', agent: false, target: 'path' },
  ...['accounts', 'contacts', 'items'].map((b): RouteDef => ({ pattern: `DELETE ${A}/${b}/{id}`, family: 'inactivate', agent: true, target: 'path' })),
  ...SALES_TAX_LISTS.map((l): RouteDef => ({ pattern: `POST ${A}/sales-tax/${l}/{id}/deactivate`, family: 'inactivate', agent: true, target: 'path' })),
  { pattern: `POST ${A}/tags/{id}/deactivate`, family: 'inactivate', agent: true, target: 'path' },
  { pattern: `POST ${A}/tags/{id}/reactivate`, family: 'reactivate', agent: false, target: 'path' },
  ...['tags', 'price-levels', 'unit-sets'].map((b): RouteDef => ({ pattern: `DELETE ${A}/${b}/{id}`, family: 'listDelete', agent: false, target: 'path' })),
  { pattern: `DELETE ${A}/attachments/{id}`, family: 'attachDelete', agent: true, target: 'path' },
  { pattern: `POST ${A}/attachments/{id}/unlink`, family: 'detach', agent: true, target: 'path' },
  { pattern: `DELETE ${A}/forms/email-queue/{id}`, family: 'queueDelete', agent: true, target: 'path' },
  { pattern: `DELETE ${A}/practice/conditional-rules/{id}`, family: 'ruleDelete', agent: false, target: 'path' },
  { pattern: `POST ${A}/document-drafts/{id}/discard`, family: 'draftDiscard', agent: false, target: 'path' },
  { pattern: `POST ${A}/transactions/{id}/reinstate`, family: 'reinstate', agent: false, target: 'path' },
  ...SALES_TAX_LISTS.map((l): RouteDef => ({ pattern: `POST ${A}/sales-tax/${l}/{id}/reactivate`, family: 'reactivate', agent: false, target: 'path' })),
  // A person undoes an edit with the same route (the `before` record and the new stamp); PUT accounts / contacts / items
  // with isActive true also reactivates an entry the change inactivated.
  // mcp-classes-v2: linking a document is Edit but is undone by detach (above), not by sending it again.
  ...MCP_AGENT_RULES.filter(([p, cls]) => cls === 'edit' && p.includes('{id}') && !RECON_TPLS.has(p) && !p.endsWith('/complete') && p !== ATTACH_LINK)
    .map(([p]): RouteDef => ({ pattern: p, family: 'edit', agent: false, target: 'path' })),
];

/** Creates that make something other than a transaction (their reversal is not a void). */
const NON_TXN_CREATES = new Set([
  ...['accounts', 'contacts', 'items', 'price-levels', 'unit-sets', 'tags', 'practice/conditional-rules', 'document-drafts',
    'attachments', 'customer-statement-runs'].map((b) => `POST ${A}/${b}`),
  ...SALES_TAX_LISTS.map((l) => `POST ${A}/sales-tax/${l}`),
  `POST ${A}/attachments/{id}/link`, FEED_ACCEPT, RECON_START,
]);

type StepLike = Pick<store.StoredStep, 'template' | 'cls' | 'stepKind'>;

function baseOf(pattern: string): string {
  return pattern.slice(pattern.indexOf(' ') + 1).replace(/\/\{id\}(\/[a-z-]+)?$/, '');
}

/** Whether `route` reverses `step` (the step's template decides; the entity is checked separately). */
export function routeReverses(route: RouteDef, step: StepLike): boolean {
  const t = step.template;
  switch (route.family) {
    case 'void': return (step.cls === 'create' && step.stepKind === 'ledger' && !NON_TXN_CREATES.has(t)) || t === RECON_COMPLETE;
    case 'feedUndo': return t === FEED_ACCEPT;
    case 'reconCancel': case 'reconUndo': return RECON_TPLS.has(t);
    case 'inactivate': case 'listDelete': return t === `POST ${baseOf(route.pattern)}`;
    case 'attachDelete': return t === `POST ${A}/attachments`;
    case 'detach': return t === `POST ${A}/attachments/{id}/link`;
    case 'queueDelete': return t.endsWith('/email-later');
    case 'ruleDelete': return t === `POST ${A}/practice/conditional-rules`;
    case 'draftDiscard': return t === `POST ${A}/document-drafts`;
    case 'reinstate': return step.cls === 'deleteVoid' && step.stepKind === 'ledger';
    case 'reactivate': return t === `POST ${baseOf(route.pattern)}/{id}/deactivate`;
    case 'salesDraftDelete': return t === `POST ${A}/daily-sales/entries`;
    case 'edit': return t === route.pattern || (route.pattern.startsWith('PUT ') && t === `DELETE ${baseOf(route.pattern)}/{id}`);
  }
}

/** A step that sent an email: never undone. */
export function isEmailSent(step: StepLike): boolean {
  return step.cls === 'sendPrint' && /\/email$/.test(step.template);
}

/** PR-A3 (S3): a done ledger step that recorded no entity. */
export const NO_ENTITY = 'MCP_UNDO_NO_ENTITY';

/** MCP_UNDO_EMAIL | MCP_UNDO_NO_ROUTE for a step a person cannot undo; null otherwise. */
export function cannotUndo(step: StepLike): string | null {
  if (isEmailSent(step)) return 'MCP_UNDO_EMAIL';
  return REVERSAL_ROUTES.some((r) => routeReverses(r, step)) ? null : 'MCP_UNDO_NO_ROUTE';
}

const COMPILED = REVERSAL_ROUTES.map((r) => {
  const sp = r.pattern.indexOf(' ');
  return { def: r, method: r.pattern.slice(0, sp), segs: r.pattern.slice(sp + 1).split('/').filter(Boolean) };
});

/** The reversal route of a request and its path id, or null. */
export function reversalRouteOf(method: string, url: string): { def: RouteDef; pathId: string | null } | null {
  const segs = url.split('?')[0]!.split('/').filter(Boolean).map((s) => s.toLowerCase());
  const m = method.toUpperCase();
  for (const c of COMPILED) {
    if (c.method !== m || c.segs.length !== segs.length) continue;
    let id: string | null = null;
    const ok = c.segs.every((s, i) => {
      if (s === '{id}') { if (!UUID_RE.test(segs[i]!)) return false; id = segs[i]!; return true; }
      return s === segs[i];
    });
    if (ok) return { def: c.def, pathId: id };
  }
  return null;
}

// ── An action's recorded entities ───────────────────────────────────

export interface StepTargets { step: number; template: string; cls: store.StoredStep['cls']; stepKind: store.StoredStep['stepKind']; targets: string[] }

/**
 * The entities each done step stands for: its recorded ids, or (a step that
 * recorded none, e.g. set-semantics ticks or an inactivate) the ids in its
 * concrete path, with {step:N} resolved.
 */
export async function stepTargets(exec: DbOrTx, actionId: string, steps: readonly store.StoredStep[], nextStep: number): Promise<StepTargets[]> {
  const r = await exec.execute<{ step: number; entity_ids: string[] }>(sql`SELECT step, entity_ids::text[] AS entity_ids
    FROM mcp_action_steps WHERE action_id = ${actionId} ORDER BY step`);
  const rec = new Map(r.rows.map((x) => [x.step, (x.entity_ids ?? []).map((e) => e.toLowerCase())]));
  const out: StepTargets[] = [];
  // The steps of a restored row may be any JSON: what is no step names no record.
  for (const [i, s] of (Array.isArray(steps) ? steps as readonly store.StoredStep[] : []).entries()) {
    if (i >= nextStep && !rec.has(i)) continue;
    let ids = rec.get(i) ?? [];
    if (ids.length === 0 && typeof s?.path === 'string') {
      const path = s.path.split('?')[0]!.replace(/\{step:(\d+)\}/g, (_m, n: string) => rec.get(Number(n))?.[0] ?? '');
      ids = path.split('/').filter((seg) => UUID_RE.test(seg)).map((x) => x.toLowerCase());
    }
    out.push({ step: i, template: s?.template, cls: s?.cls, stepKind: s?.stepKind, targets: [...new Set(ids)] });
  }
  return out;
}

/**
 * `step:entity` -> the kind that reversed it. Compensation sees only its own
 * rows; an undo also counts what the agent already compensated (a failed or
 * rejected-after-partial row a person then undoes: those entities are
 * reversed, never reversed twice).
 */
async function reversedMap(exec: DbOrTx, actionId: string, kind: ReversalKind): Promise<Map<string, ReversalKind>> {
  const r = await exec.execute<{ step: number; entity_id: string; kind: ReversalKind }>(sql`SELECT step, entity_id::text AS entity_id, kind
    FROM mcp_action_reversals WHERE action_id = ${actionId} ${kind === 'compensation' ? sql`AND kind = 'compensation'` : sql``}
    ORDER BY created_at`);
  const out = new Map<string, ReversalKind>();
  for (const x of r.rows) {
    const k = `${x.step}:${x.entity_id.toLowerCase()}`;
    if (!out.has(k)) out.set(k, x.kind);
  }
  return out;
}
async function reversedSet(exec: DbOrTx, actionId: string, kind: ReversalKind): Promise<Set<string>> {
  return new Set((await reversedMap(exec, actionId, kind)).keys());
}

type BindRow = { id: string; status: string; connection_id: string; company_id: string; steps: store.StoredStep[]; next_step: number };

function targetOf(req: Request, def: RouteDef, pathId: string | null): string | null {
  if (def.target === 'path') return pathId;
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || body['feedItemIds'] !== undefined) return null;
  const g = body['undoGroupId'];
  return typeof g === 'string' && UUID_RE.test(g) ? g.toLowerCase() : null;
}

/** Feed undo answers 200 even when a row was not undone: reversed only when every row was. */
function feedUndoOk(body: unknown): boolean {
  const b = body as { undone?: unknown[]; failures?: unknown[] } | null;
  return Array.isArray(b?.undone) && b!.undone!.length > 0 && Array.isArray(b?.failures) && b!.failures!.length === 0;
}

async function marksFor(row: BindRow, def: RouteDef, target: string, kind: ReversalKind): Promise<{ marks: ReversalMark[]; already: boolean; email: boolean }> {
  const targets = await stepTargets(db, row.id, row.steps, row.next_step);
  const done = await reversedSet(db, row.id, kind);
  const marks: ReversalMark[] = [];
  let already = false;
  let email = false;
  for (const t of targets) {
    if (!t.targets.includes(target)) continue;
    if (isEmailSent(t)) { email = true; continue; }
    if (!routeReverses(def, t)) continue;
    if (done.has(`${t.step}:${target}`)) { already = true; continue; }
    marks.push({ step: t.step, entityId: target });
  }
  return { marks, already, email };
}

function alreadyReversed(): AppError {
  return AppError.conflict('This part of the change was already reversed.', 'MCP_ALREADY_REVERSED');
}
function undoEmail(): AppError {
  return AppError.conflict('An email that was sent cannot be undone.', 'MCP_UNDO_EMAIL');
}

// ── Agent compensation (bound by the agent gate) ────────────────────

const COMP_KEY_RE = /^([0-9a-f]{32})_c(\d{1,3})_(\d{1,4})$/;

/** An agent request that names an action and carries a compensation Idempotency-Key. */
export function isCompensationRequest(req: Request): boolean {
  const key = req.headers['idempotency-key'];
  return req.headers[X_CL_ACTION_HEADER] !== undefined && typeof key === 'string' && COMP_KEY_RE.test(key);
}

/**
 * Checks an agent's compensation call (see the header); throws 409
 * MCP_ACTION_MISMATCH {reason} (or MCP_ALREADY_REVERSED) otherwise. On
 * success the request carries `mcpReversal` and the principal's action id.
 */
export async function bindAgentCompensation(req: Request): Promise<void> {
  const actionId = req.headers[X_CL_ACTION_HEADER];
  if (typeof actionId !== 'string' || !UUID_RE.test(actionId)) throw mismatch('not_found');
  const m = COMP_KEY_RE.exec(String(req.headers['idempotency-key']));
  if (!m || m[1] !== actionId.replace(/-/g, '').toLowerCase()) throw mismatch('key');
  const step = Number(m[2]);
  const index = Number(m[3]);
  const r = await db.execute<BindRow>(sql`SELECT id, status, connection_id, company_id, steps, next_step FROM mcp_actions
    WHERE id = ${actionId} AND tenant_id = ${req.tenantId} AND connection_id = ${req.userId} AND company_id = ${req.agentCompanyId ?? null}`);
  const row = r.rows[0];
  if (!row) throw mismatch('not_found');
  if (row.status !== 'applying') throw mismatch('state', { status: row.status });
  const route = reversalRouteOf(req.method, req.originalUrl || req.url);
  if (!route || !route.def.agent) throw mismatch('path');
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (contentType && !/^application\/([a-z0-9.+-]*\+)?json\b/.test(contentType)) {
    throw new AppError(415, 'Send the change as JSON.', 'MCP_UNSUPPORTED_MEDIA');
  }
  const targets = await stepTargets(db, row.id, row.steps, row.next_step);
  const own = targets.find((t) => t.step === step);
  const entity = own?.targets[index];
  if (!own || !entity) throw mismatch('step');
  const target = targetOf(req, route.def, route.pathId);
  if (target !== entity) throw mismatch('path');
  const { marks, already } = await marksFor(row, route.def, target, 'compensation');
  if (!marks.some((x) => x.step === step)) {
    if (already) throw alreadyReversed();
    throw mismatch('path');
  }
  bindReversal(req, {
    actionId: row.id, tenantId: req.tenantId, userId: req.userId, kind: 'compensation', route: route.def.pattern, family: route.def.family, marks,
    ...(route.def.family === 'feedUndo' ? { resultCheck: feedUndoOk } : {}),
  });
  setPrincipalActionId(req, row.id);
}

// ── A person's undo (bound in authenticate) ─────────────────────────

/**
 * A person's request carrying X-CL-Action: allowed only to undo a row that
 * is `undoing`, on a reversal route whose target is an entity the row's own
 * steps recorded. Anything else is 409 MCP_ACTION_MISMATCH {reason}; a
 * sent email 409 MCP_UNDO_EMAIL. No header: nothing happens.
 */
export async function bindHumanReversal(req: Request): Promise<void> {
  if (req.mcpReversalChecked || req.principalKind === 'agent') return;
  const header = req.headers[X_CL_ACTION_HEADER];
  if (header === undefined) return;
  req.mcpReversalChecked = true;
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())) return;
  if (typeof header !== 'string' || !UUID_RE.test(header)) throw mismatch('not_found');
  // PR-A3: always the request's own company, resolved as companyContext will (header, `_company`, or the
  // fallback company), never only when X-Company-Id is sent.
  const { resolveRequestCompanyId } = await import('../middleware/company.js');
  let companyId: string;
  try { companyId = await resolveRequestCompanyId(req); } catch { throw mismatch('not_found'); }
  const r = await db.execute<BindRow>(sql`SELECT id, status, connection_id, company_id, steps, next_step FROM mcp_actions
    WHERE id = ${header} AND tenant_id = ${req.tenantId} AND company_id = ${companyId}`);
  const row = r.rows[0];
  if (!row) throw mismatch('not_found');
  if (row.status !== 'undoing') throw mismatch('state', { status: row.status });
  const route = reversalRouteOf(req.method, req.originalUrl || req.url);
  if (!route || route.def.compensationOnly) throw mismatch('path');
  const target = targetOf(req, route.def, route.pathId);
  if (!target) throw mismatch('path');
  const { marks, already, email } = await marksFor(row, route.def, target, 'undo');
  if (marks.length === 0) {
    if (email) throw undoEmail();
    if (already) throw alreadyReversed();
    throw mismatch('path');
  }
  if (route.def.family === 'edit') assertEditRestoreBody(req, row, marks);
  bindReversal(req, {
    actionId: row.id, tenantId: req.tenantId, userId: req.userId, kind: 'undo', route: route.def.pattern, family: route.def.family, marks,
    ...(route.def.family === 'feedUndo' ? { resultCheck: feedUndoOk } : {}),
  });
}

/**
 * A11 review B1: a person's undo of an edit is the edit route itself, sent
 * with the record as it was before the change (`before`, the edit body's own
 * shape) and the record's current stamp. The body must be a JSON object that
 * carries `expectedUpdatedAt` and every field the change's edit step set
 * (undoing an inactivate through PUT needs `isActive: true`). Fields the
 * route does not take are refused by validate() (unknown_fields). Anything
 * else is 400 MCP_UNDO_EDIT_BODY {missing}: a 200 that restored nothing is
 * never recorded as an undo.
 */
function assertEditRestoreBody(req: Request, row: BindRow, marks: readonly ReversalMark[]): void {
  const body = req.body as Record<string, unknown> | undefined;
  const refuse = (missing: string[]) => AppError.badRequest(
    'Send the record as it was before the change, with its current updatedAt as expectedUpdatedAt.', 'MCP_UNDO_EDIT_BODY', { missing });
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw refuse(['body']);
  const missing = new Set<string>();
  if (typeof body['expectedUpdatedAt'] !== 'string') missing.add('expectedUpdatedAt');
  for (const m of marks) {
    const s = row.steps[m.step];
    if (!s) continue;
    if (s.method === 'DELETE') {
      if (body['isActive'] !== true) missing.add('isActive');
      continue;
    }
    let edited: unknown = null;
    try { edited = s.body ? JSON.parse(s.body) : null; } catch { edited = null; }
    if (edited && typeof edited === 'object' && !Array.isArray(edited)) {
      for (const k of Object.keys(edited as Record<string, unknown>)) {
        if (k !== 'expectedUpdatedAt' && !(k in body)) missing.add(k);
      }
    }
  }
  if (missing.size > 0) throw refuse([...missing]);
}

// ── Recording ───────────────────────────────────────────────────────

function bindReversal(req: Request, ctx: ReversalCtx): void {
  req.mcpReversal = ctx;
  const res = req.res as Response | undefined;
  if (!res) return;
  res.on('finish', () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    // A result-checked reversal (feed undo) records only in its own transaction (recordResultReversal).
    if (ctx.resultCheck || ctx.recordedTx !== undefined) { ctx.recorded = ctx.recordedTx !== undefined; return; }
    // A11 review B1: an edit reversal counts only when its own write recorded it (in the posting transaction);
    // a 200 alone is not proof the record was put back.
    if (ctx.family === 'edit') {
      log.warn({ component: 'mcp', event: 'reversal_unrecorded', route: ctx.route });
      return;
    }
    void db.transaction(async (tx) => {
      ctx.recordedTx = tx;
      await writeReversal(tx, ctx);
    }).then(() => { ctx.recorded = true; }).catch((err: unknown) => {
      delete ctx.recordedTx;
      log.warn({ component: 'mcp', event: 'reversal_record_failed', route: ctx.route, error: err instanceof Error ? err.name : 'unknown' });
    });
  });
}

async function writeReversal(tx: Tx, c: ReversalCtx): Promise<void> {
  const want = c.kind === 'compensation' ? 'applying' : 'undoing';
  const r = await tx.execute<{ status: string }>(sql`SELECT status FROM mcp_actions WHERE id = ${c.actionId} AND tenant_id = ${c.tenantId} FOR UPDATE`);
  const status = r.rows[0]?.status ?? null;
  if (status !== want) throw mismatch('state', { status, at: 'commit' });
  for (const m of c.marks) {
    await tx.execute(sql`INSERT INTO mcp_action_reversals (action_id, tenant_id, step, entity_id, kind, route, reversed_by)
      VALUES (${c.actionId}, ${c.tenantId}, ${m.step}, ${m.entityId}, ${c.kind}, ${c.route}, ${c.userId})
      ON CONFLICT DO NOTHING`);
  }
}

/**
 * Called from recordActionStep (claimIdempotency, recordIdempotentEntity,
 * the audit writer): records the bound reversal on the posting transaction
 * `tx`, once. A no-op without one, and for reversals recorded from their
 * result (feed undo).
 */
export async function recordReversalOnTx(tx: Tx): Promise<void> {
  const c = currentPrincipal()?.reversal;
  if (!c || c.resultCheck || c.recordedTx) return;
  c.recordedTx = tx;
  try {
    await writeReversal(tx, c);
  } catch (err) {
    delete c.recordedTx;
    throw err;
  }
}

/**
 * For a reversal whose success shows only in its result (feed undo answers
 * 200 with failures): the service calls this on its own transaction with the
 * result before it commits; the progress is recorded when `body` passes the
 * check (every row undone).
 */
export async function recordResultReversal(tx: Tx, body: unknown): Promise<void> {
  const c = currentPrincipal()?.reversal;
  if (!c || !c.resultCheck || c.recordedTx || !c.resultCheck(body)) return;
  c.recordedTx = tx;
  try {
    await writeReversal(tx, c);
  } catch (err) {
    delete c.recordedTx;
    throw err;
  }
}

/** Forgets a reversal recorded on `tx` after that transaction rolled back. */
export function releaseRolledBackReversal(tx: Tx): void {
  const c = currentPrincipal()?.reversal;
  if (c && c.recordedTx === tx) delete c.recordedTx;
}

// ── Views ───────────────────────────────────────────────────────────

export interface UndoView {
  state: string;
  entities: Array<{ step: number; entityId: string; reversed: boolean; kind: ReversalKind | null }>;
  cannotUndo: Array<{ step: number; code: string }>;
}

const UNDO_VIEW_STATES = new Set(['done', 'failed', 'interrupted', 'undoing', 'undone', 'undo_partial']);

/**
 * States a person may start an undo from. `failed` and `interrupted` rows
 * carry committed steps a person must be able to reverse (a half-applied
 * change never ends where nothing can put it back); undoStart refuses a row
 * with nothing left to reverse (MCP_UNDO_NOTHING).
 */
const UNDO_START_STATES = new Set(['done', 'undo_partial', 'failed', 'interrupted']);

/**
 * The `undo` block of Activity rows in a done / failed / interrupted / undo
 * state (null for the others). `entities[].kind` is the kind that reversed
 * the entity (an agent's compensation or a person's undo).
 */
export async function undoViewsOf(exec: DbOrTx, rows: ReadonlyArray<{ id: string; status: string; steps: store.StoredStep[]; next_step: number }>): Promise<Map<string, UndoView>> {
  const out = new Map<string, UndoView>();
  for (const row of rows) {
    if (!UNDO_VIEW_STATES.has(row.status)) continue;
    const targets = await stepTargets(exec, row.id, row.steps, row.next_step);
    const done = await reversedMap(exec, row.id, 'undo');
    const view: UndoView = { state: row.status, entities: [], cannotUndo: [] };
    for (const t of targets) {
      const code = cannotUndo(t);
      if (code) { view.cannotUndo.push({ step: t.step, code }); continue; }
      // PR-A3 (S3): a ledger step that committed but recorded no entity (and names none in its path) cannot be
      // reversed from here; it keeps the row out of `undone` (compensationOf lists it as not reversed too).
      if (t.stepKind === 'ledger' && t.targets.length === 0) { view.cannotUndo.push({ step: t.step, code: NO_ENTITY }); continue; }
      for (const e of t.targets) {
        const by = done.get(`${t.step}:${e}`) ?? null;
        view.entities.push({ step: t.step, entityId: e, reversed: by !== null, kind: by });
      }
    }
    out.set(row.id, view);
  }
  return out;
}

/** For a failed row: steps whose every entity the agent compensated, and the done steps it did not. */
export async function compensationOf(exec: DbOrTx, row: { id: string; steps: store.StoredStep[]; next_step: number }): Promise<{ compensated: number[]; notReversed: number[] }> {
  const targets = await stepTargets(exec, row.id, row.steps, row.next_step);
  const done = await reversedSet(exec, row.id, 'compensation');
  const compensated: number[] = [];
  const notReversed: number[] = [];
  for (const t of targets) {
    const all = t.targets.length > 0 && t.targets.every((e) => done.has(`${t.step}:${e}`));
    (all ? compensated : notReversed).push(t.step);
  }
  return { compensated, notReversed };
}

// ── Undo start / finish (session) ───────────────────────────────────

function isReconAdmin(req: Request): boolean {
  // The reconcile undo route's rule (requireReconcileAdmin): owner-only in desktop mode.
  return req.isSuperAdmin === true || req.userRole === 'owner' || !ownerOnlyGates();
}

export async function undoStart(req: Request, id: string): Promise<{ action: store.ActionView }> {
  return db.transaction(async (tx) => {
    const row = await store.lockAction(tx, req.tenantId, req.companyId, id);
    if (!UNDO_START_STATES.has(row.status)) throw store.actionState(row.status);
    await store.assertViewerSeesAll(req, row);
    await store.assertTargetPermissions(req, row.steps);
    const view = (await undoViewsOf(tx, [row])).get(row.id)!;
    const pending = view.entities.filter((e) => !e.reversed);
    const unknown = view.cannotUndo.filter((c) => c.code === NO_ENTITY).map((c) => c.step);
    if (pending.length === 0 && unknown.length > 0) {
      // PR-A3 (S3): not "nothing to undo": part of the change was made but the engine cannot tell what to reverse.
      throw AppError.conflict('Part of this change can\'t be undone here because what it made was not recorded. Check it and reverse it by hand.',
        NO_ENTITY, { status: row.status, steps: unknown });
    }
    if (pending.length === 0) {
      // Nothing committed, or everything already reversed (or only a sent email): there is nothing to undo.
      throw AppError.conflict('There is nothing left to undo in this change.', 'MCP_UNDO_NOTHING', { status: row.status });
    }
    const targets = await stepTargets(tx, row.id, row.steps, row.next_step);
    const recon = targets.filter((t) => RECON_TPLS.has(t.template));
    if (recon.length > 0) {
      // Q-P27e (the reconcile undo route's rule): only an Admin, and only the newest reconciliation of its account.
      if (!isReconAdmin(req)) throw AppError.forbidden('Only a company administrator can undo a reconciliation', 'RECONCILE_ADMIN_REQUIRED');
      const ids = [...new Set(recon.flatMap((t) => t.targets))];
      const later = await tx.execute<{ id: string; latest: string }>(sql`SELECT r.id, l.id AS latest FROM reconciliations r
        JOIN reconciliations l ON l.tenant_id = r.tenant_id AND l.account_id = r.account_id AND l.id <> r.id AND l.status = 'complete'
          AND (l.statement_date > r.statement_date OR (l.statement_date = r.statement_date AND l.completed_at > r.completed_at))
        WHERE r.tenant_id = ${req.tenantId} AND r.id = ANY(${sql`ARRAY[${sql.join(ids.map((x) => sql`${x}`), sql`, `)}]::uuid[]`}) LIMIT 1`);
      if (later.rows[0]) {
        throw AppError.conflict('Only the most recent reconciliation of an account can be undone.', 'RECONCILIATION_NOT_LATEST',
          { latestReconciliationId: later.rows[0].latest });
      }
    }
    await store.transition(tx, req.tenantId, id, row.status, 'undoing', req.userId, { undo: 'start' });
    return { action: await store.reread(tx, req, id) };
  });
}

export async function undoFinish(req: Request, id: string): Promise<{ action: store.ActionView }> {
  return db.transaction(async (tx) => {
    const row = await store.lockAction(tx, req.tenantId, req.companyId, id);
    if (row.status !== 'undoing') throw store.actionState(row.status);
    await store.assertViewerSeesAll(req, row);
    const view = (await undoViewsOf(tx, [row])).get(row.id)!;
    // PR-A3 (S3): a committed step with no recorded entity was not reversed, so the row is never `undone`.
    const all = view.entities.length > 0 && view.entities.every((e) => e.reversed) && !view.cannotUndo.some((c) => c.code === NO_ENTITY);
    const to = all ? 'undone' : 'undo_partial';
    await store.transition(tx, req.tenantId, id, 'undoing', to, req.userId, {
      undo: 'finish', reversed: view.entities.filter((e) => e.reversed).length, remaining: view.entities.filter((e) => !e.reversed).length,
      cannotUndo: view.cannotUndo.map((c) => c.step),
    });
    return { action: await store.reread(tx, req, id) };
  });
}
