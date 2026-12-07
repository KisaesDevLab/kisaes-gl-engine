// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The in-process tenant fence of the safe delete (U-05 E5b, tenant-delete-v1;
 * P02 §2.5 F16).
 *
 * Most tenant tables have no foreign key to `tenants`, so a writer that
 * queues behind the delete's table locks would commit rows with the dead
 * tenant id after the delete commits. While a tenant is being deleted it is
 * *fenced*: every request whose session tenant is the target is refused
 * (409 TENANT_BUSY), the lifecycle routes that name it by id refuse it, and
 * the delete waits for the requests already in flight on it to finish. After
 * the delete commits the tenant moves to the *deleted* set: requests still
 * carrying it are refused with 409 TENANT_DELETED until the engine restarts
 * (by then its sessions are gone with it).
 *
 * Sign-in routes (`/api/v1/auth/`) are never fenced, so a session left in a
 * deleted company can still switch to another one or sign out; switch-tenant
 * refuses the fenced or deleted target itself.
 *
 * On a desktop install (and in LAN mode) every writer goes through this one
 * engine process, so the fence is exact for HTTP. Background jobs check
 * isTenantFenced. A server with a separate worker process is best-effort;
 * the delete's completeness scan and post-commit re-scan catch stragglers.
 */

import type { Request, Response } from 'express';
import { AppError } from '../../utils/errors.js';

const fenced = new Set<string>();
const deleted = new Set<string>();
const inFlight = new Map<string, number>();
/** How long raiseFence waits for requests in flight on the target (mutable for tests). */
export const tenantFenceLimits = { drainMs: 5_000 };

const AUTH_PREFIX = '/api/v1/auth/';

function norm(id: string | null | undefined): string {
  return (id ?? '').toLowerCase();
}

export function tenantBusy(): AppError {
  return AppError.conflict('This company is being deleted. Try again in a moment.', 'TENANT_BUSY', { reason: 'tenant-delete' });
}

export function tenantDeleted(): AppError {
  return AppError.conflict('This company was deleted. Open another company.', 'TENANT_DELETED');
}

/** True while the tenant is being deleted or has been deleted by this process. */
export function isTenantFenced(tenantId: string | null | undefined): boolean {
  const id = norm(tenantId);
  return id !== '' && (fenced.has(id) || deleted.has(id));
}

/** True once this process deleted the tenant. */
export function isDeletedTenant(tenantId: string | null | undefined): boolean {
  return deleted.has(norm(tenantId));
}

/** Throws TENANT_BUSY / TENANT_DELETED for a target named by id (lifecycle routes, switch-tenant). */
export function assertTenantNotFenced(tenantId: string | null | undefined): void {
  const id = norm(tenantId);
  if (id === '') return;
  if (deleted.has(id)) throw tenantDeleted();
  if (fenced.has(id)) throw tenantBusy();
}

/**
 * authenticate() hook, every auth kind, once req.tenantId is known: refuses a
 * fenced or deleted session tenant and counts the request in flight until its
 * response finishes or the connection closes.
 */
export function tenantFenceGate(req: Request, res: Response): void {
  const id = norm(req.tenantId);
  if (id === '') return;
  const p = (req.originalUrl || req.url || '').split('?')[0]!;
  if (p.startsWith(AUTH_PREFIX)) return;
  if (deleted.has(id)) throw tenantDeleted();
  if (fenced.has(id)) throw tenantBusy();
  // A caller without a real response (a stub) can't report its end: it is checked, not counted.
  if (typeof (res as { on?: unknown } | undefined)?.on !== 'function') return;
  inFlight.set(id, (inFlight.get(id) ?? 0) + 1);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    const n = (inFlight.get(id) ?? 1) - 1;
    if (n <= 0) inFlight.delete(id);
    else inFlight.set(id, n);
  };
  res.on('finish', finish);
  res.on('close', finish);
}

/**
 * Fences the tenant and waits up to tenantFenceLimits.drainMs for the
 * requests in flight on it. 409 TENANT_BUSY (fence lifted again) when it is
 * already fenced or the requests do not finish in time.
 */
export async function raiseFence(tenantId: string): Promise<void> {
  const id = norm(tenantId);
  if (deleted.has(id)) throw tenantDeleted();
  if (fenced.has(id)) throw tenantBusy();
  fenced.add(id);
  const deadline = Date.now() + tenantFenceLimits.drainMs;
  while ((inFlight.get(id) ?? 0) > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  if ((inFlight.get(id) ?? 0) > 0) {
    fenced.delete(id);
    throw AppError.conflict('Changes to this company are still being saved. Try again in a moment.', 'TENANT_BUSY', { reason: 'in-flight' });
  }
}

/** Lifts the fence (the delete failed or was refused). */
export function liftFence(tenantId: string): void {
  fenced.delete(norm(tenantId));
}

/** The delete committed: the tenant leaves the fence for the deleted set. */
export function markTenantDeleted(tenantId: string): void {
  const id = norm(tenantId);
  fenced.delete(id);
  deleted.add(id);
}

/** Requests in flight on a tenant (tests). */
export function _inFlightFor(tenantId: string): number {
  return inFlight.get(norm(tenantId)) ?? 0;
}

export function _resetTenantFenceForTests(): void {
  fenced.clear();
  deleted.clear();
  inFlight.clear();
  tenantFenceLimits.drainMs = 5_000;
}
