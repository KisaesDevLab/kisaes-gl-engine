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
 * carrying it are refused with 409 TENANT_DELETED. The deleted set is kept on
 * disk (`<UPLOAD_DIR>/.tenant-deletes/deleted-tenants.json`, ids only) and
 * read back after a restart, so an access token minted before the delete
 * stays refused; the boot sweep drops an id whose tenants row exists again
 * (a whole-database restore brought the company back).
 *
 * Sign-in routes (`/api/v1/auth/`) are never fenced, so a session left in a
 * deleted company can still switch to another one or sign out; switch-tenant
 * refuses the fenced or deleted target itself.
 *
 * On a desktop install (and in LAN mode) every writer goes through this one
 * engine process, so the fence is exact for HTTP. Background jobs run through
 * runTenantJob: refused while fenced, skipped once deleted, and counted in
 * flight like requests, so raiseFence waits for a job already running. On a
 * server a job also holds the client's shared database lock
 * (tenant-work-lock.ts), which a delete in another process can see. Writers
 * that are neither (a scheduler of the worker process) are best-effort: the
 * delete's completeness scan, its post-commit re-scan and the marker sweep
 * (which runs the re-scan and the folder removal again) catch stragglers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { AppError } from '../../utils/errors.js';
import { isDesktop } from '../../desktop/profile.js';

const fenced = new Set<string>();
const deletedIds = new Set<string>();
let deletedLoaded = false;
const inFlight = new Map<string, number>();
/** How a counted request leaves the count early (releaseLiveStream). */
const finishOf = new WeakMap<object, () => void>();
const jobsInFlight = new Map<string, number>();
/** How long raiseFence waits for requests in flight on the target (mutable for tests). */
export const tenantFenceLimits = { drainMs: 5_000 };

const AUTH_PREFIX = '/api/v1/auth/';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function norm(id: string | null | undefined): string {
  return (id ?? '').toLowerCase();
}

/** The on-disk list of deleted tenant ids (next to the delete markers). */
export function deletedTenantsPath(): string {
  return path.join(process.env['UPLOAD_DIR'] || '/data/uploads', '.tenant-deletes', 'deleted-tenants.json');
}

/** The deleted set, read from disk once per process (a missing or unreadable file is an empty list). */
function deleted(): Set<string> {
  if (deletedLoaded) return deletedIds;
  deletedLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(deletedTenantsPath(), 'utf8')) as unknown;
    if (Array.isArray(raw)) for (const v of raw) if (typeof v === 'string' && UUID_RE.test(v)) deletedIds.add(v);
  } catch { /* none yet */ }
  return deletedIds;
}

function saveDeleted(): void {
  const file = deletedTenantsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify([...deletedIds].sort()), { mode: 0o600 });
  fs.renameSync(tmp, file);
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
  return id !== '' && (fenced.has(id) || deleted().has(id));
}

/** True once this process deleted the tenant. */
export function isDeletedTenant(tenantId: string | null | undefined): boolean {
  return deleted().has(norm(tenantId));
}

/** Throws TENANT_BUSY / TENANT_DELETED for a target named by id (lifecycle routes, switch-tenant). */
export function assertTenantNotFenced(tenantId: string | null | undefined): void {
  const id = norm(tenantId);
  if (id === '') return;
  if (deleted().has(id)) throw tenantDeleted();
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
  if (deleted().has(id)) throw tenantDeleted();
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
  finishOf.set(res, finish);
}

/**
 * For a live event stream, once it is open: it only reads and can stay open
 * for half an hour, so a delete doesn't wait for it. The stream ends itself
 * when isTenantFenced says so.
 */
export function releaseLiveStream(res: Response): void {
  finishOf.get(res)?.();
}

/**
 * Runs a background job of a tenant: a job of a deleted tenant does nothing
 * (undefined), one of a fenced tenant fails the attempt with TENANT_BUSY (the
 * backend retries it), and a running job is counted in flight until it ends,
 * so raiseFence waits for it. The check and the count happen synchronously,
 * before the job's first await. On a server the job also holds the client's
 * shared database lock and is skipped when the client's row is gone: the
 * deleted set of a separate worker process does not know a later delete.
 */
export async function runTenantJob<T>(tenantId: string, fn: () => Promise<T>): Promise<T | undefined> {
  const id = norm(tenantId);
  if (id === '') return fn();
  if (deleted().has(id)) return undefined;
  if (fenced.has(id)) throw tenantBusy();
  jobsInFlight.set(id, (jobsInFlight.get(id) ?? 0) + 1);
  try {
    if (isDesktop()) return await fn();
    const { withTenantWorkLock } = await import('./tenant-work-lock.js');
    return await withTenantWorkLock([id], fn);
  } finally {
    const n = (jobsInFlight.get(id) ?? 1) - 1;
    if (n <= 0) jobsInFlight.delete(id);
    else jobsInFlight.set(id, n);
  }
}

/**
 * Fences the tenant and waits up to tenantFenceLimits.drainMs for the
 * requests and background jobs in flight on it. 409 TENANT_BUSY (fence lifted
 * again) when it is already fenced or they do not finish in time ({reason:
 * 'in-flight'} for requests, 'jobs-running' for background jobs).
 */
export async function raiseFence(tenantId: string): Promise<void> {
  const id = norm(tenantId);
  if (deleted().has(id)) throw tenantDeleted();
  if (fenced.has(id)) throw tenantBusy();
  fenced.add(id);
  const busy = () => (inFlight.get(id) ?? 0) + (jobsInFlight.get(id) ?? 0) > 0;
  const deadline = Date.now() + tenantFenceLimits.drainMs;
  while (busy() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  if ((inFlight.get(id) ?? 0) > 0) {
    fenced.delete(id);
    throw AppError.conflict('Changes to this company are still being saved. Try again in a moment.', 'TENANT_BUSY', { reason: 'in-flight' });
  }
  if ((jobsInFlight.get(id) ?? 0) > 0) {
    fenced.delete(id);
    throw AppError.conflict('A background task of this company is still running. Try again in a moment.', 'TENANT_BUSY', { reason: 'jobs-running' });
  }
}

/** Background jobs running on a tenant (the delete checks again under its locks). */
export function jobsInFlightFor(tenantId: string): number {
  return jobsInFlight.get(norm(tenantId)) ?? 0;
}

/** Lifts the fence (the delete failed or was refused). */
export function liftFence(tenantId: string): void {
  fenced.delete(norm(tenantId));
}

/**
 * The delete committed: the tenant leaves the fence for the deleted set, which
 * is written to disk (a failed write is logged: the set still holds in this
 * process, and the tenants row is gone either way).
 */
export function markTenantDeleted(tenantId: string): void {
  const id = norm(tenantId);
  deleted().add(id);
  fenced.delete(id);
  try {
    saveDeleted();
  } catch (err) {
    console.warn(`[tenant-delete] could not record deleted tenant ${id} on disk: ${(err as Error)?.message ?? 'error'}`);
  }
}

/**
 * Boot sweep: drops deleted ids whose tenants row exists again (a
 * whole-database restore brought the company back). Returns how many.
 */
export async function pruneDeletedTenants(exists: (tenantId: string) => Promise<boolean>): Promise<number> {
  let dropped = 0;
  for (const id of [...deleted()]) {
    if (fenced.has(id)) continue;
    if (await exists(id)) {
      deletedIds.delete(id);
      dropped++;
    }
  }
  if (dropped > 0) saveDeleted();
  return dropped;
}

/** Requests in flight on a tenant (tests). */
export function _inFlightFor(tenantId: string): number {
  return inFlight.get(norm(tenantId)) ?? 0;
}

/** A restart (tests): the in-memory sets go, the deleted list on disk stays. */
export function _simulateRestartForTests(): void {
  fenced.clear();
  deletedIds.clear();
  deletedLoaded = false;
  inFlight.clear();
  jobsInFlight.clear();
}

/** Clears everything this process recorded, the ids it wrote to the on-disk list included (tests). */
export function _resetTenantFenceForTests(): void {
  const mine = [...deleted()];
  if (mine.length > 0) {
    try {
      const raw = JSON.parse(fs.readFileSync(deletedTenantsPath(), 'utf8')) as unknown;
      const kept = Array.isArray(raw) ? raw.filter((v) => typeof v === 'string' && !mine.includes(v)) : [];
      fs.writeFileSync(deletedTenantsPath(), JSON.stringify(kept));
    } catch { /* nothing on disk */ }
  }
  fenced.clear();
  deletedIds.clear();
  deletedLoaded = false;
  inFlight.clear();
  jobsInFlight.clear();
  tenantFenceLimits.drainMs = 5_000;
}
