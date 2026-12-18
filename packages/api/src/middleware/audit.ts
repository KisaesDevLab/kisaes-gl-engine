// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { db, type DbOrTx } from '../db/index.js';
import { auditLog as auditLogTable } from '../db/schema/audit-log.js';
import { stripSecretKeys } from '../utils/secret-keys.js';
import { currentLanContext } from '../desktop/lan-context.js';
import { auditPrincipalColumns, currentPrincipal } from '../services/principal-context.js';

/**
 * LAN workstation requests (U-289) record the workstation: its address in
 * ip_address and its device fingerprint in user_agent (`lan-device:<hex>`).
 * Every other row leaves both empty, as before.
 */
function lanOrigin(): { ipAddress?: string; userAgent?: string } {
  const ctx = currentLanContext();
  return ctx ? { ipAddress: ctx.peerIp, userAgent: `lan-device:${ctx.device}` } : {};
}

/**
 * Agent principals (U-297) stamp origin ('mcp:<agent user id>') and, once
 * the request names a validated action, action_id. Human rows leave both
 * NULL, as before. Exported for the few direct audit_log inserts.
 */
export function auditOrigin(): { origin?: string; actionId?: string } {
  const p = auditPrincipalColumns();
  return {
    ...(p.origin ? { origin: p.origin } : {}),
    ...(p.actionId ? { actionId: p.actionId } : {}),
  };
}

/**
 * U-300 (mcp-step-ledger-v1): a bound agent step (or a person's
 * X-CL-Supersedes) is recorded on the transaction of any audit row written
 * on one, so a service that writes without the idempotency choke points
 * still records its step in its own transaction. Entity ids come from
 * recordIdempotentEntity only.
 */
async function recordStepOn(exec: DbOrTx): Promise<void> {
  if (exec === db) return;
  const p = currentPrincipal();
  if (!p?.step && !p?.supersede) return;
  const { recordActionStep } = await import('../services/mcp-step-ledger.js');
  await recordActionStep(exec as Parameters<typeof recordActionStep>[0], null);
}

/**
 * Writes one audit row. `before` / `after` are usually whole rows; any
 * secret-looking key in them (utils/secret-keys.ts: passwords, tokens,
 * encrypted blobs, hashes, remote-backup config) is stripped at every depth
 * before the insert, so the audit log never stores a credential.
 */
export async function auditLog(
  tenantId: string,
  // 'signoff' + 'override' added by the TB module (leadsheet sign-offs,
  // closing-date overrides) — QUESTIONS.md #5.
  // 'unsign' + 'invalidate' added by reconciliation sign-offs (migration 0214).
  // 'view' added for the portal Profit & Loss read (a client opening the statement).
  action: 'create' | 'update' | 'delete' | 'void' | 'login' | 'download' | 'signoff' | 'override' | 'unsign' | 'invalidate' | 'view',
  entityType: string,
  entityId: string | null,
  before: unknown | null,
  after: unknown | null,
  userId?: string,
  // Optional executor — pass an active transaction handle to make the
  // audit insert commit/rollback atomically with the operation it
  // describes. Without this, a financial change can succeed while the
  // audit row insert fails, leaving an unaudited change.
  executor?: DbOrTx,
): Promise<void> {
  const exec = executor ?? db;
  await recordStepOn(exec);
  await exec.insert(auditLogTable).values({
    tenantId,
    action,
    entityType,
    entityId,
    beforeData: before ? JSON.stringify(stripSecretKeys(before)) : null,
    afterData: after ? JSON.stringify(stripSecretKeys(after)) : null,
    userId,
    ...lanOrigin(),
    ...auditOrigin(),
  });
}

/**
 * Writes many audit rows in batched multi-row inserts (500 per statement),
 * with the same secret stripping as auditLog. For bulk writers such as the
 * inventory costing walk (U-157 S13), where one posting can re-cost
 * thousands of documents.
 */
export async function auditLogMany(
  tenantId: string,
  rows: ReadonlyArray<{ action: Parameters<typeof auditLog>[1]; entityType: string; entityId: string | null; before: unknown | null; after: unknown | null }>,
  userId?: string,
  executor?: DbOrTx,
): Promise<void> {
  const exec = executor ?? db;
  await recordStepOn(exec);
  const origin = { ...lanOrigin(), ...auditOrigin() };
  for (let i = 0; i < rows.length; i += 500) {
    await exec.insert(auditLogTable).values(rows.slice(i, i + 500).map((r) => ({
      tenantId,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId,
      beforeData: r.before ? JSON.stringify(stripSecretKeys(r.before)) : null,
      afterData: r.after ? JSON.stringify(stripSecretKeys(r.after)) : null,
      userId,
      ...origin,
    })));
  }
}
