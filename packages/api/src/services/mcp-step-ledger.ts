// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The MCP write binding and step ledger (U-300 B, mcp-step-ledger-v1).
 *
 * Binding (S13), run by the agent gate for every agent request whose rule
 * class is not `read`:
 *   - no `X-CL-Action`                                   -> 403 MCP_NO_ACTION;
 *   - the action is not an `applying` row of the agent's own connection, or
 *     `Idempotency-Key` is not `<action uuid hex>_<step>`, or `<step>` is
 *     not the next step, or method / template / concrete path / body
 *     SHA-256 differ from the stored step               -> 409 MCP_ACTION_MISMATCH {reason};
 *   - the step already committed                         -> 409 MCP_STEP_DONE {step, entityIds};
 *   - a body that is neither JSON nor multipart          -> 415 MCP_UNSUPPORTED_MEDIA.
 * The body hash comes from a `verify` hook on both JSON parsers (the raw
 * bytes received) and, for multipart, from the uploaded file
 * (`assertAgentFileStep`, called after multer).
 *
 * Ledger: `recordActionStep(tx, entity)` writes `mcp_action_steps` in the
 * posting transaction. It runs from claimIdempotency (before its no-context
 * return) and recordIdempotentEntity, so every posting choke point records
 * the step together with its journal lines; the first call locks the action
 * row and re-checks `applying` + the next step (the gate ran outside the
 * transaction), later calls on the same transaction add entity ids. The last
 * step's commit sets `done`. Steps that never reach a claim (`setIdem`,
 * email) are recorded after a 2xx response. The table outlives the 24 h
 * Idempotency-Key TTL, so a resend after a crash learns the entity ids.
 *
 * Supersede: a person's save carrying `X-CL-Supersedes: <action id>` flips
 * that person's claimed row to `superseded` in the same posting transaction
 * (409 MCP_SUPERSEDE_LOST, rolling the save back, when it is no longer
 * theirs).
 */

import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request, Response } from 'express';
import { sql } from 'drizzle-orm';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import { auditLog } from '../middleware/audit.js';
import { AppError } from '../utils/errors.js';
import { log } from '../utils/logger.js';
import type { McpAgentRoute, McpStepKind } from '../desktop/route-classes.js';
import { currentPrincipal, setPrincipalActionId, setSupersedeWatcher } from './principal-context.js';
import { scanJsonKeys } from '../utils/json-dup-keys.js';
import { EMPTY_SHA256, finishPendingRevoke, multipartSha, type StoredStep } from './mcp-store.service.js';
import { recordReversalOnTx, releaseRolledBackReversal } from './mcp-undo.js';

export const X_CL_ACTION = 'x-cl-action';
export const X_CL_SUPERSEDES = 'x-cl-supersedes';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One agent write bound to one step of one action. Shared by reference with the principal store. */
export interface McpStepCtx {
  actionId: string;
  tenantId: string;
  connectionId: string;
  step: number;
  total: number;
  stepKind: McpStepKind;
  template: string;
  /** The database transaction that recorded the step (re-entrant per tx). */
  recordedTx?: Tx;
  /** The first record, while it runs (re-entrant calls wait for it). */
  recording?: Promise<void>;
  /** Set once the step row committed or was recorded after the response. */
  recorded?: boolean;
}

/** A person's save that supersedes their claimed row. */
export interface SupersedeCtx {
  actionId: string;
  tenantId: string;
  userId: string;
  appliedTx?: Tx;
}

declare global {
  namespace Express {
    interface Request {
      /** SHA-256 hex of the raw JSON body, when the request carries X-CL-Action (verify hook). */
      mcpRawBodySha256?: string;
      /** The raw JSON body repeats a key at some level (verify hook; such a body is never applied). */
      mcpRawBodyDupKey?: boolean;
      /** The bound step of an agent write (set by the gate). */
      mcpStep?: McpStepCtx;
      /** A multipart step's expected file SHA-256 (checked after multer). */
      mcpExpectedFileSha256?: string;
      /** A person's X-CL-Supersedes, once validated. */
      mcpSupersede?: SupersedeCtx;
    }
  }
}

/** Test diagnostics: ledger steps that answered 2xx without a step row in their posting transaction. */
export const __mcpStepDiagnostics: { unrecorded: string[] } = { unrecorded: [] };

const isTest = () => process.env['NODE_ENV'] === 'test';

// ── Errors ───────────────────────────────────────────────────────────

export function mismatch(
  reason: 'not_found' | 'state' | 'step' | 'path' | 'body' | 'key' | 'method' | 'compensating', extra: Record<string, unknown> = {},
): AppError {
  return AppError.conflict('This request does not match the approved change.', 'MCP_ACTION_MISMATCH', { reason, ...extra });
}

/**
 * PR-A3 (B1 backstop): once the agent has started reversing a change (any
 * `compensation` reversal row), no forward step of it runs again; only more
 * compensation (bound by bindAgentCompensation, never here).
 */
async function assertNotCompensating(exec: DbOrTx, actionId: string): Promise<void> {
  const r = await exec.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM mcp_action_reversals
    WHERE action_id = ${actionId} AND kind = 'compensation'`);
  if ((r.rows[0]?.n ?? 0) > 0) throw mismatch('compensating');
}
function noAction(): AppError {
  return AppError.forbidden('An AI connection changes the books only through an approved change.', 'MCP_NO_ACTION');
}

// ── Raw body hash (both JSON parsers) ────────────────────────────────

/**
 * `verify` hook for express.json: keeps the SHA-256 of the exact bytes
 * received, only for requests that name an MCP action (people and every
 * other caller pay nothing). body-parser skips `verify` for an empty body;
 * the gate then uses the hash of the empty string.
 */
export function mcpRawBodyVerify(req: IncomingMessage, _res: ServerResponse, buf: Buffer): void {
  if (req.headers[X_CL_ACTION] === undefined) return;
  (req as Request).mcpRawBodySha256 = crypto.createHash('sha256').update(buf).digest('hex');
  // SF2: the exact bytes applied have one value per key (a change stored before the propose-time check included).
  if (buf.length > 0 && scanJsonKeys(buf.toString('utf8')) === 'dup_key') (req as Request).mcpRawBodyDupKey = true;
}

// ── Binding (the agent gate) ─────────────────────────────────────────

function single(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v.length === 1 ? v[0] : '\u0000many';
  return v;
}

function hasBody(req: Request): boolean {
  const len = req.headers['content-length'];
  if (len !== undefined) return Number(len) > 0;
  return req.headers['transfer-encoding'] !== undefined;
}

function normalizePath(p: string): { path: string; query: string } {
  const [rawPath, rawQuery] = p.split('?', 2) as [string, string | undefined];
  const segs = rawPath.split('/').filter((s) => s.length > 0).map((s) => {
    try { return decodeURIComponent(s).toLowerCase(); } catch { return s.toLowerCase(); }
  });
  const params = new URLSearchParams(rawQuery ?? '');
  params.delete('_company');
  const entries = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { path: `/${segs.join('/')}`, query: new URLSearchParams(entries).toString() };
}

type BindRow = { id: string; status: string; steps: StoredStep[]; next_step: number };

/**
 * Checks an agent write against its action (see the header). Throws; on
 * success the request carries `mcpStep` and the principal's action id.
 */
export async function bindAgentWrite(req: Request, route: McpAgentRoute): Promise<void> {
  if (req.headers[X_CL_SUPERSEDES] !== undefined) {
    throw new AppError(403, 'An AI connection cannot do this. A person can, in ClientLedger.', 'MCP_OFF_LIMITS', { reason: 'supersede' });
  }
  const actionId = single(req.headers[X_CL_ACTION] as string | string[] | undefined);
  if (actionId === undefined) throw noAction();
  if (!UUID_RE.test(actionId)) throw mismatch('not_found');

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  const isJson = /^application\/([a-z0-9.+-]*\+)?json\b/.test(contentType);
  const isMultipart = contentType.startsWith('multipart/form-data');
  if (hasBody(req) && !isJson && !isMultipart) {
    throw new AppError(415, 'Send the change as JSON (or a file upload).', 'MCP_UNSUPPORTED_MEDIA');
  }

  const r = await db.execute<BindRow>(sql`SELECT id, status, steps, next_step FROM mcp_actions
    WHERE id = ${actionId} AND tenant_id = ${req.tenantId} AND connection_id = ${req.userId}
      AND company_id = ${req.agentCompanyId ?? null}`);
  const row = r.rows[0];
  if (!row) throw mismatch('not_found');

  const key = single(req.headers['idempotency-key'] as string | string[] | undefined) ?? '';
  const m = /^([0-9a-f]{32})_(\d{1,3})$/.exec(key);
  if (!m || m[1] !== actionId.replace(/-/g, '').toLowerCase()) throw mismatch('key');
  const step = Number(m[2]);
  const s = row.steps[step];
  if (!s) throw mismatch('step');

  if (step < row.next_step) {
    const done = await db.execute<{ entity_ids: string[] }>(sql`SELECT entity_ids::text[] AS entity_ids FROM mcp_action_steps
      WHERE action_id = ${actionId} AND step = ${step}`);
    throw AppError.conflict('This step of the change is already done.', 'MCP_STEP_DONE', { step, entityIds: done.rows[0]?.entity_ids ?? [] });
  }
  if (row.status !== 'applying') throw mismatch('state', { status: row.status });
  await assertNotCompensating(db, actionId);
  if (step !== row.next_step) throw mismatch('step');
  if (s.method !== req.method.toUpperCase()) throw mismatch('method');
  if (s.template !== route.pattern) throw mismatch('path');

  // {step:N} stands for the first entity id step N recorded.
  const refs = [...s.path.matchAll(/\{step:(\d+)\}/g)].map((x) => Number(x[1]));
  let expected = s.path;
  if (refs.length > 0) {
    const ids = await db.execute<{ step: number; first: string | null }>(sql`SELECT step, (entity_ids[1])::text AS first
      FROM mcp_action_steps WHERE action_id = ${actionId}`);
    const byStep = new Map(ids.rows.map((x) => [x.step, x.first]));
    for (const n of refs) {
      const id = byStep.get(n);
      if (!id) throw mismatch('path');
      expected = expected.replace(`{step:${n}}`, id);
    }
  }
  const want = normalizePath(expected);
  const got = normalizePath(req.originalUrl || req.url);
  if (want.path !== got.path || want.query !== got.query) throw mismatch('path');

  if (s.contentType === 'multipart') {
    if (!isMultipart) throw mismatch('body');
    req.mcpExpectedFileSha256 = s.bodySha256;
  } else {
    if (isMultipart) throw mismatch('body');
    if (req.mcpRawBodyDupKey) throw mismatch('body', { detail: 'body_dup_key' });
    const sha = req.mcpRawBodySha256 ?? EMPTY_SHA256;
    if (sha !== s.bodySha256) throw mismatch('body');
  }

  const ctx: McpStepCtx = {
    actionId, tenantId: req.tenantId, connectionId: req.userId, step, total: row.steps.length, stepKind: s.stepKind, template: s.template,
  };
  req.mcpStep = ctx;
  setPrincipalActionId(req, actionId);
  watchResponse(req, req.res as Response | undefined);
}

/** After multer: a multipart step's file must be the one proposed (409 MCP_ACTION_MISMATCH body). */
export function assertAgentFileStep(req: Request, file: Buffer | undefined, originalName?: string): void {
  if (!req.mcpStep || req.mcpExpectedFileSha256 === undefined) return;
  const sha = crypto.createHash('sha256').update(file ?? Buffer.alloc(0)).digest('hex');
  // E2/S2: the form fields (where the file goes) are bound with the bytes. Security review 2 (M5): a repeated
  // field (multer gives an array) is refused, and the file name is bound too.
  const fields: Record<string, string> = {};
  const body = (req.body ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(body)) {
    if (typeof v !== 'string') throw mismatch('body', { detail: 'field_not_single' });
    fields[k] = v;
  }
  const name = originalName ?? (req as Request & { file?: { originalname?: string } }).file?.originalname ?? '';
  if (multipartSha(fields, sha, name) !== req.mcpExpectedFileSha256) throw mismatch('body');
}

// ── Recording ────────────────────────────────────────────────────────

function stepCtx(): McpStepCtx | undefined {
  return currentPrincipal()?.step ?? undefined;
}

/** Inserts the step row, advances next_step and, for the last step, sets done; all on `tx`. */
async function writeStep(tx: Tx, s: McpStepCtx, entity: { type: string; id: string } | null): Promise<void> {
  const r = await tx.execute<{ status: string; next_step: number }>(sql`SELECT status, next_step FROM mcp_actions
    WHERE id = ${s.actionId} AND tenant_id = ${s.tenantId} FOR UPDATE`);
  const row = r.rows[0];
  if (!row || row.status !== 'applying') throw mismatch('state', { status: row?.status ?? null, at: 'commit' });
  // Under the row lock writeReversal also takes: a compensation that started meanwhile wins.
  await assertNotCompensating(tx, s.actionId);
  if (row.next_step !== s.step) throw mismatch('step');
  await tx.execute(sql`INSERT INTO mcp_action_steps (action_id, tenant_id, step, entity_type, entity_ids)
    VALUES (${s.actionId}, ${s.tenantId}, ${s.step}, ${entity?.type ?? null},
      ${entity ? sql`ARRAY[${entity.id}]::uuid[]` : sql`'{}'::uuid[]`})`);
  const last = s.step + 1 >= s.total;
  await tx.execute(sql`UPDATE mcp_actions SET next_step = ${s.step + 1}, updated_at = now()
    ${last ? sql`, status = 'done'` : sql``} WHERE id = ${s.actionId} AND tenant_id = ${s.tenantId}`);
  if (last) {
    await auditLog(s.tenantId, 'update', 'mcp_action', s.actionId, { status: 'applying' }, { status: 'done' }, s.connectionId, tx);
    await finishPendingRevoke(tx, s.tenantId, s.connectionId);
  }
}

/**
 * Records the bound step on the posting transaction `tx` (see the header).
 * A no-op without a bound step. Called from claimIdempotency and
 * recordIdempotentEntity before any of their early returns.
 */
export async function recordActionStep(tx: Tx, entity: { type: string; id: string } | null): Promise<void> {
  await applySupersede(tx);
  // U-302: a compensation or undo reversal records its progress on the same transaction.
  await recordReversalOnTx(tx);
  const s = stepCtx();
  if (!s) return;
  // Calls on one transaction can interleave (a service awaiting several writes at once): the first one
  // writes the step; the others wait for it, then add their entity id.
  // A call with no entity (an audit row, a claim) has nothing to add while the step is being written;
  // this also covers the audit rows writeStep itself writes.
  if (s.recording && !entity) return;
  if (s.recording) await s.recording.catch(() => undefined);
  if (s.recordedTx) {
    // Again on the recording transaction (or a later one of the same request): add the entity id.
    if (entity) {
      await tx.execute(sql`UPDATE mcp_action_steps
        SET entity_ids = CASE WHEN ${entity.id}::uuid = ANY(entity_ids) THEN entity_ids ELSE array_append(entity_ids, ${entity.id}::uuid) END,
          entity_type = COALESCE(entity_type, ${entity.type})
        WHERE action_id = ${s.actionId} AND step = ${s.step}`);
    }
    return;
  }
  s.recordedTx = tx;
  s.recording = writeStep(tx, s, entity);
  try {
    await s.recording;
  } catch (err) {
    delete s.recordedTx;
    throw err;
  } finally {
    delete s.recording;
  }
}

/** Forgets the step `tx` recorded after that transaction rolled back (transactionWithRetry), like releaseRolledBackClaim. */
export function releaseRolledBackStep(tx: Tx): void {
  const p = currentPrincipal();
  if (p?.step && p.step.recordedTx === tx) {
    delete p.step.recordedTx;
    delete p.step.recorded;
  }
  if (p?.supersede && p.supersede.appliedTx === tx) delete p.supersede.appliedTx;
  releaseRolledBackReversal(tx);
}

/** Marks the recording transaction committed (called by the response hook on 2xx). */
function settled(s: McpStepCtx): boolean {
  return s.recordedTx !== undefined;
}

/**
 * Response hook of a bound agent write: a 2xx whose step never reached a
 * claim (setIdem, email) is recorded now; a `ledger` step that answered 2xx
 * without recording is a route bug (diagnostic under test; recorded so the
 * action is not stuck).
 */
function watchResponse(req: Request, res: Response | undefined): void {
  if (!res || (res as Response & { mcpWatched?: boolean }).mcpWatched) return;
  (res as Response & { mcpWatched?: boolean }).mcpWatched = true;
  res.on('finish', () => {
    const s = req.mcpStep;
    if (!s || res.statusCode < 200 || res.statusCode >= 300) return;
    if (settled(s)) { s.recorded = true; return; }
    if (s.stepKind === 'ledger') {
      log.error({ component: 'mcp', event: 'step_unrecorded', route: s.template });
      if (isTest()) __mcpStepDiagnostics.unrecorded.push(s.template);
    }
    // recordedTx first: the last step's own audit row (written on this tx) re-enters recordActionStep, which must
    // see the step as being recorded here and not write it a second time.
    void db.transaction(async (tx) => {
      s.recordedTx = tx;
      await writeStep(tx, s, null);
    }).then(() => { s.recorded = true; }).catch((err: unknown) => {
      delete s.recordedTx;
      log.warn({ component: 'mcp', event: 'step_record_failed', route: s.template, error: err instanceof Error ? err.name : 'unknown' });
    });
  });
}

// ── Supersede (a person's save) ──────────────────────────────────────

/** Validates a person's X-CL-Supersedes; null without the header. */
export function supersedeOf(req: Request): SupersedeCtx | null {
  const v = single(req.headers[X_CL_SUPERSEDES] as string | string[] | undefined);
  if (v === undefined) return null;
  if (!UUID_RE.test(v)) throw AppError.badRequest('X-CL-Supersedes must be a change id', 'VALIDATION_ERROR');
  return { actionId: v, tenantId: req.tenantId, userId: req.userId };
}

async function flipSuperseded(exec: Tx, c: SupersedeCtx): Promise<boolean> {
  const r = await exec.execute<{ id: string }>(sql`UPDATE mcp_actions SET status = 'superseded', updated_at = now(),
      claimed_by = NULL, claimed_at = NULL, claim_touched_at = NULL
    WHERE id = ${c.actionId} AND tenant_id = ${c.tenantId} AND status = 'claimed' AND claimed_by = ${c.userId} RETURNING id`);
  if (r.rows.length !== 1) return false;
  await auditLog(c.tenantId, 'update', 'mcp_action', c.actionId, { status: 'claimed' }, { status: 'superseded' }, c.userId, exec);
  return true;
}

/** Flips the person's claimed row to superseded on the posting transaction; once per request. */
export async function applySupersede(tx: Tx): Promise<void> {
  const c = currentPrincipal()?.supersede;
  if (!c || c.appliedTx) return;
  // Set first: calls on one transaction can interleave (and the audit row below re-enters here).
  c.appliedTx = tx;
  let ok = false;
  try {
    ok = await flipSuperseded(tx, c);
  } finally {
    if (!ok) delete c.appliedTx;
  }
  if (!ok) throw AppError.conflict('This change is no longer open in your form. Open it again from MCP Activity.', 'MCP_SUPERSEDE_LOST');
}

/**
 * Response hook of a person's superseding save on a route that never
 * claimed (no posting transaction reached claimIdempotency): flips the row
 * after the commit, if it is still theirs.
 */
export function watchSupersede(req: Request, res: Response, c: SupersedeCtx): void {
  res.on('finish', () => {
    if (c.appliedTx || res.statusCode < 200 || res.statusCode >= 300) return;
    void db.transaction((tx) => flipSuperseded(tx, c)).catch((err: unknown) => {
      log.warn({ component: 'mcp', event: 'supersede_failed', error: err instanceof Error ? err.name : 'unknown' });
    });
    void req;
  });
}

setSupersedeWatcher((req, c) => {
  if (req.res) watchSupersede(req, req.res as Response, c);
});
