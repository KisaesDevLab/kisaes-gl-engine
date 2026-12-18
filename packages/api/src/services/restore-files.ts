// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Puts a backup's files (receipts, documents, signatures, logos) back.
//
// Every file is first unpacked into UPLOAD_DIR/.restore-staged, BEFORE the
// restored rows are committed; after the commit that folder becomes
// .restore-pending and each file is delivered to where its row says it belongs
// and then removed. So a file is never only
// in the backup while the books already exist: a crash, storage keys that
// cannot be read yet, or cloud storage that is down leave it waiting, and
// delivery is tried again (after the recovery key is entered, and by the
// backup scheduler every hour).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { decodeFileEntryId, decodeUploadEntryId, encodeFileEntryId, FILE_EXPORT_REGISTRY, type FileRegistryEntry } from './backup-file-registry.js';
import { getProviderForTenant, invalidateProviderCache } from './storage/storage-provider.factory.js';
import type { PackageAttachment } from './vmx-package.js';

const uploadDir = () => path.resolve(process.env['UPLOAD_DIR'] || '/data/uploads');
const pendingDir = () => path.join(uploadDir(), '.restore-pending');
/** Where a restore unpacks to. Adopted only once the database holds the books, so no other process touches it before. */
const stagedDir = () => path.join(uploadDir(), '.restore-staged');
/** Files whose row is not in the database: kept, never deleted. */
const unmatchedDir = () => path.join(uploadDir(), '.restore-unmatched');

const nameOf = (id: string) => crypto.createHash('sha256').update(id).digest('hex').slice(0, 40);

export interface UnpackReport { unpacked: number; readErrors: number; sampleErrors: string[] }

export interface FileRestoreReport {
  /** By table (`uploads` for files no row names). */
  perTable: Record<string, { restored: number; failed: number }>;
  /** Files in the backup that could not be read (damaged). */
  readErrors: number;
  /** Files still waiting in .restore-pending. */
  waiting: number;
  /** Files whose row does not exist; kept in .restore-unmatched. */
  unknownEntries: number;
  sampleErrors: string[];
}

/** Forget files of an earlier attempt. Only when the database is empty: nothing can belong to it. */
export function discardPendingFiles(): void {
  for (const d of [stagedDir(), pendingDir()]) fs.rmSync(d, { recursive: true, force: true });
}

/** Unpack all files of a backup next to their destination, safely on disk before this returns. */
export async function unpackFiles(attachments: () => AsyncGenerator<PackageAttachment>): Promise<UnpackReport> {
  const report: UnpackReport = { unpacked: 0, readErrors: 0, sampleErrors: [] };
  const dir = stagedDir();
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const it = attachments()[Symbol.asyncIterator]();
  const bad = (msg: string) => { report.readErrors += 1; if (report.sampleErrors.length < 5) report.sampleErrors.push(msg); };
  for (;;) {
    let next: IteratorResult<PackageAttachment>;
    // A damaged file is reported and the rest still restored; a structural
    // fault ends the list (a generator that threw cannot go on).
    try { next = await it.next(); } catch (err) { bad(err instanceof Error ? err.message : String(err)); break; }
    if (next.done) break;
    const { id, buffer, error } = next.value;
    if (error) { bad(`${id}: ${error}`); continue; }
    const base = path.join(dir, nameOf(id));
    // Not caught: without disk space the restore must stop here, while the database is still empty.
    const h = await fs.promises.open(`${base}.bin`, 'w', 0o600);
    try { await h.writeFile(buffer); await h.sync(); } finally { await h.close(); }
    await fs.promises.writeFile(`${base}.id`, id, { mode: 0o600 });
    report.unpacked += 1;
  }
  return report;
}

interface Target { table: string; tenantId: string | null; local: string | null; key: string | null; fixPath?: () => Promise<void> }

/** A path inside the upload folder, or null. */
function inside(rel: string): string | null {
  const full = path.resolve(uploadDir(), rel);
  return full.startsWith(uploadDir() + path.sep) ? full : null;
}

async function rowTarget(entry: FileRegistryEntry, column: string | null, rowId: string): Promise<Target | null> {
  const t = sql.identifier(entry.table);
  const via = entry.tenantVia;
  const tenant = via
    ? sql`(SELECT p.tenant_id FROM ${sql.identifier(via.parentTable)} p WHERE p.id = r.${sql.identifier(via.fkColumn)})`
    : sql`r.tenant_id`;
  const value = column ? sql`r.${sql.identifier(column)}` : sql`COALESCE(NULLIF(r.storage_key, ''), r.file_path)`;
  const res = await db.execute(sql`SELECT ${tenant}::text AS tenant, ${value} AS value FROM ${t} r WHERE r.id = ${rowId}::uuid`);
  const row = res.rows[0] as { tenant: string | null; value: string | null } | undefined;
  if (!row?.value) return null;
  if (entry.source !== 'localPath') return { table: entry.table, tenantId: row.tenant, local: null, key: row.value.replace(/^\/uploads\//, '') };
  // Payroll files are recorded with the absolute path of the old server, signatures relative to the upload folder.
  const direct = path.isAbsolute(row.value) ? path.resolve(row.value) : inside(row.value);
  if (direct?.startsWith(uploadDir() + path.sep)) return { table: entry.table, tenantId: null, local: direct, key: null };
  const moved = path.join(uploadDir(), 'payroll', path.win32.basename(row.value));
  return {
    table: entry.table, tenantId: null, local: moved, key: null,
    fixPath: async () => { await db.execute(sql`UPDATE ${t} SET ${sql.identifier(column!)} = ${moved} WHERE id = ${rowId}::uuid`); },
  };
}

async function targetOf(id: string): Promise<Target | null> {
  const rel = decodeUploadEntryId(id);
  if (rel) return { table: 'uploads', tenantId: null, local: inside(rel), key: null };
  const f = decodeFileEntryId(id);
  const entry = FILE_EXPORT_REGISTRY.find((e) => e.table === (f?.table ?? 'attachments'));
  if (!entry || (f && !entry.columns.includes(f.column))) return null;
  const rowId = f?.rowId ?? id;
  if (!/^[0-9a-f-]{36}$/i.test(rowId)) return null;
  return rowTarget(entry, f?.column ?? null, rowId);
}

/** Copy into place under a temporary name, so a half-written file never has the real name. */
async function placeLocally(from: string, to: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  const tmp = `${to}.${crypto.randomBytes(4).toString('hex')}.restore-tmp`;
  await fs.promises.copyFile(from, tmp);
  const h = await fs.promises.open(tmp, 'r+');
  try { await h.sync(); } finally { await h.close(); }
  await fs.promises.rename(tmp, to);
}

let running: Promise<unknown> | null = null;

/**
 * Deliver every waiting file. Safe to run again at any time; a call during a
 * run starts after it. `localOnly`: just the files that live on this server.
 * Signature images must be in place before stored keys are re-encrypted (they
 * are encrypted too), and documents in cloud storage can only go after it.
 */
export function deliverPendingFiles(opts: { localOnly?: boolean } = {}): Promise<FileRestoreReport> {
  const next = (running ?? Promise.resolve()).catch(() => undefined).then(() => deliver(opts.localOnly ?? false));
  running = next;
  return next;
}

/** How many files still wait for delivery. */
export function pendingFileCount(): number {
  return [stagedDir(), pendingDir()].reduce((n, d) => {
    try { return n + fs.readdirSync(d).filter((f) => f.endsWith('.id')).length; } catch { return n; }
  }, 0);
}

/** Take over what a restore unpacked, once its rows are committed (also when it died right after the commit). */
async function adoptStaged(): Promise<void> {
  if (!fs.existsSync(stagedDir())) return;
  const books = await db.execute(sql`SELECT 1 FROM tenants LIMIT 1`);
  if (books.rows.length === 0) return; // the restore is still running, or failed and will be run again
  await fs.promises.mkdir(pendingDir(), { recursive: true, mode: 0o700 });
  // The .id last: a file is only seen once its bytes are there.
  const files = (await fs.promises.readdir(stagedDir())).sort((a, b) => Number(a.endsWith('.id')) - Number(b.endsWith('.id')));
  for (const f of files) await fs.promises.rename(path.join(stagedDir(), f), path.join(pendingDir(), f)).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err; });
  await fs.promises.rm(stagedDir(), { recursive: true, force: true });
}

async function deliver(localOnly: boolean): Promise<FileRestoreReport> {
  const report: FileRestoreReport = { perTable: {}, readErrors: 0, waiting: 0, unknownEntries: 0, sampleErrors: [] };
  await adoptStaged();
  const dir = pendingDir();
  let names: string[];
  try { names = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.id')); } catch { return report; }
  const cleared = new Set<string>();
  for (const name of names) {
    const idFile = path.join(dir, name);
    const bin = idFile.replace(/\.id$/, '.bin');
    let id: string;
    try { id = await fs.promises.readFile(idFile, 'utf8'); } catch { continue; } // another process delivered it
    let table = 'uploads';
    try {
      const target = await targetOf(id);
      if (!target || (target.local === null && !target.tenantId)) {
        await fs.promises.mkdir(unmatchedDir(), { recursive: true, mode: 0o700 });
        for (const f of [bin, idFile]) await fs.promises.rename(f, path.join(unmatchedDir(), path.basename(f)));
        report.unknownEntries += 1;
        continue;
      }
      if (localOnly && !target.local) continue;
      table = target.table;
      if (target.local) {
        await placeLocally(bin, target.local);
        await target.fixPath?.();
      } else {
        // The settings were just restored or re-encrypted: do not use what was cached before.
        if (!cleared.has(target.tenantId!)) { invalidateProviderCache(target.tenantId!); cleared.add(target.tenantId!); }
        const buffer = await fs.promises.readFile(bin);
        const provider = await getProviderForTenant(target.tenantId!);
        await provider.upload(target.key!, buffer, {
          fileName: path.posix.basename(target.key!) || id,
          mimeType: 'application/octet-stream',
          sizeBytes: buffer.length,
        });
      }
      await fs.promises.rm(idFile, { force: true });
      await fs.promises.rm(bin, { force: true });
      (report.perTable[table] ??= { restored: 0, failed: 0 }).restored += 1;
    } catch (err) {
      (report.perTable[table] ??= { restored: 0, failed: 0 }).failed += 1;
      if (report.sampleErrors.length < 5) report.sampleErrors.push(`${table}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  report.waiting = pendingFileCount();
  if (report.waiting === 0) await fs.promises.rm(dir, { recursive: true, force: true });
  return report;
}

export interface MissingFiles {
  /** Files the books name that are neither restored nor found in storage, by table. */
  perTable: Record<string, number>;
  total: number;
  /** Not looked up (time limit). */
  unchecked: number;
  samples: string[];
}

/**
 * Look for every file the books name. A backup without files (database only),
 * or one that had to skip some, restores rows whose documents do not open;
 * this says so instead of leaving it to be found out later.
 */
export async function findMissingFiles(limitMs = 120_000): Promise<MissingFiles> {
  const out: MissingFiles = { perTable: {}, total: 0, unchecked: 0, samples: [] };
  const deadline = Date.now() + limitMs;
  const exists = async (t: Target): Promise<boolean> => {
    if (t.local) return fs.existsSync(t.local);
    const local = inside(t.key!);
    if (local && fs.existsSync(local)) return true;
    return (await getProviderForTenant(t.tenantId!)).exists(t.key!);
  };
  for (const entry of FILE_EXPORT_REGISTRY) {
    const columns: Array<string | null> = entry.table === 'attachments' ? [null] : entry.columns;
    for (const column of columns) {
      const filled = column ? sql`${sql.identifier(column)} IS NOT NULL AND ${sql.identifier(column)} <> ''` : sql`COALESCE(NULLIF(storage_key, ''), file_path) IS NOT NULL`;
      const ids = (await db.execute(sql`SELECT id::text AS id FROM ${sql.identifier(entry.table)} WHERE ${filled}`)).rows as Array<{ id: string }>;
      const look = async ({ id }: { id: string }) => {
        if (Date.now() > deadline) { out.unchecked += 1; return; }
        const t = await rowTarget(entry, column, id);
        if (!t || (t.key && /^https?:/i.test(t.key))) return;
        let there = false;
        try { there = await exists(t); } catch { /* storage not reachable: not there, as far as anyone can tell */ }
        if (there) return;
        out.perTable[entry.table] = (out.perTable[entry.table] ?? 0) + 1;
        out.total += 1;
        if (out.samples.length < 10) out.samples.push(encodeFileEntryId(entry.table, id, column ?? 'storage_key'));
      };
      for (let i = 0; i < ids.length; i += 16) await Promise.all(ids.slice(i, i + 16).map(look));
    }
  }
  return out;
}
