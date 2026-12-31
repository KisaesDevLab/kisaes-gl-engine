// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The AI connection Activity store (U-300, mcp-store-v1): per-company MCP
 * switches, connection state, and the proposals ("actions") an agent makes.
 *
 *   - An agent proposes; the engine picks `refused` (a switch is off, or
 *     Delete/Void while txn-reinstate-v1 is absent), `waiting` (a step class
 *     has Require review on) or `accepted`.
 *   - A signed-in person claims (opens in a form), accepts (binding to the
 *     payload SHA-256 shown) or rejects; never an agent.
 *   - The agent moves accepted -> applying (switches re-read) and reports a
 *     failure; the step ledger (mcp-step-ledger-v1) moves applying -> done.
 *   - A restore moves accepted | applying -> interrupted and makes every
 *     connection "Confirm again".
 *
 * Every transition is a compare-and-set on the row, locked FOR UPDATE, and
 * writes an audit row (entity 'mcp_action') in the same transaction. The
 * payload is engine-built text: what a person accepts is exactly what the
 * steps send. No amounts or names are logged.
 */

import crypto from 'node:crypto';
import type { Request } from 'express';
import { and, asc, eq, getTableColumns, getTableName, is, isNull, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { can, type PermissionAction, type ResourceKey } from '@kis-books/shared';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import { auditLog } from '../middleware/audit.js';
import { resolvePermissionsForRequest } from '../middleware/permission.js';
import type { AcceptCheck } from '../middleware/accept-check.js';
import { AppError } from '../utils/errors.js';
import { scanJsonKeys } from '../utils/json-dup-keys.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { mcpAgentRuleOf, mcpClassForBody, type McpActionClass, type McpStepKind } from '../desktop/route-classes.js';
import type { AuditActor } from '../desktop/workspace.js';
import { hiddenAccountIdsFor, sensitiveAccountError, transactionsTouchingHidden } from './visibility.js';

// ── Constants ────────────────────────────────────────────────────────

export const MCP_PROPOSE_MAX_BYTES = 256 * 1024;
export const MCP_MAX_WAITING_PER_CONNECTION = 200;
export const MCP_MAX_STEPS = 50;
export const MCP_PAGE_SIZE = 200;
export const MCP_CLAIM_IDLE_MINUTES = 30;
export const TXN_REINSTATE_CAPABILITY = 'txn-reinstate-v1';

export const MCP_STATUSES = [
  'refused', 'waiting', 'claimed', 'accepted', 'applying', 'done', 'failed', 'interrupted',
  'rejected', 'superseded', 'undoing', 'undone', 'undo_partial',
] as const;
export type McpStatus = typeof MCP_STATUSES[number];

/** PR-A3 (mcp-pra3-v1): the rules that make a proposal wait for a person even with Require review off. */
export const MCP_REVIEW_FORCED = ['contact_email', 'ai_created_contact'] as const;
export type McpReviewForced = typeof MCP_REVIEW_FORCED[number];

/** Activity tabs (Q-A11c). In-flight rows (accepted, applying) show with Waiting. */
export const MCP_TABS: Record<string, readonly McpStatus[]> = {
  waiting: ['waiting', 'claimed', 'accepted', 'applying'],
  attention: ['failed', 'interrupted', 'undo_partial'],
  done: ['done', 'undoing', 'undone'],
  rejected: ['rejected', 'refused', 'superseded'],
};

type WriteClass = Exclude<McpActionClass, 'read'>;
const WRITE_CLASSES: readonly WriteClass[] = ['create', 'edit', 'deleteVoid', 'sendPrint'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_RE = /^[0-9a-f]{64}$/;

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}
export const EMPTY_SHA256 = sha256Hex('');

export function reinstateAvailable(): boolean {
  return DESKTOP_CAPABILITIES.includes(TXN_REINSTATE_CAPABILITY);
}

// ── Errors ───────────────────────────────────────────────────────────

export function actionState(status: string): AppError {
  return AppError.conflict('This change is no longer in a state that allows this.', 'MCP_ACTION_STATE', { status });
}
function claimedError(claimedBy: string | null): AppError {
  return AppError.conflict('Someone has this change open in a form.', 'MCP_CLAIMED', { claimedBy });
}
function settingsChanged(details: Record<string, unknown>): AppError {
  return AppError.conflict('The AI connection settings changed since this was proposed.', 'MCP_SETTINGS_CHANGED', details);
}
function badStep(index: number, reason: string): AppError {
  return AppError.badRequest('A step of this change cannot be made by an AI connection.', 'MCP_BAD_STEP', { step: index, reason });
}

// ── Settings ─────────────────────────────────────────────────────────

export interface McpSettings {
  enabled: boolean;
  read: boolean;
  create: boolean;
  edit: boolean;
  deleteVoid: boolean;
  sendPrint: boolean;
  review: { create: boolean; edit: boolean; deleteVoid: boolean; sendPrint: boolean };
  /** bigint as text; '0' before the first change. */
  generation: string;
  deleteVoidAvailable: boolean;
}

type SettingsRow = {
  enabled: boolean; read_on: boolean; create_on: boolean; edit_on: boolean; delete_void_on: boolean; send_print_on: boolean;
  review_create: boolean; review_edit: boolean; review_delete_void: boolean; review_send_print: boolean; generation: string;
};

/** No row: MCP off; Q-328 starting values for when it is first turned on (Read on, writes off, review on). */
function settingsOf(row: SettingsRow | undefined): McpSettings {
  if (!row) {
    return {
      enabled: false, read: true, create: false, edit: false, deleteVoid: false, sendPrint: false,
      review: { create: true, edit: true, deleteVoid: true, sendPrint: true },
      generation: '0', deleteVoidAvailable: reinstateAvailable(),
    };
  }
  return {
    enabled: row.enabled, read: row.read_on, create: row.create_on, edit: row.edit_on,
    deleteVoid: row.delete_void_on, sendPrint: row.send_print_on,
    review: { create: row.review_create, edit: row.review_edit, deleteVoid: row.review_delete_void, sendPrint: row.review_send_print },
    generation: String(row.generation), deleteVoidAvailable: reinstateAvailable(),
  };
}

export async function loadSettings(exec: DbOrTx, tenantId: string, companyId: string, lock?: 'share'): Promise<McpSettings> {
  const r = await exec.execute<SettingsRow>(sql`
    SELECT enabled, read_on, create_on, edit_on, delete_void_on, send_print_on,
      review_create, review_edit, review_delete_void, review_send_print, generation::text AS generation
    FROM mcp_settings WHERE company_id = ${companyId} AND tenant_id = ${tenantId}
    ${lock === 'share' ? sql`FOR SHARE` : sql``}`);
  return settingsOf(r.rows[0]);
}

/** Whether a class may run now (MCP on and its switch on). */
export function classOn(s: McpSettings, cls: McpActionClass): boolean {
  if (!s.enabled) return false;
  if (cls === 'deleteVoid' && !s.deleteVoidAvailable) return false;
  return s[cls];
}

function reviewOn(s: McpSettings, cls: McpActionClass): boolean {
  return cls === 'read' ? false : s.review[cls];
}

/** Raises mcp_settings.generation (creating the row, MCP off, if none); returns the new value. */
export async function bumpGeneration(tx: Tx, tenantId: string, companyId: string): Promise<string> {
  const r = await tx.execute<{ generation: string }>(sql`
    INSERT INTO mcp_settings (company_id, tenant_id, generation) VALUES (${companyId}, ${tenantId}, 1)
    ON CONFLICT (company_id) DO UPDATE SET generation = mcp_settings.generation + 1, updated_at = now()
    RETURNING generation::text AS generation`);
  return r.rows[0]!.generation;
}

export interface SettingsInput {
  enabled?: boolean; read?: boolean; create?: boolean; edit?: boolean; deleteVoid?: boolean; sendPrint?: boolean;
  review?: Partial<McpSettings['review']>;
}

export async function updateSettings(tenantId: string, companyId: string, input: SettingsInput, userId: string): Promise<McpSettings> {
  return db.transaction(async (tx) => {
    const before = await loadSettings(tx, tenantId, companyId);
    const next: McpSettings = {
      ...before,
      enabled: input.enabled ?? before.enabled,
      read: input.read ?? before.read,
      create: input.create ?? before.create,
      edit: input.edit ?? before.edit,
      deleteVoid: input.deleteVoid ?? before.deleteVoid,
      sendPrint: input.sendPrint ?? before.sendPrint,
      review: { ...before.review, ...(input.review ?? {}) },
    };
    if (next.deleteVoid && !before.deleteVoid && !reinstateAvailable()) {
      throw AppError.conflict('Delete and void by an AI connection are not yet available.', 'MCP_NOT_AVAILABLE');
    }
    const r = await tx.execute<{ generation: string }>(sql`
      INSERT INTO mcp_settings (company_id, tenant_id, enabled, read_on, create_on, edit_on, delete_void_on, send_print_on,
        review_create, review_edit, review_delete_void, review_send_print, generation, updated_by, updated_at)
      VALUES (${companyId}, ${tenantId}, ${next.enabled}, ${next.read}, ${next.create}, ${next.edit}, ${next.deleteVoid}, ${next.sendPrint},
        ${next.review.create}, ${next.review.edit}, ${next.review.deleteVoid}, ${next.review.sendPrint}, 1, ${userId}, now())
      ON CONFLICT (company_id) DO UPDATE SET
        enabled = EXCLUDED.enabled, read_on = EXCLUDED.read_on, create_on = EXCLUDED.create_on, edit_on = EXCLUDED.edit_on,
        delete_void_on = EXCLUDED.delete_void_on, send_print_on = EXCLUDED.send_print_on,
        review_create = EXCLUDED.review_create, review_edit = EXCLUDED.review_edit,
        review_delete_void = EXCLUDED.review_delete_void, review_send_print = EXCLUDED.review_send_print,
        generation = mcp_settings.generation + 1, updated_by = EXCLUDED.updated_by, updated_at = now()
      RETURNING generation::text AS generation`);
    next.generation = r.rows[0]!.generation;
    const strip = ({ generation: _g, deleteVoidAvailable: _d, ...rest }: McpSettings) => rest;
    await auditLog(tenantId, 'update', 'mcp_settings', companyId, strip(before), strip(next), userId, tx);
    return next;
  });
}

// ── Connections ──────────────────────────────────────────────────────

export interface ConnectionState {
  id: string;
  companyId: string;
  needsConfirm: boolean;
  revoking: boolean;
}

export async function loadConnection(exec: DbOrTx, tenantId: string, id: string, lock?: 'update' | 'share'): Promise<ConnectionState | null> {
  const r = await exec.execute<{ id: string; company_id: string; needs_confirm: boolean; revoking_at: Date | null }>(sql`
    SELECT id, company_id, needs_confirm, revoking_at FROM mcp_connections
    WHERE id = ${id} AND tenant_id = ${tenantId}
    ${lock === 'update' ? sql`FOR UPDATE` : lock === 'share' ? sql`FOR SHARE` : sql``}`);
  const row = r.rows[0];
  return row ? { id: row.id, companyId: row.company_id, needsConfirm: row.needs_confirm, revoking: row.revoking_at !== null } : null;
}

/**
 * Turns the agent user, its access rows and keys off (the end of a revoke).
 * Called in the transaction that took its last row out of `applying`.
 */
export async function deactivateAgent(tx: Tx, agentUserId: string, revokedBy: string | null): Promise<void> {
  await tx.execute(sql`UPDATE api_keys SET is_active = false, revoked_at = now(), revoked_by = ${revokedBy}
    WHERE user_id = ${agentUserId} AND is_active = true`);
  await tx.execute(sql`UPDATE user_tenant_access SET is_active = false WHERE user_id = ${agentUserId}`);
  await tx.execute(sql`UPDATE users SET is_active = false, updated_at = now() WHERE id = ${agentUserId}`);
}

/** After a row left `applying`: finishes a pending revoke once none of the connection's rows is applying. */
export async function finishPendingRevoke(tx: Tx, tenantId: string, connectionId: string): Promise<void> {
  const conn = await loadConnection(tx, tenantId, connectionId, 'update');
  if (!conn?.revoking) return;
  const r = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM mcp_actions
    WHERE connection_id = ${connectionId} AND tenant_id = ${tenantId} AND status = 'applying'`);
  if ((r.rows[0]?.n ?? 0) > 0) return;
  await deactivateAgent(tx, connectionId, null);
  await auditLog(tenantId, 'update', 'mcp_connection', connectionId, { isActive: true }, { isActive: false, action: 'revoke_finished' }, undefined, tx);
}

/**
 * Revoke (plan: waiting | claimed | accepted | interrupted -> rejected;
 * `applying` finishes or compensates, then the key deactivates). Returns the
 * number of rows still applying; 0 means the key is off now.
 */
export async function revokeConnectionActions(tx: Tx, tenantId: string, connectionId: string, actor: AuditActor): Promise<number> {
  const { userId, ...by } = actor;
  const rows = await tx.execute<{ id: string; status: string; steps: StoredStep[]; next_step: number }>(sql`
    SELECT id, status, steps, next_step FROM mcp_actions WHERE connection_id = ${connectionId} AND tenant_id = ${tenantId}
      AND status IN ('waiting', 'claimed', 'accepted', 'interrupted', 'applying') FOR UPDATE`);
  let applying = 0;
  for (const row of rows.rows) {
    if (row.status === 'applying') { applying++; continue; }
    if (await hasCommittedSteps(tx, row)) {
      // Part of it is in the books: Needs attention (a person can undo it), never Rejected.
      await failPartlyDone(tx, tenantId, row, userId, 'connection_removed', 'The AI connection was removed after part of this change was done.', by);
      continue;
    }
    await transition(tx, tenantId, row.id, row.status, 'rejected', userId, { reason: 'connection_removed', ...by },
      sql`, reason = 'The AI connection was removed.', claimed_by = NULL, claimed_at = NULL, claim_touched_at = NULL`);
  }
  if (applying > 0) {
    await tx.execute(sql`UPDATE mcp_connections SET revoking_at = now() WHERE id = ${connectionId} AND tenant_id = ${tenantId}`);
  }
  return applying;
}

/** Whether any step of the row is committed (recorded in mcp_action_steps or counted by next_step). */
export async function hasCommittedSteps(exec: DbOrTx, row: { id: string; next_step: number }): Promise<boolean> {
  if (row.next_step > 0) return true;
  const r = await exec.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM mcp_action_steps WHERE action_id = ${row.id}`);
  return (r.rows[0]?.n ?? 0) > 0;
}

/**
 * A row with committed steps that is being rejected, removed with its
 * connection, or failed by a person: `failed` (Needs attention) with the
 * compensation report, so the committed steps stay undoable (undo/start
 * accepts failed rows). A row with committed steps never reaches `rejected`.
 */
async function failPartlyDone(
  tx: Tx, tenantId: string, row: { id: string; status: string; steps: StoredStep[]; next_step: number },
  userId: string | undefined, why: string, reason: string, by: Omit<AuditActor, 'userId'> = {},
): Promise<{ compensated: number[]; notReversed: number[] }> {
  const { compensationOf } = await import('./mcp-undo.js');
  const comp = await compensationOf(tx, row);
  await transition(tx, tenantId, row.id, row.status, 'failed', userId, { reason: why, ...comp, ...by },
    sql`, reason = ${reason}, claimed_by = NULL, claimed_at = NULL, claim_touched_at = NULL`);
  return comp;
}

// ── Action rows ──────────────────────────────────────────────────────

export interface StoredStep {
  method: string;
  path: string;
  template: string;
  cls: McpActionClass;
  stepKind: McpStepKind;
  contentType: 'json' | 'multipart' | 'none';
  bodySha256: string;
  body: string | null;
  fileName: string | null;
  /** Upload steps (E2/S2): the file bytes' SHA-256 and the non-file form fields; bodySha256 = multipartSha(fileFields, fileSha256). */
  fileSha256?: string | null;
  fileFields?: Record<string, string> | null;
  /** Security review 2 (M8): an edit / Delete-Void step of an existing record whose old values are not in `before`. */
  beforeUnavailable?: true;
}

type ActionRow = {
  id: string; tenant_id: string; company_id: string; connection_id: string; status: McpStatus; classes: string[];
  summary: string; steps: StoredStep[]; payload: string; payload_sha256: string; before_text: string | null;
  account_ids: string[]; ref_ids: string[]; reason: string | null; refused_reason: string | null; review_forced: string | null; next_step: number;
  claimed_by: string | null; claimed_at: Date | null; claim_touched_at: Date | null; accepted_by: string | null; accepted_at: Date | null;
  created_at: Date; updated_at: Date;
};

const iso = (d: Date | string | null): string | null => (d ? new Date(d).toISOString() : null);

export interface ActionView {
  id: string;
  connectionId: string;
  status: McpStatus;
  classes: string[];
  summary: string | null;
  steps: Array<Omit<StoredStep, 'body'> & { body?: string | null }> | null;
  payload?: string | null;
  payloadSha256: string;
  before?: string | null;
  reason: string | null;
  refusedReason: string | null;
  /** PR-A3 (mcp-pra3-v1): why it waits for a person whatever the review switches say; null when no such rule applies. */
  reviewForced: McpReviewForced | null;
  nextStep: number;
  stepsDone: Array<{ step: number; entityType: string | null; entityIds: string[] }>;
  claimedBy: string | null;
  claimedAt: string | null;
  acceptedBy: string | null;
  acceptedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  hidden: boolean;
  /** U-302 (mcp-undo-v1): per-entity reversal state; null outside done / failed / undo states. */
  undo?: import('./mcp-undo.js').UndoView | null;
}

async function stepsDoneOf(exec: DbOrTx, ids: string[]): Promise<Map<string, ActionView['stepsDone']>> {
  const out = new Map<string, ActionView['stepsDone']>();
  if (ids.length === 0) return out;
  const r = await exec.execute<{ action_id: string; step: number; entity_type: string | null; entity_ids: string[] }>(sql`
    SELECT action_id, step, entity_type, entity_ids::text[] AS entity_ids FROM mcp_action_steps
    WHERE action_id = ANY(${sql`ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::uuid[]`}) ORDER BY action_id, step`);
  for (const row of r.rows) {
    const list = out.get(row.action_id) ?? [];
    list.push({ step: row.step, entityType: row.entity_type, entityIds: row.entity_ids ?? [] });
    out.set(row.action_id, list);
  }
  return out;
}

function viewOf(row: ActionRow, done: ActionView['stepsDone'], opts: { full: boolean; hidden: boolean }): ActionView {
  const steps = opts.hidden ? null : row.steps.map((s) => {
    const { body, ...rest } = s;
    return opts.full ? { ...rest, body } : rest;
  });
  return {
    id: row.id,
    connectionId: row.connection_id,
    status: row.status,
    classes: row.classes,
    summary: opts.hidden ? null : row.summary,
    steps,
    ...(opts.full ? { payload: opts.hidden ? null : row.payload, before: opts.hidden ? null : row.before_text } : {}),
    payloadSha256: row.payload_sha256,
    reason: row.reason,
    refusedReason: row.refused_reason,
    reviewForced: (row.review_forced as McpReviewForced | null) ?? null,
    nextStep: row.next_step,
    stepsDone: done,
    claimedBy: row.claimed_by,
    claimedAt: iso(row.claimed_at),
    acceptedBy: row.accepted_by,
    acceptedAt: iso(row.accepted_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    hidden: opts.hidden,
  };
}

const ACTION_COLUMNS = sql.raw(`id, tenant_id, company_id, connection_id, status, classes, summary, steps, payload, payload_sha256,
  before_text, account_ids::text[] AS account_ids, ref_ids::text[] AS ref_ids, reason, refused_reason, review_forced, next_step,
  claimed_by, claimed_at, claim_touched_at, accepted_by, accepted_at, created_at, updated_at`);

export async function lockAction(tx: Tx, tenantId: string, companyId: string, id: string): Promise<ActionRow> {
  if (!UUID_RE.test(id)) throw AppError.notFound('Change not found');
  const r = await tx.execute<ActionRow>(sql`SELECT ${ACTION_COLUMNS} FROM mcp_actions
    WHERE id = ${id} AND tenant_id = ${tenantId} AND company_id = ${companyId} FOR UPDATE`);
  const row = r.rows[0];
  if (!row) throw AppError.notFound('Change not found');
  return row;
}

/**
 * One state change: a CAS on (id, from) plus its audit row, in `tx`. `set`
 * adds columns (a leading comma). Throws MCP_ACTION_STATE if the row moved.
 */
export async function transition(
  tx: Tx, tenantId: string, id: string, from: string, to: McpStatus, userId: string | undefined,
  detail: Record<string, unknown> = {}, set = sql``,
): Promise<void> {
  const r = await tx.execute(sql`UPDATE mcp_actions SET status = ${to}, updated_at = now() ${set}
    WHERE id = ${id} AND tenant_id = ${tenantId} AND status = ${from}`);
  if ((r.rowCount ?? 0) !== 1) throw actionState(from);
  await auditLog(tenantId, 'update', 'mcp_action', id, { status: from }, { status: to, ...detail }, userId, tx);
}

/** Claims idle for 30 minutes go back to Waiting (each with its audit row). */
export async function releaseIdleClaims(tx: Tx, tenantId: string, companyId: string): Promise<void> {
  const r = await tx.execute<{ id: string }>(sql`SELECT id FROM mcp_actions
    WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND status = 'claimed'
      AND claim_touched_at < now() - make_interval(mins => ${MCP_CLAIM_IDLE_MINUTES})
    FOR UPDATE SKIP LOCKED`);
  for (const row of r.rows) {
    await transition(tx, tenantId, row.id, 'claimed', 'waiting', undefined, { reason: 'claim_idle' },
      sql`, claimed_by = NULL, claimed_at = NULL, claim_touched_at = NULL`);
  }
}

// ── Viewer checks (S7, Q-A11d) ──────────────────────────────────────

/** Ids in `ids` hidden from the viewer: hidden accounts, or transactions touching one. */
async function hiddenRefs(req: Request, tenantId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const hidden = await hiddenAccountIdsFor(req);
  if (hidden.length === 0) return new Set();
  const set = new Set(hidden);
  const out = new Set(ids.filter((id) => set.has(id)));
  for (const t of await transactionsTouchingHidden(tenantId, ids)) out.add(t);
  return out;
}

export async function assertViewerSeesAll(req: Request, row: Pick<ActionRow, 'tenant_id' | 'ref_ids'>): Promise<void> {
  if ((await hiddenRefs(req, row.tenant_id, row.ref_ids)).size > 0) throw sensitiveAccountError();
}

/**
 * A permission guard found on a route's middleware chain: a resource right
 * (middleware/permission.ts metadata), or a rule that reads the step
 * (mcp-accept-guard-v2, middleware/accept-check.ts) with the route's path
 * params.
 */
export type RouteGuard =
  | { resource: ResourceKey; action: PermissionAction | 'byMethod' }
  | { check: AcceptCheck; params: Record<string, string> };

interface LayerLike {
  match(path: string): boolean;
  path?: string;
  params?: Record<string, string>;
  route?: { stack: Array<{ method?: string; handle: unknown }>; _handles_method(method: string): boolean };
  handle?: unknown;
}

function guardsOf(handle: unknown, params: Record<string, string>): RouteGuard[] {
  const h = handle as { permission?: { resource: ResourceKey; action: PermissionAction }; resourceGuard?: ResourceKey; acceptCheck?: AcceptCheck } | null;
  const out: RouteGuard[] = [];
  if (h?.permission) out.push({ resource: h.permission.resource, action: h.permission.action });
  if (h?.resourceGuard) out.push({ resource: h.resourceGuard, action: 'byMethod' });
  if (typeof h?.acceptCheck === 'function') out.push({ check: h.acceptCheck, params });
  return out;
}

function walkGuards(stack: LayerLike[], method: string, path: string, out: RouteGuard[], params: Record<string, string> = {}): boolean {
  for (const layer of stack) {
    if (!layer.match(path)) continue;
    // Express sets the matched layer's params in match(); a mounted router's are carried down.
    const here = { ...params, ...(layer.params ?? {}) };
    if (layer.route) {
      if (!layer.route._handles_method(method)) continue;
      for (const l of layer.route.stack) {
        if (l.method && l.method !== method.toLowerCase()) continue;
        out.push(...guardsOf(l.handle, here));
      }
      return true;
    }
    out.push(...guardsOf(layer.handle, here));
    const inner = (layer.handle as { stack?: LayerLike[] } | undefined)?.stack;
    if (Array.isArray(inner)) {
      const rest = path.slice((layer.path ?? '').length) || '/';
      if (walkGuards(inner, method, rest.startsWith('/') ? rest : `/${rest}`, out, here)) return true;
    }
  }
  return false;
}

/**
 * The permission guards a request of `method path` passes through in the
 * mounted app (router-level requireResource and route-level
 * requirePermission). null when no route answers it.
 */
export async function routeGuards(method: string, path: string): Promise<RouteGuard[] | null> {
  const { app } = await import('../app.js');
  const stack = (app as unknown as { _router?: { stack: LayerLike[] } })._router?.stack ?? [];
  const out: RouteGuard[] = [];
  const found = walkGuards(stack, method.toUpperCase(), path.split('?')[0]!, out);
  return found ? out : null;
}

/** The person passes every target route's permission guards (Q-A11d); 403 MCP_ACCEPT_PERMISSION otherwise. */
export async function assertTargetPermissions(req: Request, steps: readonly StoredStep[]): Promise<void> {
  const perms = await resolvePermissionsForRequest(req);
  for (const s of steps) {
    const guards = await routeGuards(s.method, s.path.replace(/\{step:\d+\}/g, '00000000-0000-4000-8000-000000000000'));
    // Fail closed: a step whose route can't be found, or that no permission guards, is not accepted.
    let ok = guards !== null && guards.length > 0;
    for (const g of guards ?? []) {
      if (!ok) break;
      if ('check' in g) {
        // mcp-accept-guard-v2: the route's own rule, against the stored (hash-checked) body.
        let body: unknown;
        let bodyOk = true;
        if (s.body !== null) {
          try { body = s.contentType === 'json' ? JSON.parse(s.body) : undefined; bodyOk = s.contentType === 'json'; } catch { bodyOk = false; }
        }
        ok = await g.check(req, { method: s.method.toUpperCase(), path: s.path, params: g.params, body, bodyOk, steps });
      } else {
        ok = can(perms, g.resource, g.action === 'byMethod' ? (s.method === 'GET' ? 'read' : 'update') : g.action);
      }
    }
    if (!ok) {
      throw AppError.forbidden('You do not have permission to make this change.', 'MCP_ACCEPT_PERMISSION');
    }
  }
}

// ── Propose ──────────────────────────────────────────────────────────

export interface ProposeStepInput {
  method: string;
  path: string;
  body?: string | null;
  file?: { sha256: string; name?: string | null; fields?: Record<string, string> | null } | null;
}

/**
 * A11 review E2 / security S2: what an upload step binds. The SHA-256 of the
 * canonical text `{"v":1,"fields":[[name,value],...] (sorted by name),"file":"<file sha256>"}`
 * (JSON.stringify, UTF-8): every non-file form field (attachableType,
 * attachableId, ...) together with the file bytes' hash. A step stored before
 * this (no fileSha256) can never match, so it is refused rather than applied
 * to a record chosen at apply time.
 *
 * Security review 2 (M5), version 2: the file name is bound too
 * (`{"v":2,"fields":[...],"file":"<sha>","name":"<file name>"}`); the upload
 * must carry exactly the proposed name. A step stored with version 1 no
 * longer matches (409 MCP_ACTION_MISMATCH body; propose it again).
 */
export function multipartSha(fields: Readonly<Record<string, string>>, fileSha256: string, fileName: string): string {
  const sorted = Object.keys(fields).sort().map((k) => [k, fields[k]]);
  return sha256Hex(Buffer.from(JSON.stringify({ v: 2, fields: sorted, file: fileSha256, name: fileName }), 'utf8'));
}

export interface ProposeInput {
  summary: string;
  steps: ProposeStepInput[];
  before?: string | null;
}

const ACCOUNT_KEY_RE = /accountid$|account_id$/i;

function collectIds(value: unknown, all: Set<string>, accounts: Set<string>, key = ''): void {
  if (all.size > 5000) throw AppError.badRequest('This change names too many records.', 'MCP_BAD_STEP', { reason: 'too_many_ids' });
  if (typeof value === 'string') {
    if (UUID_RE.test(value)) {
      const v = value.toLowerCase();
      all.add(v);
      if (ACCOUNT_KEY_RE.test(key) || /accountids$/i.test(key)) accounts.add(v);
    }
    return;
  }
  if (Array.isArray(value)) { for (const v of value) collectIds(v, all, accounts, key); return; }
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) collectIds(v, all, accounts, k);
}

const PATH_RE = /^\/api\/v1\/[A-Za-z0-9._~\-/{}:%]*(\?[A-Za-z0-9._~\-=&%,:]*)?$/;
const STEP_REF_RE = /^\{step:(\d+)\}$/;
const DUMMY_ID = '00000000-0000-4000-8000-000000000000';

/** Validates the steps and builds what is stored; no database access. */
export function buildSteps(input: ProposeInput): { steps: StoredStep[]; classes: McpActionClass[]; refIds: string[]; accountIds: string[] } {
  if (input.steps.length < 1 || input.steps.length > MCP_MAX_STEPS) throw badStep(0, 'step_count');
  const all = new Set<string>();
  const accounts = new Set<string>();
  const steps = input.steps.map((s, i): StoredStep => {
    const method = s.method.toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw badStep(i, 'method');
    if (s.path.length > 2000 || !PATH_RE.test(s.path) || s.path.includes('..') || s.path.includes('//')) throw badStep(i, 'path');
    const [rawPath, query] = s.path.split('?', 2) as [string, string | undefined];
    const segs = rawPath.split('/').filter((x) => x.length > 0);
    const concrete = segs.map((seg) => {
      const m = STEP_REF_RE.exec(seg);
      if (m) {
        if (Number(m[1]) >= i) throw badStep(i, 'step_ref');
        return DUMMY_ID;
      }
      if (seg.includes('{') || seg.includes('}')) throw badStep(i, 'path');
      if (UUID_RE.test(seg)) all.add(seg.toLowerCase());
      return seg;
    });
    if (query) for (const v of new URLSearchParams(query).values()) for (const p of v.split(',')) if (UUID_RE.test(p)) all.add(p.toLowerCase());
    const rule = mcpAgentRuleOf(method, `/${concrete.join('/')}${query ? `?${query}` : ''}`);
    if (!rule) throw badStep(i, 'route');
    if (rule.cls === 'read') throw badStep(i, 'read');
    if (rule.pattern.includes('/mcp-actions')) throw badStep(i, 'route');
    let contentType: StoredStep['contentType'] = 'none';
    let bodySha256 = EMPTY_SHA256;
    let body: string | null = null;
    let fileName: string | null = null;
    let fileSha256: string | null = null;
    let fileFields: Record<string, string> | null = null;
    let parsedBody: unknown = null;
    if (s.file) {
      if (s.body != null) throw badStep(i, 'body_and_file');
      if (!SHA_RE.test(s.file.sha256)) throw badStep(i, 'file_sha');
      // M5: the file name is bound with the bytes and the fields.
      if (typeof s.file.name !== 'string' || s.file.name.length === 0) throw badStep(i, 'file_name');
      contentType = 'multipart';
      fileSha256 = s.file.sha256.toLowerCase();
      fileFields = { ...(s.file.fields ?? {}) };
      // The record the file lands on is part of what is accepted (and of the visibility check).
      collectIds(fileFields, all, accounts);
      fileName = s.file.name;
      bodySha256 = multipartSha(fileFields, fileSha256, fileName);
    } else if (s.body != null && s.body.length > 0) {
      // Security review 2 SF2: one value per key at every level (JSON.parse keeps the last; a review may show the first).
      const scan = scanJsonKeys(s.body);
      if (scan === 'invalid') throw badStep(i, 'body_not_json');
      if (scan === 'not_object') throw badStep(i, 'body_not_object');
      if (scan === 'dup_key') throw badStep(i, 'body_dup_key');
      let parsed: unknown;
      try { parsed = JSON.parse(s.body); } catch { throw badStep(i, 'body_not_json'); }
      collectIds(parsed, all, accounts);
      parsedBody = parsed;
      contentType = 'json';
      body = s.body;
      bodySha256 = sha256Hex(Buffer.from(s.body, 'utf8'));
    }
    return {
      // mcp-classes-v2: the class the gate will see for this body (a reconciliation start with charges is Create).
      method, path: s.path, template: rule.pattern, cls: mcpClassForBody(rule, parsedBody), stepKind: rule.stepKind, contentType, bodySha256, body, fileName,
      ...(contentType === 'multipart' ? { fileSha256, fileFields } : {}),
    };
  });
  const classes = [...new Set(steps.map((s) => s.cls))];
  return { steps, classes, refIds: [...all], accountIds: [...accounts] };
}

/** The engine-built payload text and its SHA-256: exactly what Accept binds to. */
export function payloadOf(summary: string, steps: readonly StoredStep[], before: string | null): { text: string; sha: string } {
  const text = JSON.stringify({
    summary,
    steps: steps.map((s) => ({
      method: s.method, path: s.path, body: s.body,
      file: s.contentType !== 'multipart' ? null
        : s.fileSha256 ? { sha256: s.fileSha256, name: s.fileName, fields: s.fileFields ?? {} } : { sha256: s.bodySha256, name: s.fileName },
    })),
    before,
  });
  return { text, sha: sha256Hex(Buffer.from(text, 'utf8')) };
}

function uuidArraySql(ids: readonly string[]) {
  return ids.length === 0 ? sql`'{}'::uuid[]` : sql`ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::uuid[]`;
}

/** Delete/Void templates whose whole family is one transaction type (their path id is not a transactions row). */
const DELETE_VOID_FAMILY_TYPES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\/inventory\/adjustments\//, 'inventory_adjustment'],
  [/\/daily-sales\/entries\//, 'daily_sales'],
];

/**
 * U-302: a Delete/Void step (a `ledger` deleteVoid rule; list inactivations
 * are set-semantics and stay allowed) whose target transaction is of a type
 * reinstate does not support (GET /transactions/reinstate-support). A target
 * made earlier in the same change ({step:N}) has no type yet and is allowed.
 */
async function hasNotReversibleStep(tx: Tx, tenantId: string, steps: readonly StoredStep[]): Promise<boolean> {
  const dv = steps.filter((s) => s.cls === 'deleteVoid' && s.stepKind === 'ledger');
  if (dv.length === 0) return false;
  const { REINSTATE_SUPPORT } = await import('./txn-reinstate.service.js');
  const unsupported = (t: string | undefined) => {
    const e = t ? (REINSTATE_SUPPORT as Record<string, { supported: boolean }>)[t] : undefined;
    return e !== undefined && !e.supported;
  };
  const ids: string[] = [];
  for (const s of dv) {
    const fam = DELETE_VOID_FAMILY_TYPES.find(([re]) => re.test(s.template));
    if (fam) { if (unsupported(fam[1])) return true; continue; }
    const id = s.path.split('?')[0]!.split('/').find((seg) => UUID_RE.test(seg));
    if (id) ids.push(id.toLowerCase());
  }
  if (ids.length === 0) return false;
  const r = await tx.execute<{ txn_type: string }>(sql`SELECT txn_type FROM transactions
    WHERE tenant_id = ${tenantId} AND id = ANY(${uuidArraySql(ids)})`);
  return r.rows.some((x) => unsupported(x.txn_type));
}

/** Fields shown as `before` of a step with no JSON body (a void, an inactivate). */
const HEADER_FIELDS = ['txnType', 'txnNumber', 'txnDate', 'status', 'total', 'contactId', 'memo', 'name', 'displayName', 'accountNumber', 'isActive'];
const NEVER_BEFORE = new Set(['id', 'tenantId', 'companyId', 'updatedAt', 'createdAt', 'expectedUpdatedAt']);

/** The Drizzle table whose SQL name is `name` (null when the schema has none). */
async function tableNamed(name: string): Promise<PgTable | null> {
  const schema = await import('../db/schema/index.js');
  for (const t of Object.values(schema)) if (is(t, PgTable) && getTableName(t) === name) return t;
  return null;
}

/**
 * Security review 2 (M8): how the engine reads the old values of a record an
 * agent edits or voids. `table` holds the record (its `id` is the path id);
 * `lines` its child rows, which fill the edit body's array `keys` (the first
 * one the body uses), one object per row in line order, restricted to the
 * keys the body's own line objects use (all columns when none match);
 * `pluck` turns each row into one column's value (a list of ids).
 */
export interface BeforeReader {
  table: string;
  lines?: { table: string; fk: string; keys: readonly string[]; order?: string; pluck?: string; skipIf?: string; documentLines?: boolean };
}

const TXN_READER: BeforeReader = {
  table: 'transactions',
  lines: { table: 'journal_lines', fk: 'transactionId', keys: ['lines'], order: 'lineOrder', skipIf: 'isVoidReversal' },
};

/**
 * A11 last gaps: a bill, vendor credit, invoice or credit memo is edited by
 * its form lines, not its ledger lines. Its `before` lines leave out the
 * engine's own A/P, A/R and sales tax lines (account systemTag, as
 * GET /invoices/{id} tells them apart) and derived costing lines, and give
 * each line an `amount` (the line's debit or credit), with money as decimal
 * strings of at least 2 places and quantities without trailing zeros, so the
 * review diff lines up with the edit body field by field.
 */
const DOC_READER: BeforeReader = {
  table: 'transactions',
  lines: { ...TXN_READER.lines!, documentLines: true },
};

const CONTROL_TAGS: ReadonlySet<string> = new Set(['accounts_payable', 'accounts_receivable', 'sales_tax_payable']);
const LINE_MONEY = new Set(['amount', 'debit', 'credit', 'unitPrice', 'taxAmount']);
const LINE_QUANTITY = new Set(['quantity', 'baseQuantity']);

function decimalText(v: unknown, money: boolean): unknown {
  if (typeof v !== 'string' || !/^-?\d+(\.\d+)?$/.test(v)) return v;
  const [whole, frac = ''] = v.split('.') as [string, string?];
  const trimmed = frac.replace(/0+$/, '');
  if (money) return `${whole}.${trimmed.padEnd(2, '0')}`;
  return trimmed ? `${whole}.${trimmed}` : whole;
}

/** The form lines of a document's journal lines (DOC_READER). */
async function documentLinesOf(tx: Tx, tenantId: string, rows: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const ids = [...new Set(rows.map((r) => r['accountId']).filter((x): x is string => typeof x === 'string'))];
  const tags = ids.length === 0 ? [] : (await tx.execute<{ id: string; system_tag: string | null }>(sql`SELECT id, system_tag FROM accounts
    WHERE tenant_id = ${tenantId} AND id IN (${sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `)})`)).rows;
  const tagOf = new Map(tags.map((t) => [t.id, t.system_tag]));
  const { isDerivedRole } = await import('./inventory-costing.service.js');
  return rows
    .filter((r) => !CONTROL_TAGS.has(String(tagOf.get(String(r['accountId'])) ?? '')) && !isDerivedRole(r['lineRole'] as string | null))
    .map((r) => {
      const debit = String(r['debit'] ?? '0');
      const out: Record<string, unknown> = { ...r, amount: /^0*(\.0*)?$/.test(debit) ? r['credit'] : r['debit'] };
      for (const k of Object.keys(out)) {
        if (LINE_MONEY.has(k)) out[k] = decimalText(out[k], true);
        else if (LINE_QUANTITY.has(k)) out[k] = decimalText(out[k], false);
      }
      return out;
    });
}

/** Path prefix (after /api/v1/) -> reader; the longest prefix wins. Every edit / Delete-Void agent rule must match one (guard test). */
const BEFORE_READERS: ReadonlyArray<readonly [string, BeforeReader]> = [
  ['accounts/', { table: 'accounts' }],
  ['contacts/', { table: 'contacts' }],
  // A group item's members (item-groups-v1, U-339) when the edit sends members.
  ['items/', { table: 'items', lines: { table: 'item_group_members', fk: 'groupItemId', keys: ['members'], order: 'position' } }],
  ['price-levels/', { table: 'price_levels', lines: { table: 'price_level_items', fk: 'priceLevelId', keys: ['items', 'prices', 'lines'] } }],
  ['unit-sets/', { table: 'unit_sets', lines: { table: 'unit_set_units', fk: 'unitSetId', keys: ['units', 'lines'] } }],
  ['tags/transactions/', { table: 'transactions', lines: { table: 'transaction_tags', fk: 'transactionId', keys: ['tagIds'], pluck: 'tagId' } }],
  ['tags/', { table: 'tags' }],
  ...['transactions/', 'checks/', 'bill-payments/', 'payments/',
    'sales-receipts/', 'inventory/adjustments/'].map((p) => [p, TXN_READER] as const),
  ...['bills/', 'vendor-credits/', 'invoices/', 'credit-memos/'].map((p) => [p, DOC_READER] as const),
  ['sales-tax/agencies/', { table: 'sales_tax_agencies' }],
  ['sales-tax/codes/', { table: 'sales_tax_codes' }],
  ['sales-tax/items/', { table: 'sales_tax_items' }],
  ['sales-tax/exemptions/', { table: 'contact_tax_exemptions' }],
  ['daily-sales/entries/', { table: 'daily_sales_entries', lines: { table: 'daily_sales_entry_values', fk: 'entryId', keys: ['values', 'lines'] } }],
  ['practice/conditional-rules/', { table: 'conditional_rules' }],
  ['banking/reconciliations/', { table: 'reconciliations', lines: { table: 'reconciliation_lines', fk: 'reconciliationId', keys: ['lines'] } }],
  ['banking/statement-lines/', { table: 'bank_statement_lines' }],
  ['document-drafts/', { table: 'document_drafts' }],
  ['attachments/', { table: 'attachments' }],
];

/** The reader of an agent rule template (`PUT /api/v1/bills/{id}`); null when none is listed. */
export function beforeReaderOf(template: string): BeforeReader | null {
  const path = template.slice(template.indexOf(' ') + 1).replace(/^\/api\/v1\//, '');
  let best: readonly [string, BeforeReader] | null = null;
  for (const r of BEFORE_READERS) if (path.startsWith(r[0]) && (!best || r[0].length > best[0].length)) best = r;
  return best ? best[1] : null;
}

const LINE_NEVER = new Set([...NEVER_BEFORE, 'transactionId', 'priceLevelId', 'unitSetId', 'entryId', 'reconciliationId']);

/** mcp-classes-v2: an Edit step that changes no field of a record (no `before`, no `beforeUnavailable`). */
const ATTACH_LINK = 'POST /api/v1/attachments/{id}/link';

/**
 * A11 security review S3: `before` is built by the engine, never taken from
 * the agent. For the change's first edit or Delete/Void step that names an
 * existing record, the record is read now (in `tx`) with its template's
 * reader (BEFORE_READERS, M8): a flat JSON object in the edit body's own
 * shape, the fields the step's body sets (as stored, camelCase) plus, for a
 * body with lines, the old lines; for a Delete/Void step (void, inactivate)
 * a few header fields. Null when no step names an existing record. Every
 * other edit / Delete-Void step naming an existing record (no reader, record
 * not found, or not the first) is marked `beforeUnavailable: true` so the
 * review can say its old values are not shown. A person's undo of an edit
 * PUTs these fields back (plus expectedUpdatedAt).
 */
export async function engineBefore(tx: Tx, tenantId: string, companyId: string, steps: StoredStep[]): Promise<string | null> {
  let before: string | null = null;
  for (const s of steps) {
    if (s.cls !== 'edit' && s.cls !== 'deleteVoid') continue;
    // mcp-classes-v2 (Q-333): linking a document changes no field of a record; it has no old values to show.
    if (s.template === ATTACH_LINK) continue;
    const segs = s.path.split('?')[0]!.split('/').filter(Boolean);
    const at = segs.findIndex((seg) => UUID_RE.test(seg));
    if (at < 0 || segs.slice(0, at).some((seg) => seg.includes('{'))) continue;
    const reader: BeforeReader | null = before === null ? beforeReaderOf(s.template) : null;
    const built: string | null = reader ? await readBefore(tx, tenantId, companyId, reader, segs[at]!.toLowerCase(), s) : null;
    if (built === null) { s.beforeUnavailable = true; continue; }
    before = built;
  }
  return before;
}

async function scopedRows(tx: Tx, tableName: string, where: (cols: Record<string, AnyColumn>) => SQL | undefined, tenantId: string,
  companyId: string, order?: string): Promise<Array<Record<string, unknown>> | null> {
  const t = await tableNamed(tableName);
  const cols = t ? getTableColumns(t) as Record<string, AnyColumn> : null;
  if (!t || !cols || !('tenantId' in cols)) return null;
  // The action's company only (a table with company_id); tenant-wide rows (null company) stay readable.
  const companyCol = cols['companyId'];
  const q = tx.select().from(t).where(and(where(cols), eq(cols['tenantId']!, tenantId),
    companyCol ? or(eq(companyCol, companyId), isNull(companyCol)) : undefined));
  const rows = order && cols[order] ? await q.orderBy(asc(cols[order]!)).limit(500) : await q.limit(500);
  return rows as Array<Record<string, unknown>>;
}

async function readBefore(tx: Tx, tenantId: string, companyId: string, reader: BeforeReader, id: string, s: StoredStep): Promise<string | null> {
  const head = await scopedRows(tx, reader.table, (c) => (c['id'] ? eq(c['id'], id) : undefined), tenantId, companyId);
  const row = head?.[0];
  if (!row) return null;
  let edited: unknown = null;
  try { edited = s.cls === 'edit' && s.body ? JSON.parse(s.body) : null; } catch { edited = null; }
  const body = edited && typeof edited === 'object' && !Array.isArray(edited) ? edited as Record<string, unknown> : null;
  const out: Record<string, unknown> = {};
  for (const k of body ? Object.keys(body) : HEADER_FIELDS) if (!NEVER_BEFORE.has(k) && k in row) out[k] = row[k] ?? null;
  const l = reader.lines;
  const key = l && body ? l.keys.find((k) => Array.isArray(body[k])) : undefined;
  if (l && key) {
    const rows = await scopedRows(tx, l.table, (c) => (c[l.fk] ? eq(c[l.fk]!, id) : undefined), tenantId, companyId, l.order);
    if (rows) {
      const kept = l.skipIf ? rows.filter((r) => r[l.skipIf!] !== true) : rows;
      const live = l.documentLines ? await documentLinesOf(tx, tenantId, kept) : kept;
      if (l.pluck) out[key] = live.map((r) => r[l.pluck!] ?? null);
      else {
        const used = new Set<string>();
        for (const x of body![key] as unknown[]) if (x && typeof x === 'object') for (const k of Object.keys(x)) used.add(k);
        const pick = (r: Record<string, unknown>) => {
          const keys = [...used].filter((k) => k in r && !LINE_NEVER.has(k));
          const o: Record<string, unknown> = {};
          for (const k of keys.length > 0 ? keys : Object.keys(r).filter((k) => !LINE_NEVER.has(k))) o[k] = r[k] ?? null;
          return o;
        };
        out[key] = live.map(pick);
      }
    }
  }
  return JSON.stringify(out);
}

/**
 * Contact routes an agent may write and the email address fields their body
 * can carry (shared createContactSchema / updateContactSchema: `email` only;
 * contacts have no billing or secondary address field, and no agent-reachable
 * document route sets a per-document recipient).
 */
export const CONTACT_EMAIL_ROUTES: Readonly<Record<string, readonly string[]>> = {
  'POST /api/v1/contacts': ['email'],
  'PUT /api/v1/contacts/{id}': ['email'],
};

/** True when a step creates a contact with an email address or changes a contact's address. */
export async function setsContactEmail(tx: Tx, tenantId: string, steps: readonly StoredStep[]): Promise<boolean> {
  for (const s of steps) {
    // The template is the agent rule's pattern, method included.
    const fields = CONTACT_EMAIL_ROUTES[s.template];
    if (!fields || !s.body) continue;
    let body: Record<string, unknown>;
    try { body = JSON.parse(s.body) as Record<string, unknown>; } catch { continue; }
    const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : v == null ? '' : String(v));
    for (const f of fields) {
      if (!Object.prototype.hasOwnProperty.call(body, f)) continue;
      const next = norm(body[f]);
      if (s.method === 'POST') { if (next !== '') return true; continue; }
      const id = s.path.split('?')[0]!.split('/').filter((x) => x.length > 0).pop() ?? '';
      // A step-ref id ({stepN}) names a contact made earlier in this change.
      if (!UUID_RE.test(id)) return true;
      const r = await tx.execute<{ email: string | null }>(sql`SELECT email FROM contacts WHERE tenant_id = ${tenantId} AND id = ${id}`);
      if (norm(r.rows[0]?.email ?? null) !== next) return true;
    }
  }
  return false;
}

/**
 * PR-A3 (owner 2026-11-30): writes that pay a contact or record a payable or
 * refund to one (bills, bill payments, checks, expenses and card charges via
 * /transactions, vendor credits, customer refunds, bank feed accepts, bill
 * capture and document conversion, sales tax payments). Unsure cases are in:
 * waiting is the safe side.
 */
export const PAYS_CONTACT_TEMPLATES: ReadonlySet<string> = new Set([
  'POST /api/v1/checks', 'PUT /api/v1/checks/{id}',
  'POST /api/v1/bills', 'PUT /api/v1/bills/{id}',
  'POST /api/v1/bill-payments',
  'POST /api/v1/vendor-credits', 'PUT /api/v1/vendor-credits/{id}',
  'POST /api/v1/transactions', 'PUT /api/v1/transactions/{id}',
  'POST /api/v1/customer-refunds',
  'POST /api/v1/banking/feed/accept',
  'POST /api/v1/document-drafts/{id}/convert', 'POST /api/v1/bill-captures/{id}/enter',
  'POST /api/v1/sales-tax/payments',
]);

/**
 * True when a PAYS_CONTACT_TEMPLATES step names (in its body or path) a
 * contact an AI connection created that no person has saved since, or a
 * transaction of such a contact (a bill a payment pays). A change that creates
 * a contact and pays someone else is not held by this rule.
 */
export async function paysAiCreatedContact(tx: Tx, tenantId: string, steps: readonly StoredStep[]): Promise<boolean> {
  const ids = new Set<string>();
  for (const s of steps) {
    if (!PAYS_CONTACT_TEMPLATES.has(s.template)) continue;
    // A contact made earlier in this change can be named only in a path ({step:N}): a body cannot know its id.
    if (/\{step:\d+\}/.test(s.path) && steps.some((x) => x.template === 'POST /api/v1/contacts')) return true;
    for (const seg of s.path.split('?')[0]!.split('/')) if (UUID_RE.test(seg)) ids.add(seg.toLowerCase());
    if (s.body) {
      try { collectIds(JSON.parse(s.body), ids, new Set()); } catch { /* not JSON: buildSteps refused it */ }
    }
    if (s.fileFields) collectIds(s.fileFields, ids, new Set());
  }
  if (ids.size === 0) return false;
  const { aiUnreviewedContacts } = await import('./ai-origin.js');
  return (await aiUnreviewedContacts(tx, tenantId, [...ids])).length > 0;
}

export async function propose(req: Request, input: ProposeInput): Promise<ActionView> {
  const tenantId = req.tenantId;
  const companyId = req.agentCompanyId ?? req.companyId;
  const connectionId = req.userId;
  const built = buildSteps(input);
  const summary = input.summary.trim();
  return db.transaction(async (tx) => {
    // S3: whatever `before` the agent sent is ignored.
    const before = await engineBefore(tx, tenantId, companyId, built.steps);
    const payload = payloadOf(summary, built.steps, before);
    const conn = await loadConnection(tx, tenantId, connectionId, 'update');
    if (!conn || conn.needsConfirm || conn.revoking) throw AppError.forbidden('This AI connection cannot act now.', 'MCP_OFF');
    const settings = await loadSettings(tx, tenantId, companyId, 'share');
    let status: McpStatus;
    let refusedReason: string | null = null;
    let reviewForced: McpReviewForced | null = null;
    if (built.classes.includes('deleteVoid') && !reinstateAvailable()) {
      status = 'refused';
      refusedReason = 'not_available';
    } else if (built.classes.some((c) => !classOn(settings, c))) {
      status = 'refused';
      refusedReason = 'switched_off';
    } else if (await hasNotReversibleStep(tx, tenantId, built.steps)) {
      // U-302: the engine enforces the reinstate list too (a Delete/Void it could not put back).
      status = 'refused';
      refusedReason = 'not_reversible';
    } else {
      // A11 last gaps: a change to a contact's email address always waits for
      // a person, whatever the review switches say (an address an agent set
      // could then receive mail the agent queues).
      // PR-A3 (owner 2026-11-30): so does paying (or recording a payable or refund to) a contact an AI connection
      // created that no person has saved since. reviewForced names the rule whenever it applies (review on or off).
      if (await setsContactEmail(tx, tenantId, built.steps)) reviewForced = 'contact_email';
      else if (await paysAiCreatedContact(tx, tenantId, built.steps)) reviewForced = 'ai_created_contact';
      status = built.classes.some((c) => reviewOn(settings, c)) || reviewForced !== null ? 'waiting' : 'accepted';
    }
    if (status === 'waiting') {
      const n = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM mcp_actions
        WHERE connection_id = ${connectionId} AND tenant_id = ${tenantId} AND status IN ('waiting', 'claimed')`);
      if ((n.rows[0]?.n ?? 0) >= MCP_MAX_WAITING_PER_CONNECTION) {
        throw new AppError(429, 'Too many changes are waiting for review. Review some first.', 'MCP_TOO_MANY_WAITING');
      }
    }
    const r = await tx.execute<ActionRow>(sql`INSERT INTO mcp_actions (tenant_id, company_id, connection_id, status, classes, summary,
        steps, payload, payload_sha256, before_text, account_ids, ref_ids, refused_reason, review_forced)
      VALUES (${tenantId}, ${companyId}, ${connectionId}, ${status},
        ${sql`ARRAY[${sql.join(built.classes.map((c) => sql`${c}`), sql`, `)}]::text[]`}, ${summary},
        ${JSON.stringify(built.steps)}::jsonb, ${payload.text}, ${payload.sha}, ${before},
        ${uuidArraySql(built.accountIds)}, ${uuidArraySql(built.refIds)}, ${refusedReason}, ${reviewForced})
      RETURNING ${ACTION_COLUMNS}`);
    const row = r.rows[0]!;
    await auditLog(tenantId, 'create', 'mcp_action', row.id, null,
      { status, classes: built.classes, steps: built.steps.length, refusedReason, reviewForced, payloadSha256: payload.sha }, connectionId, tx);
    return viewOf(row, [], { full: true, hidden: false });
  });
}

// ── Reads ────────────────────────────────────────────────────────────

export async function listActions(req: Request, opts: {
  tab?: string; statuses?: readonly McpStatus[]; page?: number; connectionId?: string; agent: boolean;
}): Promise<{ actions: ActionView[]; page: number; total: number }> {
  const tenantId = req.tenantId;
  const companyId = req.agentCompanyId ?? req.companyId;
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  // PR-A3 (mcp-pra3-v1): exact statuses instead of a tab.
  const statuses = opts.statuses && opts.statuses.length > 0 ? opts.statuses : opts.tab && opts.tab !== 'all' ? MCP_TABS[opts.tab] : null;
  if (opts.tab && opts.tab !== 'all' && !statuses) throw AppError.badRequest('Unknown tab', 'VALIDATION_ERROR');
  if (!opts.agent) await db.transaction((tx) => releaseIdleClaims(tx, tenantId, companyId));
  const connection = opts.agent ? req.userId : opts.connectionId ?? null;
  const where = sql`tenant_id = ${tenantId} AND company_id = ${companyId}
    ${connection ? sql`AND connection_id = ${connection}` : sql``}
    ${statuses ? sql`AND status IN (${sql.join(statuses.map((s) => sql`${s}`), sql`, `)})` : sql``}`;
  const total = (await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM mcp_actions WHERE ${where}`)).rows[0]?.n ?? 0;
  const rows = (await db.execute<ActionRow>(sql`SELECT ${ACTION_COLUMNS} FROM mcp_actions WHERE ${where}
    ORDER BY created_at DESC, id DESC LIMIT ${MCP_PAGE_SIZE} OFFSET ${(page - 1) * MCP_PAGE_SIZE}`)).rows;
  const hidden = await hiddenRefs(req, tenantId, [...new Set(rows.flatMap((r) => r.ref_ids))]);
  const done = await stepsDoneOf(db, rows.map((r) => r.id));
  return {
    actions: await withUndo(db, rows, rows.map((r) => viewOf(r, done.get(r.id) ?? [], { full: false, hidden: r.ref_ids.some((id) => hidden.has(id)) }))),
    page,
    total,
  };
}

export async function getAction(req: Request, id: string, agent: boolean): Promise<ActionView> {
  if (!UUID_RE.test(id)) throw AppError.notFound('Change not found');
  const companyId = req.agentCompanyId ?? req.companyId;
  const r = await db.execute<ActionRow>(sql`SELECT ${ACTION_COLUMNS} FROM mcp_actions
    WHERE id = ${id} AND tenant_id = ${req.tenantId} AND company_id = ${companyId}
    ${agent ? sql`AND connection_id = ${req.userId}` : sql``}`);
  const row = r.rows[0];
  if (!row) throw AppError.notFound('Change not found');
  const hidden = (await hiddenRefs(req, req.tenantId, row.ref_ids)).size > 0;
  const done = await stepsDoneOf(db, [row.id]);
  return (await withUndo(db, [row], [viewOf(row, done.get(row.id) ?? [], { full: true, hidden })]))[0]!;
}

export async function reread(tx: Tx, req: Request, id: string): Promise<ActionView> {
  const row = await lockAction(tx, req.tenantId, req.agentCompanyId ?? req.companyId, id);
  const done = await stepsDoneOf(tx, [id]);
  return (await withUndo(tx, [row], [viewOf(row, done.get(id) ?? [], { full: true, hidden: false })]))[0]!;
}

/** U-302: adds the `undo` block (rows done, failed or in an undo state; null otherwise). */
async function withUndo(exec: DbOrTx, rows: readonly ActionRow[], views: ActionView[]): Promise<ActionView[]> {
  const { undoViewsOf } = await import('./mcp-undo.js');
  const undo = await undoViewsOf(exec, rows);
  return views.map((v) => ({ ...v, undo: v.hidden ? null : undo.get(v.id) ?? null }));
}

// ── Human transitions ────────────────────────────────────────────────

export async function claimAction(req: Request, id: string): Promise<ActionView> {
  return db.transaction(async (tx) => {
    await releaseIdleClaims(tx, req.tenantId, req.companyId);
    const row = await lockAction(tx, req.tenantId, req.companyId, id);
    await assertViewerSeesAll(req, row);
    if (row.status === 'claimed') {
      if (row.claimed_by !== req.userId) throw claimedError(row.claimed_by);
      await tx.execute(sql`UPDATE mcp_actions SET claim_touched_at = now() WHERE id = ${id}`);
      return reread(tx, req, id);
    }
    if (row.status !== 'waiting') throw actionState(row.status);
    await assertTargetPermissions(req, row.steps);
    await transition(tx, req.tenantId, id, 'waiting', 'claimed', req.userId, {},
      sql`, claimed_by = ${req.userId}, claimed_at = now(), claim_touched_at = now()`);
    return reread(tx, req, id);
  });
}

export async function releaseAction(req: Request, id: string): Promise<ActionView> {
  return db.transaction(async (tx) => {
    const row = await lockAction(tx, req.tenantId, req.companyId, id);
    if (row.status !== 'claimed') throw actionState(row.status);
    if (row.claimed_by !== req.userId) throw claimedError(row.claimed_by);
    await transition(tx, req.tenantId, id, 'claimed', 'waiting', req.userId, { reason: 'released' },
      sql`, claimed_by = NULL, claimed_at = NULL, claim_touched_at = NULL`);
    return reread(tx, req, id);
  });
}

/** Switches, Delete/Void availability and the connection, re-read FOR SHARE in `tx`. */
async function assertStillAllowed(tx: Tx, row: ActionRow): Promise<McpSettings> {
  const settings = await loadSettings(tx, row.tenant_id, row.company_id, 'share');
  for (const c of row.classes as McpActionClass[]) {
    if (c === 'deleteVoid' && !reinstateAvailable()) throw settingsChanged({ class: c, reason: 'not_available' });
    if (!classOn(settings, c)) throw settingsChanged({ class: c, reason: 'switched_off' });
  }
  const conn = await loadConnection(tx, row.tenant_id, row.connection_id, 'share');
  if (!conn || conn.needsConfirm || conn.revoking) throw settingsChanged({ reason: 'connection' });
  const live = await tx.execute<{ ok: boolean }>(sql`SELECT (u.is_active AND EXISTS (
      SELECT 1 FROM api_keys k WHERE k.user_id = u.id AND k.is_active = true)) AS ok
    FROM users u WHERE u.id = ${row.connection_id}`);
  if (live.rows[0]?.ok !== true) throw settingsChanged({ reason: 'connection' });
  return settings;
}

export async function acceptAction(req: Request, id: string, payloadSha256: string): Promise<ActionView> {
  return db.transaction(async (tx) => {
    await releaseIdleClaims(tx, req.tenantId, req.companyId);
    const row = await lockAction(tx, req.tenantId, req.companyId, id);
    if (row.status === 'claimed') throw claimedError(row.claimed_by);
    if (row.status !== 'waiting' && row.status !== 'interrupted') throw actionState(row.status);
    if (payloadSha256.toLowerCase() !== row.payload_sha256) {
      throw AppError.conflict('This change is not the one shown. Open it again.', 'MCP_PAYLOAD_CHANGED');
    }
    await assertStillAllowed(tx, row);
    await assertViewerSeesAll(req, row);
    await assertTargetPermissions(req, row.steps);
    await transition(tx, req.tenantId, id, row.status, 'accepted', req.userId, { payloadSha256: row.payload_sha256 },
      sql`, accepted_by = ${req.userId}, accepted_at = now(), reason = NULL`);
    return reread(tx, req, id);
  });
}

export async function rejectAction(req: Request, id: string, reason: string | null): Promise<ActionView> {
  return db.transaction(async (tx) => {
    await releaseIdleClaims(tx, req.tenantId, req.companyId);
    const row = await lockAction(tx, req.tenantId, req.companyId, id);
    if (row.status === 'claimed') throw claimedError(row.claimed_by);
    if (!['waiting', 'interrupted', 'accepted'].includes(row.status)) throw actionState(row.status);
    await assertViewerSeesAll(req, row);
    await assertTargetPermissions(req, row.steps);
    if (await hasCommittedSteps(tx, row)) {
      // An interrupted (or re-accepted) row with committed steps: Needs attention, undoable; never Rejected.
      await failPartlyDone(tx, req.tenantId, row, req.userId, 'rejected_partly_done',
        reason ?? 'Rejected after part of this change was done. Undo it to reverse what was done.');
      return reread(tx, req, id);
    }
    await transition(tx, req.tenantId, id, row.status, 'rejected', req.userId, { reason: reason ? 'given' : null },
      sql`, reason = ${reason}`);
    return reread(tx, req, id);
  });
}

// ── Agent transitions ────────────────────────────────────────────────

async function lockOwn(tx: Tx, req: Request, id: string): Promise<ActionRow> {
  const row = await lockAction(tx, req.tenantId, req.agentCompanyId ?? req.companyId, id);
  if (row.connection_id !== req.userId) throw AppError.notFound('Change not found');
  return row;
}

/**
 * accepted -> applying (switches re-read). PR-A3 (S2): a row the engine
 * accepted itself (accepted_by NULL: review was off at propose) whose classes
 * now have Require review on goes back to `waiting` (audited, reason
 * review_on) and apply answers 409 MCP_ACTION_STATE {status: 'waiting'}, as
 * for any waiting row. Rows a person accepted are unaffected.
 */
export async function applyAction(req: Request, id: string): Promise<ActionView> {
  const out = await db.transaction(async (tx) => {
    const row = await lockOwn(tx, req, id);
    if (row.status !== 'accepted') throw actionState(row.status);
    const settings = await assertStillAllowed(tx, row);
    if (row.accepted_by === null && (row.classes as McpActionClass[]).some((c) => reviewOn(settings, c))) {
      // Committed before the refusal below (a throw here would roll the move back).
      await transition(tx, req.tenantId, id, 'accepted', 'waiting', req.userId, { reason: 'review_on' },
        sql`, accepted_at = NULL, reason = ${'Require review was turned on after this change was proposed. Review it first.'}`);
      return null;
    }
    await transition(tx, req.tenantId, id, 'accepted', 'applying', req.userId);
    return reread(tx, req, id);
  });
  if (out === null) throw actionState('waiting');
  return out;
}

/** U-302: applying -> interrupted (an email step's outcome is unknown; never resent automatically). A person re-accepts or rejects. */
export async function interruptAction(req: Request, id: string, reason: string): Promise<ActionView> {
  return db.transaction(async (tx) => {
    const row = await lockOwn(tx, req, id);
    if (row.status !== 'applying') throw actionState(row.status);
    await transition(tx, req.tenantId, id, 'applying', 'interrupted', req.userId, { reason: 'interrupted' }, sql`, reason = ${reason}`);
    await finishPendingRevoke(tx, req.tenantId, row.connection_id);
    return reread(tx, req, id);
  });
}

export interface FailResult { action: ActionView; compensated: number[]; notReversed: number[] }

export async function failAction(req: Request, id: string, reason: string): Promise<FailResult> {
  return db.transaction(async (tx) => {
    const row = await lockOwn(tx, req, id);
    if (row.status !== 'applying') throw actionState(row.status);
    const nothingDone = !(await hasCommittedSteps(tx, row));
    const conn = await loadConnection(tx, req.tenantId, row.connection_id);
    // Q-A11e: nothing committed -> back to Waiting with the reason (Rejected when the connection is being removed).
    const to: McpStatus = nothingDone ? (conn?.revoking ? 'rejected' : 'waiting') : 'failed';
    // U-302: which done steps the agent compensated (all their entities reversed) and which it did not.
    const { compensationOf } = await import('./mcp-undo.js');
    const comp = nothingDone ? { compensated: [], notReversed: [] } : await compensationOf(tx, row);
    await transition(tx, req.tenantId, id, 'applying', to, req.userId, { reason: 'failed', ...comp },
      sql`, reason = ${reason}, accepted_by = ${nothingDone ? null : row.accepted_by}, accepted_at = ${nothingDone ? null : row.accepted_at}`);
    await finishPendingRevoke(tx, req.tenantId, row.connection_id);
    return { action: await reread(tx, req, id), ...comp };
  });
}

/**
 * A11 review: a person stops a change stuck in `applying` (its applier is
 * gone, e.g. MCP was turned off mid-apply or the app closed). With committed
 * steps it becomes `failed` (Needs attention; undo/start then reverses them);
 * with none, `rejected`. A step the applier still sends afterwards is refused
 * (writeStep re-checks `applying` under FOR UPDATE). Finishes a pending revoke.
 */
export async function stopAction(req: Request, id: string, reason: string | null): Promise<FailResult> {
  return db.transaction(async (tx) => {
    const row = await lockAction(tx, req.tenantId, req.companyId, id);
    if (row.status !== 'applying') throw actionState(row.status);
    await assertViewerSeesAll(req, row);
    await assertTargetPermissions(req, row.steps);
    let comp: { compensated: number[]; notReversed: number[] } = { compensated: [], notReversed: [] };
    if (await hasCommittedSteps(tx, row)) {
      comp = await failPartlyDone(tx, req.tenantId, row, req.userId, 'stopped',
        reason ?? 'Stopped by a person while it was being applied. Undo it to reverse what was done.');
    } else {
      await transition(tx, req.tenantId, id, 'applying', 'rejected', req.userId, { reason: 'stopped' },
        sql`, reason = ${reason ?? 'Stopped by a person before any of it was done.'}`);
    }
    await finishPendingRevoke(tx, req.tenantId, row.connection_id);
    return { action: await reread(tx, req, id), ...comp };
  });
}

// ── Restore ──────────────────────────────────────────────────────────

/** Q-A11k: accepted | applying -> interrupted; every connection must be confirmed again (which re-mints its key). */
export async function afterRestore(req: Request): Promise<{ interrupted: number; connectionsToConfirm: number; generation: string }> {
  return db.transaction(async (tx) => {
    const rows = await tx.execute<{ id: string; status: string; connection_id: string }>(sql`SELECT id, status, connection_id FROM mcp_actions
      WHERE tenant_id = ${req.tenantId} AND company_id = ${req.companyId} AND status IN ('accepted', 'applying') FOR UPDATE`);
    for (const row of rows.rows) {
      await transition(tx, req.tenantId, row.id, row.status, 'interrupted', req.userId, { reason: 'restore' });
    }
    for (const c of new Set(rows.rows.map((r) => r.connection_id))) await finishPendingRevoke(tx, req.tenantId, c);
    const conns = await tx.execute<{ id: string }>(sql`UPDATE mcp_connections SET needs_confirm = true
      WHERE tenant_id = ${req.tenantId} AND company_id = ${req.companyId} AND revoking_at IS NULL RETURNING id`);
    for (const c of conns.rows) {
      await auditLog(req.tenantId, 'update', 'mcp_connection', c.id, null, { needsConfirm: true, reason: 'restore' }, req.userId, tx);
    }
    const generation = await bumpGeneration(tx, req.tenantId, req.companyId);
    return { interrupted: rows.rows.length, connectionsToConfirm: conns.rows.length, generation };
  });
}

/** A stored step as the propose input it came from (the file binding of an upload included). */
function proposeStepOf(s: StoredStep): ProposeStepInput {
  return {
    method: s.method, path: s.path, body: s.contentType === 'json' ? s.body : null,
    file: s.contentType === 'multipart' && s.fileSha256 ? { sha256: s.fileSha256, name: s.fileName, fields: s.fileFields ?? {} } : null,
  };
}

/**
 * Rebuilds an imported proposal from its (remapped) steps with the propose
 * validator: the steps, classes, ref_ids, account_ids, payload text and its
 * SHA-256 exactly as propose would have built them. Null when the steps no
 * longer validate or the rebuilt payload differs from the stored one (the row
 * then never becomes acceptable).
 */
function rebuildImported(row: { summary: string; steps: StoredStep[]; payload: string; before_text: string | null }):
  { built: ReturnType<typeof buildSteps>; payload: { text: string; sha: string } } | null {
  try {
    if (row.steps.some((s) => s.contentType === 'multipart' && !s.fileSha256)) return null;
    const built = buildSteps({ summary: row.summary, steps: row.steps.map(proposeStepOf) });
    const payload = payloadOf(row.summary, built.steps, row.before_text);
    return payload.text === row.payload ? { built, payload } : null;
  } catch {
    return null;
  }
}

/**
 * mcp-backup-v1 (Q-SECe): a company archive import (restore) carries the AI
 * settings, connections and Activity; this runs in the import transaction,
 * after verification, for every company of the new tenant. As afterRestore:
 * accepted | applying -> interrupted, a pending revoke finishes (and its
 * revoking mark is cleared), every connection needs Confirm again (it has no
 * key here: api_keys never travel) and generation rises; undoing ->
 * undo_partial (Needs attention: a person runs Undo again). The import gave
 * every record a new id inside the steps, payload and before text, so a row a
 * person may still accept (waiting, claimed, interrupted) is rebuilt from its
 * steps with the propose validator (steps, classes, ref_ids, account_ids,
 * payload and SHA-256); one that does not rebuild to its stored payload is
 * rejected (reason restore_mismatch), or stays interrupted when part of it is
 * already in the books (its stale hash never accepts).
 */
export async function afterArchiveImport(tx: Tx, tenantId: string, userId: string):
  Promise<{ interrupted: number; connectionsToConfirm: number; rebuilt: number; rejected: number }> {
  const inflight = await tx.execute<{ id: string; status: string }>(sql`SELECT id, status FROM mcp_actions
    WHERE tenant_id = ${tenantId} AND status IN ('accepted', 'applying', 'undoing') ORDER BY id FOR UPDATE`);
  let interrupted = 0;
  for (const row of inflight.rows) {
    if (row.status === 'undoing') {
      await transition(tx, tenantId, row.id, 'undoing', 'undo_partial', userId, { reason: 'restore' });
    } else {
      await transition(tx, tenantId, row.id, row.status, 'interrupted', userId, { reason: 'restore' });
      interrupted++;
    }
  }
  const revoking = await tx.execute<{ id: string }>(sql`SELECT id FROM mcp_connections
    WHERE tenant_id = ${tenantId} AND revoking_at IS NOT NULL ORDER BY id`);
  for (const c of revoking.rows) {
    await finishPendingRevoke(tx, tenantId, c.id);
    await tx.execute(sql`UPDATE mcp_connections SET revoking_at = NULL WHERE id = ${c.id} AND tenant_id = ${tenantId}`);
  }
  const open = await tx.execute<{ id: string; status: string; summary: string; steps: StoredStep[]; payload: string; before_text: string | null; next_step: number }>(sql`
    SELECT id, status, summary, steps, payload, before_text, next_step FROM mcp_actions
    WHERE tenant_id = ${tenantId} AND status IN ('waiting', 'claimed', 'interrupted') ORDER BY id FOR UPDATE`);
  let rebuilt = 0;
  let rejected = 0;
  for (const row of open.rows) {
    const r = rebuildImported(row);
    if (r) {
      await tx.execute(sql`UPDATE mcp_actions SET steps = ${JSON.stringify(r.built.steps)}::jsonb, payload_sha256 = ${r.payload.sha},
        classes = ${sql`ARRAY[${sql.join(r.built.classes.map((c) => sql`${c}`), sql`, `)}]::text[]`},
        ref_ids = ${uuidArraySql(r.built.refIds)}, account_ids = ${uuidArraySql(r.built.accountIds)}
        WHERE id = ${row.id} AND tenant_id = ${tenantId}`);
      rebuilt++;
      continue;
    }
    if (row.status === 'interrupted' && await hasCommittedSteps(tx, row)) continue;
    await transition(tx, tenantId, row.id, row.status, 'rejected', userId, { reason: 'restore_mismatch' },
      sql`, reason = ${'Restored from a backup, but it no longer matches its steps. Ask for the change again.'},
        claimed_by = NULL, claimed_at = NULL, claim_touched_at = NULL`);
    rejected++;
  }
  const conns = await tx.execute<{ id: string; company_id: string }>(sql`UPDATE mcp_connections SET needs_confirm = true
    WHERE tenant_id = ${tenantId} RETURNING id, company_id`);
  for (const c of [...conns.rows].sort((a, b) => a.id.localeCompare(b.id))) {
    await auditLog(tenantId, 'update', 'mcp_connection', c.id, null, { needsConfirm: true, reason: 'restore' }, userId, tx);
  }
  const companies = await tx.execute<{ company_id: string }>(sql`SELECT company_id FROM mcp_settings WHERE tenant_id = ${tenantId}
    UNION SELECT company_id FROM mcp_connections WHERE tenant_id = ${tenantId} ORDER BY 1`);
  for (const co of companies.rows) await bumpGeneration(tx, tenantId, co.company_id);
  return { interrupted, connectionsToConfirm: conns.rows.length, rebuilt, rejected };
}

export { WRITE_CLASSES };
