// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Safe company (tenant) delete (U-05 E5b, capability tenant-delete-v1;
 * ClientLedger P02 §2.5, Q-185).
 *
 * A company is deleted only against a fresh, verified archive of itself:
 *
 * Before the transaction (nothing written):
 *   1. target rules: not the workspace (409 WORKSPACE_TENANT), not the
 *      caller's own session company (409 SWITCH_TENANT_FIRST), the typed name
 *      equal to the company name after trimming, case-sensitive (422
 *      CONFIRM_NAME_MISMATCH), no user homed in it (409 USERS_HOMED_IN_TENANT),
 *      not the last company (409 LAST_COMPANY), no maintenance hold of another
 *      session (503 MAINTENANCE), no archive job on it (409 TENANT_BUSY), no
 *      import batch committing or undoing (409 IMPORT_RUNNING), the
 *      closing-date password of every company of it that has one (403
 *      CLOSING_PASSWORD_REQUIRED / CLOSING_PASSWORD_INVALID);
 *   2. the archive: its SHA-256 equals the one sent (422 ARCHIVE_HASH_MISMATCH),
 *      it opens with the passphrase and every part decrypts to its hash (the
 *      import's checks), its source is this company, its schema version is
 *      the live one (409 ARCHIVE_STALE {reason: 'schema'}), and it is a full
 *      backup: attachments and audit included, nothing omitted, not a
 *      transfer file, no export warnings (409 ARCHIVE_NOT_ELIGIBLE);
 *   3. the tenant fence (tenant-fence.ts): new requests on the company are
 *      refused and the ones in flight finish (409 TENANT_BUSY after 5 s).
 *
 * One transaction (a failure anywhere rolls everything back: 409 for a busy
 * lock, 500 DELETE_INCOMPLETE otherwise, the company untouched):
 *   - lock_timeout 5 s; the install-wide delete lock, the company's archive
 *     lock (exclusive: waits out an export), its import locks (never waiting);
 *   - LOCK TABLE every table of the delete plan IN SHARE ROW EXCLUSIVE MODE
 *     NOWAIT, so nothing writes them until COMMIT and the delete never queues
 *     behind (or deadlocks with) another company's writer: a busy table is
 *     retried briefly, then 409 TENANT_BUSY {reason: 'locks'}; the rules of
 *     step 1 (target, maintenance hold, jobs, closing-date password) are
 *     checked again under the locks;
 *   - the fingerprint is recomputed and must equal the archive's (409
 *     ARCHIVE_STALE {tables}): the archive holds exactly what is deleted;
 *   - server-feature rows (a firm assignment, ...) refuse (409 ARCHIVE_NOT_ELIGIBLE);
 *   - the delete plan (deletePlanFor): every BASE TABLE with a tenant_id column,
 *     read from the catalog in this transaction, plus the CHILD_TABLES chains,
 *     children before parents (FK, CHILD_TABLES and delete-side-effect edges),
 *     deferred FK columns nulled first; CROSS_TENANT_COLUMNS applied; access
 *     rows; `users` never touched;
 *   - every archived table's deleted count equals its fingerprint count;
 *   - DELETE FROM tenants; then the completeness scan (every tenant_id column,
 *     every cross-tenant column, every child scope empty; the users unchanged);
 *   - the audit row `tenant_delete` in the workspace (desktop) or the caller's
 *     home tenant (server): ids, the archive and row counts only, never a
 *     name or an amount;
 *   - a file marker listing the company's files (written before COMMIT).
 * The archive is refused inside the company's own folders, hashed from one
 * open handle that stays open until COMMIT, and the path must still name that
 * file, unchanged, just before COMMIT.
 * An error reported by COMMIT is settled by the tenants row on a fresh
 * connection (gone: committed); when that can't be read the fence and marker
 * stay and the sweep settles it.
 * After COMMIT (nothing throws from here): the company joins the deleted set
 * (kept on disk), workstations reload (change feed epoch), a re-scan removes
 * any row a queued writer left, and the files go, never through a symlink or
 * junction out of the company's folders (a crash here leaves the marker:
 * sweepTenantDeleteMarkers finishes the job at the next boot or hourly sweep).
 * Archive files are never removed: the before-delete backup may live in the
 * archive folder.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { AppError } from '../../utils/errors.js';
import { isDesktop } from '../../desktop/profile.js';
import { currentHold } from '../../desktop/maintenance.js';
import { assertNotWorkspace, getWorkspaceTenantId } from '../../desktop/workspace.js';
import { readSchemaInfo } from '../../startup/schema-info.js';
import { getProviderForTenant } from '../storage/storage-provider.factory.js';
import type { StorageProvider } from '../storage/storage-provider.interface.js';
import { REMOTE_RETRY_DAYS, remoteExpired, removeRemoteFiles, type RemoteFiles } from './remote-files.js';
import { closingPasswordMatches } from '../closing-password.service.js';
import { auditLog } from '../../middleware/audit.js';
import { ArchiveReader } from './archive-reader.js';
import { sha256File } from './archive-container.js';
import { withScrubbedPassphrase } from './archive-crypto.js';
import { ArchiveError } from './errors.js';
import { computeTenantFingerprint, fingerprintDiff, fingerprintScopeSql } from './fingerprint.js';
import { activeJobResources } from './jobs.js';
import { assertPassphraseAttemptAllowed, recordPassphraseFailure } from './passphrase-limiter.js';
import {
  ARCHIVE_AUDIT_ENTITY_TYPE, CHILD_TABLES, CROSS_TENANT_COLUMNS, EXCLUDED_TENANT_ARCHIVE_TABLES, FILE_COLUMNS,
  getPortabilityPlan, scopeSql, type PortabilityPlan,
} from './plan.js';
import { applyArchiveSession, TENANT_LOCK_NAMESPACE, withArchiveConnection, xactLockTenantExclusive, type ArchiveClient } from './session.js';
import {
  isDeletedTenant, isTenantFenced, jobsInFlightFor, liftFence, markTenantDeleted, pruneDeletedTenants, raiseFence, tenantBusy,
} from './tenant-fence.js';

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Tables the delete never deletes from directly (identity: handled by its own statements, `users` never). */
const IDENTITY_SKIP = new Set(['tenants', 'users', 'user_tenant_access']);

export interface SafeDeleteInput {
  tenantId: string;
  confirmName: string;
  /** Resolved absolute path of the archive (resolveImportPath). */
  archivePath: string;
  archiveSha256: string;
  passphrase: string;
  closingPassword?: string;
}

export interface SafeDeleteCaller {
  userId: string;
  isSuperAdmin: boolean;
  /** The caller's session company (req.tenantId). */
  sessionTenantId: string;
  /** The caller's session chain (maintenance holder check). */
  sessionChainId?: string;
}

export interface SafeDeleteReceipt {
  tenantId: string;
  archiveId: string;
  archiveSha256: string;
  deletedAt: string;
  /** Rows deleted per table (tables with rows only). */
  deletedRows: Record<string, number>;
  accessRowsRemoved: number;
  /** Files that could not be removed yet (the sweep retries them). */
  filesPending: number;
}

/** One step of the delete plan, in execution order. */
export type DeleteStep =
  | { kind: 'null-deferred'; table: string; columns: string[] }
  | { kind: 'delete'; table: string };

export interface DeletePlan {
  /** Every table the delete reads, locks or deletes from, sorted by name (the lock order). */
  lockTables: string[];
  steps: DeleteStep[];
  /** Tables with a tenant_id column whose rows the plan deletes. */
  tenantTables: string[];
  /** CHILD_TABLES entries the plan deletes through their parent scope. */
  childTables: string[];
  /** Cross-tenant columns applied after the tenant rows: `table.column` -> action. */
  crossTenant: Array<{ table: string; column: string; action: 'set-null' | 'delete' }>;
}

/**
 * The table locks are taken with NOWAIT (never queued behind another
 * company's writer, never part of a deadlock): a busy table rolls the attempt
 * back and it is retried `lockAttempts` times, `lockRetryMs` apart, then 409
 * TENANT_BUSY {reason: 'locks'}. Mutable for tests.
 */
export const tenantDeleteLimits = { lockAttempts: 5, lockRetryMs: 200 };

/** Test hooks (MT18 shuffle, interrupted purge, crash after COMMIT). */
export const _deleteTestHooks: {
  /** Reorders tables whose order the dependency edges leave free (MT18). */
  shuffleTies?: (ready: string[]) => string[];
  /** Runs after each plan step; a throw interrupts the purge (the transaction rolls back). */
  afterStep?: (step: DeleteStep, index: number) => void | Promise<void>;
  /** Runs at the start of every lock attempt (M3 timing). */
  beforeLockAttempt?: (attempt: number) => void;
  /** Runs right after the COMMIT statement returned; a throw simulates an error reported after the commit applied. */
  afterCommitStatement?: () => void | Promise<void>;
  /** Runs after COMMIT, before the files are removed; a throw simulates a crash there. */
  afterCommit?: () => void | Promise<void>;
  /** Records the statement kinds in order (MT18: the scan runs after DELETE FROM tenants). */
  trace?: string[];
} = {};

export function deleteIncomplete(message: string, details: Record<string, unknown> = {}): AppError {
  return new AppError(500, `The company could not be deleted; nothing was changed. (${message})`, 'DELETE_INCOMPLETE', details);
}

/** Every BASE TABLE of the public schema with a `tenant_id` column (the catalog, not a list). */
export async function tenantIdTables(client: Pick<ArchiveClient, 'query'>): Promise<string[]> {
  const r = await client.query(`
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE'
    ORDER BY c.table_name`);
  const names = (r.rows as Array<{ table_name: string }>).map((x) => x.table_name);
  for (const n of names) if (!IDENT_RE.test(n)) throw deleteIncomplete('unexpected table name');
  return names;
}

/**
 * The delete plan for the live schema: `tenantTables` comes from the
 * catalog (every table with tenant_id), so a new tenant table is covered
 * without a list; its order comes from the portability plan's FK, CHILD_TABLES
 * and delete-side-effect edges (children first). Fails closed on a cycle.
 */
export function deletePlanFor(plan: PortabilityPlan, tenantTables: readonly string[]): DeletePlan {
  const cross: DeletePlan['crossTenant'] = [];
  const crossOnTenantId = new Set<string>();
  for (const [k, action] of Object.entries(CROSS_TENANT_COLUMNS)) {
    const [table, column] = k.split('.') as [string, string];
    if (column === 'tenant_id') crossOnTenantId.add(table);
    if (action === 'keep') continue;
    cross.push({ table, column, action });
  }
  const own = tenantTables.filter((t) => !IDENTITY_SKIP.has(t) && !crossOnTenantId.has(t));
  const children = Object.keys(CHILD_TABLES).filter((t) => plan.live.tables.has(t)).sort();
  const members = [...new Set([...own, ...children])].sort();
  const inSet = new Set(members);
  // Edges child -> parent: the child is deleted first.
  const deferred = plan.deferredFks.filter((f) => inSet.has(f.table) && inSet.has(f.refTable));
  const isDeferred = (table: string, refTable: string, columns: string[]) =>
    deferred.some((d) => d.table === table && d.refTable === refTable && d.columns.join(',') === columns.join(','));
  const edges: Array<{ child: string; parent: string }> = [];
  for (const f of plan.live.fks) {
    if (!inSet.has(f.table) || !inSet.has(f.refTable) || f.table === f.refTable) continue;
    if (isDeferred(f.table, f.refTable, f.columns)) continue;
    edges.push({ child: f.table, parent: f.refTable });
  }
  for (const [t, v] of Object.entries(CHILD_TABLES)) if (inSet.has(t) && inSet.has(v.parent)) edges.push({ child: t, parent: v.parent });
  // A delete-side-effect target (gl_version_stamps, change_feed) goes after its source.
  for (const e of plan.sideEffectEdges) if (inSet.has(e.source) && inSet.has(e.target)) edges.push({ child: e.source, parent: e.target });

  // Kahn's algorithm, children first: a table is ready once every table that references it is done.
  const pending = new Map<string, Set<string>>(members.map((m) => [m, new Set<string>()]));
  const refersTo = new Map<string, Set<string>>(members.map((m) => [m, new Set<string>()]));
  for (const e of edges) {
    if (e.child === e.parent) continue;
    pending.get(e.parent)!.add(e.child);
    refersTo.get(e.child)!.add(e.parent);
  }
  const order: string[] = [];
  const done = new Set<string>();
  let ready = members.filter((m) => pending.get(m)!.size === 0);
  while (ready.length > 0) {
    ready = _deleteTestHooks.shuffleTies ? _deleteTestHooks.shuffleTies([...ready]) : ready.sort();
    const next = ready.shift()!;
    order.push(next);
    done.add(next);
    for (const p of refersTo.get(next)!) {
      const w = pending.get(p)!;
      w.delete(next);
      if (w.size === 0 && !done.has(p) && !ready.includes(p)) ready.push(p);
    }
  }
  if (order.length !== members.length) {
    const cyclic = members.filter((m) => !done.has(m));
    throw deleteIncomplete('dependency cycle', { cyclic });
  }
  const steps: DeleteStep[] = [];
  for (const d of deferred) steps.push({ kind: 'null-deferred', table: d.table, columns: d.columns });
  for (const t of order) steps.push({ kind: 'delete', table: t });
  const lockTables = [...new Set([...members, ...cross.map((c) => c.table), 'user_tenant_access'])]
    .filter((t) => t !== 'users' && t !== 'tenants').sort();
  return { lockTables, steps, tenantTables: own, childTables: children, crossTenant: cross };
}

/** The scope predicate of a plan table ($1 = tenant id). */
export function scopeOf(plan: PortabilityPlan, table: string, alias: string): string {
  if (plan.live.tables.get(table)?.columns.some((c) => c.name === 'tenant_id')) return `${alias}."tenant_id" = $1`;
  return scopeSql(plan, table, alias);
}

export async function countOf(client: ArchiveClient, text: string, params: unknown[]): Promise<number> {
  const r = await client.query(text, params);
  return Number((r.rows[0] as { n: string | number }).n);
}

export function isLockFailure(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === '55P03' || code === '40P01';
}

// ── File marker ──────────────────────────────────────────────────────

export interface FileMarker {
  tenantId: string;
  /** Storage-provider keys (tenant-scoped provider). */
  keys: string[];
  /** Local files under UPLOAD_DIR (relative paths). */
  local: string[];
  /** `/uploads/logos/<name>` values, removed only when no remaining row uses them. */
  logos: string[];
  /** Delete client completely only: files outside the upload folder, with what a retry needs. */
  remote?: RemoteFiles;
}

function uploadDir(): string {
  return process.env['UPLOAD_DIR'] || '/data/uploads';
}

function markerDir(): string {
  return path.join(uploadDir(), '.tenant-deletes');
}

function markerPath(tenantId: string): string {
  return path.join(markerDir(), `${tenantId.toLowerCase()}.json`);
}

/** Resolves `rel` inside `root` lexically (the real-path check is realTarget's). */
function inside(root: string, rel: string): string | null {
  if (rel.includes('\0')) return null;
  const base = path.resolve(root);
  const full = path.resolve(base, rel.replace(/^[\\/]+/, ''));
  return full.startsWith(base + path.sep) ? full : null;
}

function samePathCase(p: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
}

/** `full` relative to `root` when it lies strictly inside it (case-insensitive where the file system is), else null. */
function relInside(root: string, full: string): string | null {
  const rel = path.relative(samePathCase(root), samePathCase(full));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/**
 * The removal target for `full` once symlinks and junctions are resolved: the
 * real path of its parent joined with its own name (the target itself is
 * never followed: a link is removed as a link). Null when the parent resolves
 * outside `allowed` (`allowed(relToRealUploadRoot)`), so no link anywhere on
 * the way can point a removal at another folder. 'gone' when nothing is there.
 */
function realTarget(full: string, allowed: (rel: string) => boolean): string | null | 'gone' {
  try {
    fs.lstatSync(full);
  } catch {
    return 'gone';
  }
  let realRoot: string;
  let parent: string;
  try {
    realRoot = fs.realpathSync.native(uploadDir());
    parent = fs.realpathSync.native(path.dirname(full));
  } catch {
    return null;
  }
  const target = path.join(parent, path.basename(full));
  const rel = relInside(realRoot, target);
  return rel !== null && allowed(rel) ? target : null;
}

/**
 * Removes a file, a link itself, or a folder walked by hand: every entry is
 * lstat'ed and a symlink or junction in it is removed as a link, never
 * entered (not left to fs.rm's platform behavior).
 */
function removeEntry(target: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    try {
      fs.unlinkSync(target);
    } catch {
      fs.rmdirSync(target); // a directory junction on Windows
    }
    return;
  }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(target)) removeEntry(path.join(target, name));
    fs.rmdirSync(target);
    return;
  }
  fs.rmSync(target, { force: true });
}

/**
 * Removes `full` when its real location is one of the company's own folders
 * (or, for a logo, the logos folder). Returns 'removed', 'gone', 'refused'
 * (it resolved elsewhere: left in place) or 'failed'.
 */
function removeOwned(full: string, allowed: (rel: string) => boolean): 'removed' | 'gone' | 'refused' | 'failed' {
  const target = realTarget(full, allowed);
  if (target === 'gone') return 'gone';
  if (target === null) return 'refused';
  try {
    removeEntry(target);
    return 'removed';
  } catch {
    return 'failed';
  }
}

/**
 * L1: true when the archive's real path lies in one of the company's own
 * folders, which the delete removes (the backup would go with the company).
 */
export function archiveInCompanyFolder(archivePath: string, tenantId: string): boolean {
  let realRoot: string;
  let real: string;
  try {
    realRoot = fs.realpathSync.native(uploadDir());
    real = fs.realpathSync.native(archivePath);
  } catch {
    return false;
  }
  const rel = relInside(realRoot, real);
  return rel !== null && isOwnedUploadPath(rel, tenantId);
}

export async function collectFiles(client: ArchiveClient, plan: PortabilityPlan, tenantId: string): Promise<FileMarker> {
  const marker: FileMarker = { tenantId, keys: [], local: [], logos: [] };
  for (const [k, rule] of Object.entries(FILE_COLUMNS)) {
    const [table, column] = k.split('.') as [string, string];
    const live = plan.live.tables.get(table);
    if (!live || !live.columns.some((c) => c.name === column)) continue;
    if (!live.columns.some((c) => c.name === 'tenant_id') && !CHILD_TABLES[table]) continue;
    const extra = rule.fallbackPathColumn && live.columns.some((c) => c.name === rule.fallbackPathColumn) ? `, a."${rule.fallbackPathColumn}" AS fb` : ', NULL AS fb';
    const r = await client.query(`SELECT a."${column}"::text AS v${extra} FROM "${table}" a WHERE ${scopeOf(plan, table, 'a')}`, [tenantId]);
    for (const row of r.rows as Array<{ v: string | null; fb: string | null }>) {
      switch (rule.resolver) {
        case 'provider-key': {
          let key = row.v;
          if (!key && row.fb && row.fb.startsWith('/uploads/')) key = row.fb.slice('/uploads/'.length);
          if (key && !/^https?:\/\//i.test(key)) marker.keys.push(key);
          break;
        }
        case 'upload-encrypted':
          if (row.v) marker.local.push(row.v);
          break;
        case 'upload-relative':
          if (row.v) marker.local.push(path.isAbsolute(row.v) ? path.relative(path.resolve(uploadDir()), path.resolve(row.v)) : row.v);
          break;
        case 'logo-url':
          if (row.v && row.v.startsWith('/uploads/logos/')) marker.logos.push(row.v);
          break;
        default:
          break;
      }
    }
  }
  marker.keys = [...new Set(marker.keys)].sort();
  marker.local = [...new Set(marker.local)].filter((p) => !p.startsWith('..')).sort();
  marker.logos = [...new Set(marker.logos)].sort();
  return marker;
}

export function writeMarker(marker: FileMarker): void {
  fs.mkdirSync(markerDir(), { recursive: true, mode: 0o700 });
  const tmp = `${markerPath(marker.tenantId)}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(marker), { mode: 0o600 });
  fs.renameSync(tmp, markerPath(marker.tenantId));
}

export function removeMarker(tenantId: string): void {
  try {
    fs.rmSync(markerPath(tenantId), { force: true });
  } catch { /* best effort */ }
}

/** Legacy storage layout `{domain}/{tenantId}/...` (storage-keys.ts). */
const LEGACY_DOMAINS = new Set(['attachments', 'reports', 'w9', 'receipts', 'documents', 'question-attachments']);

/**
 * True when `rel` (relative to UPLOAD_DIR) lies in one of the company's own
 * folders: `<id>/`, `signatures/<id>/`, `payroll/<id>/` or the legacy
 * `<domain>/<id>/`. A file anywhere else (another company's, a shared logo)
 * is never removed by a company delete, whatever a row of it says.
 */
export function isOwnedUploadPath(rel: string, tenantId: string): boolean {
  if (rel.includes('\0')) return false;
  const parts = path.posix.normalize(rel.replace(/\\/g, '/').replace(/^\/+/, '')).split('/');
  if (parts.some((p) => p === '..' || p === '')) return false;
  const id = tenantId.toLowerCase();
  if (parts.length >= 2 && parts[0]!.toLowerCase() === id) return true;
  if (parts.length >= 3 && (parts[0] === 'signatures' || parts[0] === 'payroll' || LEGACY_DOMAINS.has(parts[0]!)) && parts[1]!.toLowerCase() === id) return true;
  return false;
}

/** Logo columns (FILE_COLUMNS `logo-url`): a logo is removed only when none of them uses it any more. */
const LOGO_COLUMNS = Object.entries(FILE_COLUMNS).filter(([, r]) => r.resolver === 'logo-url').map(([k]) => k.split('.') as [string, string]);

async function logoInUse(logo: string): Promise<boolean> {
  for (const [table, column] of LOGO_COLUMNS) {
    if (!IDENT_RE.test(table) || !IDENT_RE.test(column)) return true;
    try {
      const r = await db.execute(sql`SELECT 1 FROM ${sql.identifier(table)} WHERE ${sql.identifier(column)} = ${logo} LIMIT 1`);
      if (r.rows.length > 0) return true;
    } catch {
      return true; // can't tell: keep the file
    }
  }
  return false;
}

/**
 * Removes the files of a deleted company; returns how many could not be removed (the sweep retries them).
 * `refused` collects the keys that lead out of the company's folders through a link: no provider may delete those.
 */
export async function removeFiles(marker: FileMarker, provider: StorageProvider | null, refused?: Set<string>): Promise<number> {
  let pending = 0;
  let skipped = 0;
  const root = uploadDir();
  const id = marker.tenantId.toLowerCase();
  const owned = (rel: string) => isOwnedUploadPath(rel, id);
  // Folder removal: the folder itself (or a link standing in for it) must be exactly one of the company's folders.
  const ownFolder = (rel: string) => {
    const parts = rel.split('/');
    return (parts.length === 1 && parts[0] === id) || (parts.length === 2 && parts[1] === id && (parts[0] === 'signatures' || parts[0] === 'payroll' || LEGACY_DOMAINS.has(parts[0]!)));
  };
  const tally = (r: 'removed' | 'gone' | 'refused' | 'failed') => {
    if (r === 'refused') skipped++;
    else if (r === 'failed') pending++;
  };
  for (const key of marker.keys) {
    if (!owned(key)) {
      skipped++;
      continue;
    }
    // A file on this disk is removed here, after the real-path check (never through a link out of the folder);
    // one that is not here is the provider's (a remote store), best effort.
    const local = inside(root, key);
    const r = local ? removeOwned(local, owned) : 'refused';
    tally(r);
    if (r === 'refused') refused?.add(key);
    // A remote copy (a remote store, or the local-fallback wrapper's remote side) goes too; never after a refusal:
    // a local provider would follow the link the real-path check refused.
    if ((r === 'gone' || r === 'removed') && provider) await provider.delete(key).catch(() => undefined);
  }
  for (const rel of marker.local) {
    if (!owned(rel)) {
      skipped++;
      continue;
    }
    const full = inside(root, rel);
    if (full) tally(removeOwned(full, owned));
  }
  for (const logo of marker.logos) {
    if (await logoInUse(logo)) continue;
    const name = logo.slice('/uploads/logos/'.length);
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith('.')) continue;
    const full = inside(path.join(root, 'logos'), name);
    if (full) tally(removeOwned(full, (rel) => rel.split('/').length === 2 && rel.startsWith('logos/')));
  }
  // The company's own folders, the legacy `<domain>/<id>/` ones included (never the archive folder: the
  // before-delete backup may be there).
  const dirs = [id, path.join('signatures', id), path.join('payroll', id), ...[...LEGACY_DOMAINS].sort().map((d) => path.join(d, id))];
  for (const dir of dirs) {
    const full = inside(root, dir);
    if (full) tally(removeOwned(full, ownFolder));
  }
  if (skipped > 0) console.warn(`[tenant-delete] tenant ${id}: ${skipped} file reference(s) outside the company's folders left in place`);
  return pending;
}

/** Deletes in progress in this process (the sweep leaves their markers alone). */
export const deletesRunning = new Set<string>();

/**
 * Boot and hourly sweep: finishes a delete that committed (no tenants row):
 * the deleted set, the straggler re-scan and the file and folder removal; and
 * drops the marker of one that rolled back (the tenants row is still there),
 * lifting a fence an undecided commit left up. A company being deleted by
 * this process right now is left alone. Also drops deleted-tenant ids whose
 * row exists again (a whole-database restore).
 */
export async function sweepTenantDeleteMarkers(): Promise<number> {
  await pruneDeletedTenants(async (t) => (await db.execute(sql`SELECT 1 FROM tenants WHERE id::text = ${t}`)).rows.length > 0)
    .catch(() => undefined);
  const dir = markerDir();
  if (!fs.existsSync(dir)) return 0;
  let handled = 0;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (name.endsWith('.tmp')) {
      try {
        if (Date.now() - fs.statSync(full).mtimeMs > 60 * 60 * 1000) fs.rmSync(full, { force: true });
      } catch { /* best effort */ }
      continue;
    }
    const m = /^([0-9a-f-]{36})\.json$/.exec(name);
    if (!m || !UUID_RE.test(m[1]!)) continue;
    const tenantId = m[1]!;
    // Being deleted right now: the delete removes its own files.
    if (deletesRunning.has(tenantId)) continue;
    let marker: FileMarker;
    try {
      marker = JSON.parse(fs.readFileSync(full, 'utf8')) as FileMarker;
    } catch {
      continue;
    }
    if (marker.tenantId?.toLowerCase() !== tenantId) continue;
    const exists = (await db.execute(sql`SELECT 1 FROM tenants WHERE id = ${tenantId}`)).rows.length > 0;
    if (exists) {
      removeMarker(tenantId);
      if (isTenantFenced(tenantId) && !isDeletedTenant(tenantId)) liftFence(tenantId);
      handled++;
      continue;
    }
    if (!isDeletedTenant(tenantId)) markTenantDeleted(tenantId);
    await removeStragglers(tenantId).catch(() => undefined);
    const files = { tenantId, keys: marker.keys ?? [], local: marker.local ?? [], logos: marker.logos ?? [] };
    if (marker.remote) {
      const refused = new Set<string>();
      const pending = await removeFiles(files, null, refused);
      let left = await removeRemoteFiles(tenantId, marker.remote, 10 * 60 * 1000, refused);
      if (left.length > 0 && remoteExpired(marker.remote)) {
        console.error(`[tenant-delete] tenant ${tenantId}: gave up on ${left.length} file(s) in ${marker.remote.provider} after ${REMOTE_RETRY_DAYS} days; they are still there`);
        left = [];
      }
      if (left.length > 0) writeMarker({ ...files, remote: { ...marker.remote, keys: left } });
      else if (pending > 0) writeMarker(files);
      else removeMarker(tenantId);
      handled++;
      continue;
    }
    const provider = await getProviderForTenant(tenantId).catch(() => null);
    const pending = await removeFiles(files, provider);
    if (pending === 0) removeMarker(tenantId);
    handled++;
  }
  return handled;
}

// ── The delete ───────────────────────────────────────────────────────

async function companyClosingHashes(tenantId: string): Promise<string[]> {
  const r = await db.execute(sql`SELECT closing_password_hash AS h FROM companies WHERE tenant_id = ${tenantId} AND closing_password_hash IS NOT NULL`);
  return (r.rows as Array<{ h: string }>).map((x) => x.h);
}

async function auditTenantFor(caller: SafeDeleteCaller, target: string): Promise<string | null> {
  const ws = await getWorkspaceTenantId();
  if (ws) return ws;
  const r = await db.execute(sql`SELECT tenant_id::text AS t FROM users WHERE id = ${caller.userId}`);
  const home = (r.rows[0] as { t: string } | undefined)?.t ?? null;
  return home && home.toLowerCase() !== target.toLowerCase() ? home : null;
}

/** The rule checks of step 1 that are read again under the locks. */
async function checkTargetRules(client: ArchiveClient, tenantId: string, confirmName: string, lockRow: boolean): Promise<void> {
  const t = await client.query(`SELECT name FROM tenants WHERE id = $1${lockRow ? ' FOR UPDATE' : ''}`, [tenantId]);
  const row = t.rows[0] as { name: string } | undefined;
  if (!row) throw AppError.notFound('Company not found');
  if (confirmName.trim() === '' || confirmName.trim() !== row.name.trim()) {
    throw new AppError(422, 'The name typed does not match the company name.', 'CONFIRM_NAME_MISMATCH');
  }
  if (await countOf(client, 'SELECT count(*)::int AS n FROM users WHERE tenant_id = $1', [tenantId]) > 0) {
    throw AppError.conflict('People sign in to this company directly; move them to another company first.', 'USERS_HOMED_IN_TENANT');
  }
  const others = await countOf(client, `
    SELECT count(*)::int AS n FROM tenants t
    WHERE t.id <> $1 AND t.is_workspace = false
      AND NOT EXISTS (SELECT 1 FROM tenant_archive_imports i WHERE i.tenant_id = t.id AND i.scratch)`, [tenantId]);
  if (others === 0) throw AppError.conflict('This is the only company. Create or restore another company before deleting it.', 'LAST_COMPANY');
  const running = await client.query(
    `SELECT id::text AS id, status FROM import_batches WHERE tenant_id = $1 AND status IN ('committing', 'undoing') ORDER BY created_at, id LIMIT 1`, [tenantId]);
  const batch = running.rows[0] as { id: string; status: string } | undefined;
  if (batch) {
    throw AppError.conflict('An import is running for this company. Try again when it has finished.', 'IMPORT_RUNNING', { batchId: batch.id, status: batch.status });
  }
}

function assertEligibleManifest(reader: ArchiveReader, tenantId: string, liveSchemaVersion: number): void {
  const m = reader.manifest;
  if (m.source.tenantId.toLowerCase() !== tenantId.toLowerCase()) {
    throw new ArchiveError('ARCHIVE_NOT_ELIGIBLE', 'This backup is of another company.', { reason: 'other-company' });
  }
  if (m.schema.version !== liveSchemaVersion) {
    throw new ArchiveError('ARCHIVE_STALE', 'This backup was made by another version of the engine. Make a new backup first.', { reason: 'schema' });
  }
  const o = m.options;
  const reasons: string[] = [];
  if (!o.includeAttachments) reasons.push('attachments-not-included');
  if (!o.includeAudit) reasons.push('audit-not-included');
  if (o.omitIntakeSettings) reasons.push('intake-settings-omitted');
  if (o.omitDocumentDrafts) reasons.push('document-drafts-omitted');
  if (o.transfer) reasons.push('transfer-file');
  if ((m.omitted ?? []).length > 0) reasons.push('rows-omitted');
  if (m.warnings.length > 0) reasons.push('export-warnings');
  if (reasons.length > 0) {
    // Warning codes only (the part before the first ':'), never their values.
    const warningCodes = [...new Set(m.warnings.map((w) => w.split(':')[0]!))].sort();
    throw new ArchiveError('ARCHIVE_NOT_ELIGIBLE', 'This backup does not hold everything in the company. Make a full backup first.', { reasons, warningCodes });
  }
}

/** The maintenance-hold rule: another session's hold refuses (step 1, and again under the locks). */
async function assertHoldAllows(caller: SafeDeleteCaller): Promise<void> {
  if (!isDesktop()) return;
  const hold = await currentHold();
  if (hold && hold.holderSession !== caller.sessionChainId) {
    throw new AppError(503, 'The books are being maintained on the host computer. Try again when it is done.', 'MAINTENANCE');
  }
}

function backupRunning(): ArchiveError {
  return new ArchiveError('TENANT_BUSY', 'A backup or restore of this company is running. Try again when it is done.');
}

/** The closing-date password against every hash (403 REQUIRED / INVALID). Never audits: see auditClosingFailure. */
async function checkClosingPassword(hashes: readonly string[], password: string | undefined): Promise<void> {
  if (hashes.length === 0) return;
  if (!password) throw AppError.forbidden('Enter the closing date password to delete this company.', 'CLOSING_PASSWORD_REQUIRED');
  for (const h of hashes) {
    if (!(await closingPasswordMatches(h, password))) throw AppError.forbidden('The closing date password is not correct.', 'CLOSING_PASSWORD_INVALID');
  }
}

/**
 * A wrong closing-date password, audited in the workspace (never in the
 * company: an audit row there would make the archive stale). Runs outside the
 * delete's transaction (audit_log is one of the tables it locks).
 */
async function auditClosingFailure(caller: SafeDeleteCaller, tenantId: string): Promise<void> {
  const auditTenant = await auditTenantFor(caller, tenantId);
  if (auditTenant) {
    await auditLog(auditTenant, 'update', 'closing_password_failed', tenantId, null, { context: 'tenant_delete', tenantId }, caller.userId);
  }
}

function codeOf(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

/** SHA-256 (hex) of an open file, read by position (the handle stays open). */
async function sha256Handle(handle: fs.promises.FileHandle): Promise<string> {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 20);
  let pos = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
    if (bytesRead === 0) break;
    hash.update(buf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return hash.digest('hex');
}

/** The archive held open from the hash to COMMIT (L1). */
interface HeldArchive {
  handle: fs.promises.FileHandle;
  stat: fs.BigIntStats;
}

/** True while the path still names the held file, unchanged (same file id, size and modification time). */
async function stillSameArchive(held: HeldArchive, archivePath: string): Promise<boolean> {
  // No `dev`: on Windows a handle's stat and a path's stat report different device numbers for the same file.
  const same = (a: fs.BigIntStats, b: fs.BigIntStats) => a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
  try {
    const now = await held.handle.stat({ bigint: true });
    const atPath = await fs.promises.stat(archivePath, { bigint: true });
    return same(held.stat, now) && same(held.stat, atPath);
  } catch {
    return false;
  }
}

function archiveChanged(): ArchiveError {
  return new ArchiveError('ARCHIVE_HASH_MISMATCH', 'The backup file is not the one that was made. Make a new backup first.');
}

/** After an error from COMMIT: true when the tenants row is gone (it committed), null when that can't be told. */
export async function tenantRowGone(tenantId: string): Promise<boolean | null> {
  try {
    return (await db.execute(sql`SELECT 1 FROM tenants WHERE id = ${tenantId}`)).rows.length === 0;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs the safe delete. The route has checked the session, the caller's
 * permission (owner of the company or super admin, never an agent), the LAN
 * host rule and the closing-password attempt limit; this function checks
 * everything else.
 */
export async function runSafeDelete(input: SafeDeleteInput, caller: SafeDeleteCaller): Promise<SafeDeleteReceipt> {
  const tenantId = input.tenantId.toLowerCase();
  if (!UUID_RE.test(tenantId)) throw AppError.notFound('Company not found');
  await assertNotWorkspace(tenantId);
  if (caller.sessionTenantId.toLowerCase() === tenantId) {
    throw AppError.conflict('Open another company (or none) before deleting this one.', 'SWITCH_TENANT_FIRST');
  }
  await assertHoldAllows(caller);
  await withArchiveConnection((c) => checkTargetRules(c, tenantId, input.confirmName, false));
  if (activeJobResources().has(tenantId)) throw backupRunning();
  // Closing-date password (U-15, Q-P02d): every company of it that has one.
  const hashes = await companyClosingHashes(tenantId);
  try {
    await checkClosingPassword(hashes, input.closingPassword);
  } catch (err) {
    if (codeOf(err) === 'CLOSING_PASSWORD_INVALID') await auditClosingFailure(caller, tenantId);
    throw err;
  }
  // L1: a backup the delete would remove with the company's folders is no backup.
  if (archiveInCompanyFolder(input.archivePath, tenantId)) {
    throw new ArchiveError('ARCHIVE_NOT_ELIGIBLE', 'This backup is saved in the company\'s own folder, which the delete removes. Save the backup somewhere else first.', { reasons: ['archive-in-company-folder'] });
  }
  assertPassphraseAttemptAllowed(caller.userId);
  // L1: one open handle from the hash to COMMIT; the path must keep naming that file, unchanged.
  const handle = await fs.promises.open(input.archivePath, 'r');
  try {
    const held: HeldArchive = { handle, stat: await handle.stat({ bigint: true }) };
    return await deleteAgainst(input, caller, tenantId, hashes, held);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function deleteAgainst(input: SafeDeleteInput, caller: SafeDeleteCaller, tenantId: string, hashes: readonly string[], held: HeldArchive): Promise<SafeDeleteReceipt> {
  // The archive: hash, passphrase, every part, manifest.
  const claimed = input.archiveSha256.toLowerCase();
  const { reader, sha } = await withScrubbedPassphrase(input.passphrase, async () => {
    let r: ArchiveReader;
    try {
      r = await ArchiveReader.open(input.archivePath, input.passphrase);
    } catch (err) {
      if (err instanceof ArchiveError && err.code === 'ARCHIVE_PASSPHRASE_INVALID') recordPassphraseFailure(caller.userId);
      throw err;
    }
    const [, fileSha] = await Promise.all([r.verifyAll(), sha256Handle(held.handle)]);
    return { reader: r, sha: fileSha.toLowerCase() };
  });
  // L6: a correct passphrase does not clear earlier failures (they leave the window on their own).
  if (sha !== claimed) throw archiveChanged();
  if (!(await stillSameArchive(held, input.archivePath))) throw archiveChanged();
  const schema = await readSchemaInfo();
  assertEligibleManifest(reader, tenantId, schema.version);
  const manifest = reader.manifest;
  const plan = await getPortabilityPlan();
  // Resolved before the rows go: the provider of a deleted company can't be looked up afterwards.
  const provider = await getProviderForTenant(tenantId).catch(() => null);
  const auditTenant = await auditTenantFor(caller, tenantId);

  // Registered before the fence goes up: the sweep must not settle this company's marker (or lift its fence) while
  // the fence drains.
  if (deletesRunning.has(tenantId)) throw tenantBusy();
  deletesRunning.add(tenantId);
  try {
    await raiseFence(tenantId);
    // An export may have started during the archive check: the fence stops new ones, this catches one under way.
    if (activeJobResources().has(tenantId)) {
      liftFence(tenantId);
      throw backupRunning();
    }
    return await purge({ input, caller, tenantId, hashes, held, plan, manifest, sha, provider, auditTenant });
  } finally {
    deletesRunning.delete(tenantId);
  }
}

interface PurgeContext {
  input: SafeDeleteInput;
  caller: SafeDeleteCaller;
  tenantId: string;
  hashes: readonly string[];
  held: HeldArchive;
  plan: PortabilityPlan;
  manifest: ArchiveReader['manifest'];
  sha: string;
  provider: StorageProvider | null;
  auditTenant: string | null;
}

async function purge(ctx: PurgeContext): Promise<SafeDeleteReceipt> {
  const { input, caller, tenantId, hashes, held, plan, manifest, sha, provider, auditTenant } = ctx;
  let commitSent = false;
  let committed = false;
  // Assigned inside the transaction callback (no narrowing to null here).
  let marker = null as FileMarker | null;
  const deletedRows: Record<string, number> = {};
  let accessRowsRemoved = 0;
  const deletedAt = new Date().toISOString();
  try {
    await withArchiveConnection(async (client) => {
      try {
        let dp: DeletePlan | null = null;
        for (let attempt = 1; dp === null; attempt++) {
          _deleteTestHooks.beforeLockAttempt?.(attempt);
          await client.query('BEGIN');
          await applyArchiveSession(client);
          // The record-stamp and change-feed triggers stay off: workstations reload once (epoch) instead.
          await client.query("SET LOCAL mybooks.desktop = 'off'");
          await client.query("SET LOCAL mybooks.share_audit_retention = 'on'");
          await client.query("SET LOCAL lock_timeout = '5s'");
          // One delete at a time on the install (the last-company rule), then the company's archive lock (an export
          // holds it shared) and its import locks (never waiting: a running commit or undo is IMPORT_RUNNING).
          await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [TENANT_LOCK_NAMESPACE, 'tenant-delete']);
          await xactLockTenantExclusive(client, tenantId);
          const companies = (await client.query('SELECT id::text AS id FROM companies WHERE tenant_id = $1', [tenantId])).rows as Array<{ id: string }>;
          for (const c of companies) {
            for (const k of [`import-batch:${c.id}`, `import-fence:${c.id}`]) {
              const ok = (await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok', [k])).rows[0] as { ok: boolean };
              if (!ok.ok) throw AppError.conflict('An import is running for this company. Try again when it has finished.', 'IMPORT_RUNNING', {});
            }
          }
          const candidate = deletePlanFor(plan, await tenantIdTables(client));
          // M3: the install-wide table locks never wait (a wait could deadlock another company's posting): all in one
          // statement with NOWAIT; a busy table rolls the attempt back and it is tried again shortly.
          try {
            await client.query(`LOCK TABLE ${candidate.lockTables.map((t) => `"${t}"`).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
            dp = candidate;
          } catch (err) {
            if (codeOf(err) !== '55P03') throw err;
            await client.query('ROLLBACK');
            if (attempt >= tenantDeleteLimits.lockAttempts) {
              throw AppError.conflict('The books are busy. Try again in a moment.', 'TENANT_BUSY', { reason: 'locks' });
            }
            await sleep(tenantDeleteLimits.lockRetryMs);
          }
        }
        _deleteTestHooks.trace?.push('locked');
        // L2: the rules of step 1 again, under the locks: the target, the hold, the jobs, the closing-date password.
        await checkTargetRules(client, tenantId, input.confirmName, true);
        await assertHoldAllows(caller);
        if (activeJobResources().has(tenantId) || jobsInFlightFor(tenantId) > 0) throw backupRunning();
        const lockedHashes = ((await client.query(
          'SELECT closing_password_hash AS h FROM companies WHERE tenant_id = $1 AND closing_password_hash IS NOT NULL', [tenantId],
        )).rows as Array<{ h: string }>).map((x) => x.h);
        if ([...lockedHashes].sort().join('\n') !== [...hashes].sort().join('\n')) {
          await checkClosingPassword(lockedHashes, input.closingPassword);
        }

        // The archive holds exactly what is deleted.
        const fp = await computeTenantFingerprint(client, plan, tenantId);
        const diff = fingerprintDiff(fp, manifest.fingerprint);
        if (diff.length > 0) {
          throw new ArchiveError('ARCHIVE_STALE', 'The company changed after this backup was made. Make a new backup first.', { reason: 'changed', tables: diff });
        }
        // Server-feature rows (a firm assignment, ...) are not in an archive (N6, R22).
        const serverFeatureTables: string[] = [];
        for (const [t, e] of Object.entries(EXCLUDED_TENANT_ARCHIVE_TABLES)) {
          if (e.category !== 'server-feature' || !plan.live.tables.has(t)) continue;
          if (!plan.live.tables.get(t)!.columns.some((c) => c.name === 'tenant_id') && !CHILD_TABLES[t]) continue;
          if (await countOf(client, `SELECT count(*)::int AS n FROM "${t}" a WHERE ${scopeOf(plan, t, 'a')}`, [tenantId]) > 0) serverFeatureTables.push(t);
        }
        if (serverFeatureTables.length > 0) {
          throw new ArchiveError('ARCHIVE_NOT_ELIGIBLE', 'This company has firm data a backup does not hold; ask the firm administrator to delete it.', { reasons: ['server-feature-rows'], serverFeatureTables: serverFeatureTables.sort() });
        }
        const archiveAuditRows = await countOf(client, 'SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND entity_type = $2', [tenantId, ARCHIVE_AUDIT_ENTITY_TYPE]);
        marker = await collectFiles(client, plan, tenantId);

        // Users guard (S-a): the people with access stay, and nobody else is touched.
        const accessUsers = (await client.query('SELECT DISTINCT user_id::text AS id FROM user_tenant_access WHERE tenant_id = $1', [tenantId])).rows as Array<{ id: string }>;
        const usersBefore = await countOf(client, 'SELECT count(*)::bigint AS n FROM users', []);

        // Parents of child tables, recorded for the completeness scan.
        await client.query('CREATE TEMP TABLE cl_delete_parents (tbl text NOT NULL, id text NOT NULL) ON COMMIT DROP');
        for (const parent of [...new Set(dp.childTables.map((c) => CHILD_TABLES[c]!.parent))].sort()) {
          await client.query(`INSERT INTO cl_delete_parents (tbl, id) SELECT $2, p."id"::text FROM "${parent}" p WHERE ${scopeOf(plan, parent, 'p')}`, [tenantId, parent]);
        }

        // The purge.
        let index = 0;
        for (const step of dp.steps) {
          if (step.kind === 'null-deferred') {
            const sets = step.columns.map((c) => `"${c}" = NULL`).join(', ');
            await client.query(`UPDATE "${step.table}" a SET ${sets} WHERE ${scopeOf(plan, step.table, 'a')}`, [tenantId]);
          } else {
            const r = await client.query(`DELETE FROM "${step.table}" a WHERE ${scopeOf(plan, step.table, 'a')}`, [tenantId]);
            const n = r.rowCount ?? 0;
            if (n > 0) deletedRows[step.table] = (deletedRows[step.table] ?? 0) + n;
          }
          await _deleteTestHooks.afterStep?.(step, index++);
        }
        for (const c of dp.crossTenant) {
          const r = c.action === 'set-null'
            ? await client.query(`UPDATE "${c.table}" SET "${c.column}" = NULL WHERE "${c.column}" = $1`, [tenantId])
            : await client.query(`DELETE FROM "${c.table}" WHERE "${c.column}" = $1`, [tenantId]);
          if (c.action === 'delete' && (r.rowCount ?? 0) > 0) deletedRows[c.table] = (deletedRows[c.table] ?? 0) + (r.rowCount ?? 0);
        }
        accessRowsRemoved = (await client.query('DELETE FROM user_tenant_access WHERE tenant_id = $1', [tenantId])).rowCount ?? 0;
        _deleteTestHooks.trace?.push('purged');

        // Every archived table lost exactly the rows the archive holds (the archive's own audit rows aside).
        const countDiffs: string[] = [];
        for (const t of plan.tables) {
          const expected = (fp.tables[t.name]?.rows ?? 0) + (t.name === 'audit_log' ? archiveAuditRows : 0);
          if ((deletedRows[t.name] ?? 0) !== expected) countDiffs.push(t.name);
        }
        if (countDiffs.length > 0) throw deleteIncomplete('row counts', { tables: countDiffs.sort() });

        const tr = await client.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
        if ((tr.rowCount ?? 0) !== 1) throw deleteIncomplete('tenant row');
        _deleteTestHooks.trace?.push('tenant-deleted');

        // Completeness, after the tenants row and its cascades.
        const leftovers: string[] = [];
        for (const t of await tenantIdTables(client)) {
          if (t === 'tenants') continue;
          if (CROSS_TENANT_COLUMNS[`${t}.tenant_id`] === 'keep') continue;
          if (await countOf(client, `SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id = $1`, [tenantId]) > 0) leftovers.push(t);
        }
        for (const c of dp.crossTenant) {
          if (await countOf(client, `SELECT count(*)::int AS n FROM "${c.table}" WHERE "${c.column}" = $1`, [tenantId]) > 0) leftovers.push(`${c.table}.${c.column}`);
        }
        for (const child of dp.childTables) {
          const v = CHILD_TABLES[child]!;
          const n = await countOf(client, `SELECT count(*)::int AS n FROM "${child}" c WHERE c."${v.column}"::text IN (SELECT id FROM cl_delete_parents WHERE tbl = $1)`, [v.parent]);
          if (n > 0) leftovers.push(child);
        }
        if (leftovers.length > 0) throw deleteIncomplete('rows left', { tables: leftovers.sort() });
        const usersAfter = await countOf(client, 'SELECT count(*)::bigint AS n FROM users', []);
        const stillThere = accessUsers.length === 0 ? 0
          : await countOf(client, 'SELECT count(*)::int AS n FROM users WHERE id::text = ANY($1::text[])', [accessUsers.map((u) => u.id)]);
        if (usersAfter !== usersBefore || stillThere !== accessUsers.length) throw deleteIncomplete('users changed');
        _deleteTestHooks.trace?.push('verified');

        // Audit (ids, the archive and counts only: no name, no amount), surviving the company.
        if (auditTenant) {
          await client.query(
            `INSERT INTO audit_log (tenant_id, user_id, action, entity_type, entity_id, after_data)
             VALUES ($1, $2, 'delete', 'tenant_delete', $3, $4::jsonb)`,
            [auditTenant, caller.userId, tenantId, JSON.stringify({
              tenantId, archiveId: manifest.archiveId, archiveSha256: sha, deletedRows, accessRowsRemoved,
              files: marker.keys.length + marker.local.length + marker.logos.length,
            })],
          );
        }
        // L1: the file hashed and verified is still the one at the path, unchanged.
        if (!(await stillSameArchive(held, input.archivePath))) throw archiveChanged();
        writeMarker(marker);
        commitSent = true;
        await client.query('COMMIT');
        await _deleteTestHooks.afterCommitStatement?.();
        committed = true;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    });
  } catch (err) {
    // M1: an error from (or after) COMMIT does not mean nothing changed: the tenants row tells, on a fresh connection.
    if (commitSent && !committed) {
      const gone = await tenantRowGone(tenantId);
      if (gone === true) {
        committed = true;
      } else if (gone === null) {
        // Undecided: the fence and the marker stay; the sweep finishes the delete (row gone) or drops the marker and
        // lifts the fence (row there).
        console.error(`[tenant-delete] tenant ${tenantId}: the commit could not be confirmed; the sweep will settle it`);
        throw new AppError(500, 'The delete could not be confirmed. It is finished or undone automatically; check the company list again in a few minutes.', 'DELETE_INCOMPLETE', { reason: 'commit-unknown' });
      }
    }
    if (!committed) {
      if (marker) removeMarker(tenantId);
      liftFence(tenantId);
      if (codeOf(err) === 'CLOSING_PASSWORD_INVALID') await auditClosingFailure(caller, tenantId);
      if (isLockFailure(err)) {
        throw AppError.conflict('The books are busy. Try again in a moment.', 'TENANT_BUSY', { reason: 'locks' });
      }
      if (err instanceof AppError) throw err;
      throw deleteIncomplete('unexpected');
    }
  }

  // Committed. From here nothing throws: the company is gone, and what is left the sweep finishes.
  markTenantDeleted(tenantId);
  console.log(`[tenant-delete] tenant ${tenantId} deleted: ${Object.values(deletedRows).reduce((a, b) => a + b, 0)} rows, archive ${manifest.archiveId}`);
  if (isDesktop()) {
    await db.execute(sql`UPDATE change_feed_state SET epoch = gen_random_uuid() WHERE id = 1`).catch(() => undefined);
  }
  await removeStragglers(tenantId).catch(() => undefined);
  const m = marker as FileMarker | null;
  let filesPending: number;
  try {
    await _deleteTestHooks.afterCommit?.();
    filesPending = m ? await removeFiles(m, provider) : 0;
  } catch {
    // Not one file was removed: the marker stays and the sweep removes them.
    filesPending = Math.max(1, m ? m.keys.length + m.local.length + m.logos.length : 0);
  }
  if (filesPending === 0) removeMarker(tenantId);
  return {
    tenantId,
    archiveId: manifest.archiveId,
    archiveSha256: sha,
    deletedAt,
    deletedRows,
    accessRowsRemoved,
    filesPending,
  };
}

/**
 * After COMMIT: a writer that queued behind the delete's locks (a separate
 * worker process on a server) may have committed rows with the dead tenant
 * id. They are orphans, not data: removed here, counted in the log.
 */
export async function removeStragglers(tenantId: string): Promise<number> {
  return withArchiveConnection(async (client) => {
    const exists = (await client.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId])).rows.length > 0;
    if (exists) return 0;
    let removed = 0;
    await client.query('BEGIN');
    try {
      await client.query("SET LOCAL mybooks.desktop = 'off'");
      await client.query("SET LOCAL mybooks.share_audit_retention = 'on'");
      for (const t of await tenantIdTables(client)) {
        if (IDENTITY_SKIP.has(t) && t !== 'user_tenant_access') continue;
        const action = CROSS_TENANT_COLUMNS[`${t}.tenant_id`];
        if (action === 'keep') continue;
        const r = action === 'set-null'
          ? await client.query(`UPDATE "${t}" SET tenant_id = NULL WHERE tenant_id = $1`, [tenantId])
          : await client.query(`DELETE FROM "${t}" WHERE tenant_id = $1`, [tenantId]);
        removed += r.rowCount ?? 0;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
    if (removed > 0) console.warn(`[tenant-delete] removed ${removed} row(s) written for deleted tenant ${tenantId} after the delete`);
    return removed;
  });
}

/** Scope of the fingerprint projection, re-exported for tests that count rows. */
export { fingerprintScopeSql };

/** The step-1 rule checks on a caller's connection (tests: LAST_COMPANY under a shadowed tenants table). */
export const _checkTargetRules = checkTargetRules;
