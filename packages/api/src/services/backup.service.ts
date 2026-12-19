// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { sql } from 'drizzle-orm';
import { db, type Tx } from '../db/index.js';
import { AppError } from '../utils/errors.js';
import { log } from '../utils/logger.js';
import { auditLog } from '../middleware/audit.js';
import { openPassphraseFile } from './portable-encryption.service.js';
import { getSetting, setSetting } from './admin.service.js';
import { decrypt as decryptField } from '../utils/encryption.js';
import type { StorageProvider } from './storage/storage-provider.interface.js';
import { tenantStorageKey } from './storage/storage-keys.js';
import { getProviderForTenant } from './storage/storage-provider.factory.js';
import { isPackageFormat, writeTenantPackage, writeTenantPackageMulti, MAX_PACKAGE_ENTRY_BYTES, type PackageAttachment } from './vmx-package.js';
import { openRestoreBundle } from './restore-bundle.js';
import { SystemDumpWriter } from './system-dump-codec.js';
import { EncryptedSpool, TextBlocks, backupTempPath, cursorRows, removeStaleBackupTemps, type ByteSink } from './backup-stream.js';
import { collectServerSettings } from './server-settings-copy.js';
import { groupIntoSets, newestSets, setNameOf } from './backup-sets.js';
import { getSystemBackupTablePlan } from './backup-table-plan.js';
import { FILE_EXPORT_REGISTRY, encodeFileEntryId, encodeUploadEntryId } from './backup-file-registry.js';
import {
  startBackupRun,
  finishBackupRun,
  updateRunRemote,
  recordLateUpload,
  lastWholeBackups,
  type BackupRunKind,
  type BackupRunTrigger,
  type DestinationResult,
} from './backup-run-log.service.js';

const BACKUP_DIR = process.env['BACKUP_DIR'] || '/data/backups';
const APP_VERSION = '0.3.0';

// An operator can cap the documents in one backup. By default only the disk
// limits them: documents left out of a backup are lost with the server. What
// does not fit is named in the manifest and the run is marked as partial.
const MAX_BACKUP_FILE_BYTES = Number(process.env['BACKUP_MAX_ATTACHMENT_BYTES']) || Infinity;
/** Left free for the database and everything else on the disk. */
const DISK_RESERVE_BYTES = 1024 * 1024 * 1024;

/** How many bytes of documents may go into a backup written to `dir`. */
async function fileBytesAllowed(dir: string): Promise<number> {
  try {
    const st = await fs.promises.statfs(dir);
    return Math.min(MAX_BACKUP_FILE_BYTES, Math.max(0, st.bavail * st.bsize - DISK_RESERVE_BYTES));
  } catch { return MAX_BACKUP_FILE_BYTES; }
}

/** The longest JSON text a restore can parse (V8's string limit). */
const MAX_JSON_DUMP_BYTES = 0x1fffffe8;

// Whitelist for backup filenames. Prevents path traversal via `../`,
// absolute paths, or shell metacharacters landing in `path.join`. Any
// filename passed to download/delete must match this regex exactly.
const BACKUP_FILENAME_RE = /^kis-books-backup-[A-Za-z0-9._-]+\.(kbk|vmb|vmx)$/;

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// ─── Local mirror (e.g. an external drive bind-mounted into the container) ──

/** The admin-configured extra local directory, or null when unset/invalid.
 *  Must be ABSOLUTE — a relative path would resolve against the process cwd,
 *  not the operator's mounted drive (silent no-mirror). */
async function getMirrorDir(): Promise<string | null> {
  try {
    const d = (await getSetting('backup_local_mirror_dir'))?.trim();
    if (!d || !path.isAbsolute(d)) return null;
    return d;
  } catch {
    return null;
  }
}

/** Outcome of one mirrorBackupFiles call, recorded on the run-log row. */
export interface MirrorResult {
  /** false when no (valid) mirror dir is configured — nothing attempted. */
  configured: boolean;
  copied: number;
  failed: number;
  /** First copy error, when any. */
  error?: string;
}

/**
 * Best-effort copy of freshly-written backup files to the mirror dir,
 * preserving each file's path RELATIVE to BACKUP_DIR (so `_system/x.vmx` →
 * `<mirror>/_system/x.vmx`). Never throws — a mirror failure (drive
 * unplugged, full) must not fail the backup itself; it's logged, and the
 * returned result lets the caller record it on the backup-run log.
 */
export async function mirrorBackupFiles(absolutePaths: string[]): Promise<MirrorResult> {
  const mirror = await getMirrorDir();
  if (!mirror) return { configured: false, copied: 0, failed: 0 };
  const result: MirrorResult = { configured: true, copied: 0, failed: 0 };
  for (const src of absolutePaths) {
    try {
      const rel = path.relative(BACKUP_DIR, src);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue; // outside BACKUP_DIR — skip
      const dest = path.join(mirror, rel);
      // Async copy — a multi-GB mirror to a slow external drive must NOT
      // block the single-threaded event loop and stall the whole API.
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.copyFile(src, dest);
      result.copied += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result.failed += 1;
      if (!result.error) result.error = msg;
      log.warn({ component: 'backup', event: 'mirror_copy_failed', src, message: msg });
    }
  }
  return result;
}

/** Map a mirror result to the run-log destination shape. */
function mirrorDestination(m: MirrorResult): DestinationResult {
  if (!m.configured) return { configured: false };
  return { configured: true, ok: m.failed === 0, copied: m.copied, failed: m.failed, ...(m.error ? { error: m.error } : {}) };
}

/** Map an uploadBackupToRemote result to the run-log destination shape.
 *  "No remote provider configured" is NOT a failure — it means the
 *  destination doesn't exist, so it must never downgrade a run. */
function remoteDestination(r: RemoteUploadResult): DestinationResult {
  if (r.success) return { configured: true, ok: true };
  if (r.error === 'No remote provider configured') return { configured: false };
  return { configured: true, ok: false, error: r.error ?? 'Unknown error', ...(r.skipped ? { skipped: r.skipped } : {}) };
}

/** Documents that did not make it into the backup: the run must not look like a full success. */
function filesDestination(c: BundleFileCounters): DestinationResult {
  if (c.skipped.length === 0) return { configured: true, ok: true, copied: c.bundledCount };
  const first = c.skipped[0]!;
  return {
    configured: true, ok: false, copied: c.bundledCount, failed: c.skipped.length,
    error: `${c.skipped.length} document(s) are not in this backup, e.g. ${first.table}: ${first.reason}`,
  };
}

// Legacy encrypt/decrypt for backward compatibility with old .kbk files
function legacyEncrypt(data: Buffer, key: string): Buffer {
  const iv = crypto.randomBytes(16);
  const keyHash = crypto.createHash('sha256').update(key).digest();
  const cipher = crypto.createCipheriv('aes-256-gcm', keyHash, iv);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]);
}

/**
 * Throw unless `fileName` matches the whitelist.
 */
function assertSafeFileName(fileName: string): void {
  if (!BACKUP_FILENAME_RE.test(fileName)) {
    throw AppError.badRequest('Invalid backup file name');
  }
  if (fileName !== path.basename(fileName)) {
    throw AppError.badRequest('Invalid backup file name');
  }
}

/**
 * Resolve the absolute path for a backup file and verify it stays
 * within the tenant's backup directory.
 */
function resolveBackupPath(tenantId: string, fileName: string): string {
  assertSafeFileName(fileName);
  const tenantDir = path.resolve(path.join(BACKUP_DIR, tenantId));
  const filePath = path.resolve(path.join(tenantDir, fileName));
  if (!filePath.startsWith(tenantDir + path.sep) && filePath !== tenantDir) {
    throw AppError.badRequest('Invalid backup file path');
  }
  return filePath;
}

/**
 * Run `fn` in a read-only transaction that sees the database as of one moment,
 * so every table of a backup agrees with the others even while people post.
 */
function inSnapshot<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

/** Write a passphrase-encrypted file; `filePath` only appears once it is complete. Returns its size. */
async function writeEncryptedFile(filePath: string, passphrase: string, write: (sink: ByteSink) => Promise<void>): Promise<number> {
  const tempPath = backupTempPath(path.dirname(filePath), path.basename(filePath));
  const out = await openPassphraseFile(tempPath, passphrase);
  try {
    await write(out.write);
    const size = await out.finish();
    await fs.promises.rename(tempPath, filePath);
    return size;
  } catch (err) {
    await out.abort();
    await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

// ─── Bundle file source ──────────────────────────────────────────

interface BundleFileCounters {
  skipped: Array<{ id: string; table: string; reason: string }>;
  bundledBytes: number;
  bundledCount: number;
}

/** The columns of a dumped row that locate its files. */
interface FileRef { row: Record<string, unknown>; tenantId: string | null }

/**
 * Remembers, as rows are dumped, only what is needed to find their files
 * afterwards (the rows themselves are not kept).
 */
class BundleFileRefs {
  private readonly byTable = new Map<string, FileRef[]>();
  // Parent hop for tables without tenant_id (portal_question_attachments).
  private readonly questionTenant = new Map<string, string>();

  /** `tenantId` is null for a row dumped outside any tenant's section. */
  add(table: string, row: Record<string, unknown>, tenantId: string | null): void {
    if (table === 'portal_questions' && tenantId) this.questionTenant.set(row['id'] as string, tenantId);
    const entry = FILE_EXPORT_REGISTRY.find((e) => e.table === table);
    if (!entry || (entry.tenantColumn && !tenantId)) return;
    const kept: Record<string, unknown> = { id: row['id'] };
    for (const c of entry.columns) kept[c] = row[c];
    if (entry.tenantVia) kept[entry.tenantVia.fkColumn] = row[entry.tenantVia.fkColumn];
    const list = this.byTable.get(table);
    if (list) list.push({ row: kept, tenantId });
    else this.byTable.set(table, [{ row: kept, tenantId }]);
  }

  of(entry: (typeof FILE_EXPORT_REGISTRY)[number]): FileRef[] {
    const refs = this.byTable.get(entry.table) ?? [];
    const via = entry.tenantVia;
    if (!via) return refs;
    return refs.map(({ row }) => ({ row, tenantId: this.questionTenant.get(row[via.fkColumn] as string) ?? null }));
  }
}

/**
 * Stream every file referenced by the dumped rows, across ALL registry
 * categories (attachments, extraction sources, portal receipts/Q&A files,
 * payroll import files, report PDFs) — one at a time, capped by total
 * bytes; skips recorded, never silent. attachments entries keep their
 * historical bare-id names so older restore code can still consume them;
 * other categories use `f:`-prefixed ids (see backup-file-registry.ts).
 */
async function* bundleFileSource(opts: {
  refs: BundleFileRefs;
  counters: BundleFileCounters;
  /**
   * Per-file ceiling, set ONLY for the single-package (.vmx) path whose
   * restore reads each entry whole. The multi-part DR path SEGMENTS
   * oversized files across parts and restores them fine, so it leaves this
   * undefined — capping there would silently drop large attachments the
   * prior release backed up successfully.
   */
  perEntryMaxBytes?: number;
  /** Where the backup is written; its free space limits the files. */
  outDir: string;
  /** Also take every file of the upload folder that no row names (system backups). */
  sweepUploads?: boolean;
}): AsyncGenerator<PackageAttachment> {
  const { refs, counters, perEntryMaxBytes } = opts;
  const maxBytes = await fileBytesAllowed(opts.outDir);
  const uploadDir = process.env['UPLOAD_DIR'] || '/data/uploads';
  const providerByTenant = new Map<string, StorageProvider>();
  const providerFor = async (tenantId: string): Promise<StorageProvider> => {
    let p = providerByTenant.get(tenantId);
    if (!p) {
      p = await getProviderForTenant(tenantId);
      providerByTenant.set(tenantId, p);
    }
    return p;
  };

  const readLocal = (p: string): Buffer | null => {
    const candidates = [p, path.join(uploadDir, p.replace(/^\/uploads\//, '')), path.join(uploadDir, p)];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) return fs.readFileSync(c);
      } catch { /* skip unreadable */ }
    }
    return null;
  };

  // Files already in the backup, as paths under the upload folder.
  const taken = new Set<string>();
  const take = (p: string | null) => {
    if (!p) return;
    const rel = path.isAbsolute(p) && !p.startsWith('/uploads/') ? path.relative(uploadDir, p) : p.replace(/^\/uploads\//, '');
    taken.add(rel.split(path.sep).join('/'));
  };

  for (const entry of FILE_EXPORT_REGISTRY) {
    for (const { row, tenantId } of refs.of(entry)) {
      const rowId = row['id'] as string;
      if (entry.table === 'attachments') {
        // Historical dual scheme: local file_path first, provider fallback.
        const fp = (row['file_path'] as string | null) || null;
        const storageKey = (row['storage_key'] as string | null) || null;
        if (!fp && !storageKey) continue; // metadata-only row
        let buf: Buffer | null = fp ? readLocal(fp) : null;
        if (!buf && storageKey && tenantId) {
          try {
            buf = await (await providerFor(tenantId)).download(storageKey);
          } catch (err) {
            counters.skipped.push({ id: rowId, table: entry.table, reason: `download failed: ${err instanceof Error ? err.message : String(err)}` });
          }
        }
        if (!buf) {
          counters.skipped.push({ id: rowId, table: entry.table, reason: 'file not found' });
          continue;
        }
        // Per-entry restore ceiling (single-package path only — multi-part
        // segments oversized files, so perEntryMaxBytes is left undefined
        // there). A file too large for a whole-entry restore is skipped and
        // recorded, never bundled into an unrestorable single-package .vmx.
        if (perEntryMaxBytes != null && buf.length > perEntryMaxBytes) {
          counters.skipped.push({ id: rowId, table: entry.table, reason: 'file exceeds per-entry restore limit' });
          continue;
        }
        if (counters.bundledBytes + buf.length > maxBytes) {
          counters.skipped.push({ id: rowId, table: entry.table, reason: 'no room left for it (disk space, or BACKUP_MAX_ATTACHMENT_BYTES)' });
          continue;
        }
        counters.bundledBytes += buf.length;
        counters.bundledCount += 1;
        take(fp);
        take(storageKey);
        yield { id: rowId, buffer: buf };
        continue;
      }

      for (const column of entry.columns) {
        const key = (row[column] as string | null) || null;
        if (!key) continue;
        const entryId = encodeFileEntryId(entry.table, rowId, column);
        let buf: Buffer | null = null;
        if (entry.source === 'localPath') {
          buf = readLocal(key);
          if (!buf) {
            counters.skipped.push({ id: entryId, table: entry.table, reason: 'file not found' });
            continue;
          }
        } else {
          if (!tenantId) {
            counters.skipped.push({ id: entryId, table: entry.table, reason: 'owning tenant not resolvable' });
            continue;
          }
          try {
            buf = await (await providerFor(tenantId)).download(key);
          } catch (err) {
            counters.skipped.push({ id: entryId, table: entry.table, reason: `download failed: ${err instanceof Error ? err.message : String(err)}` });
            continue;
          }
        }
        if (perEntryMaxBytes != null && buf.length > perEntryMaxBytes) {
          counters.skipped.push({ id: entryId, table: entry.table, reason: 'file exceeds per-entry restore limit' });
          continue;
        }
        if (counters.bundledBytes + buf.length > maxBytes) {
          counters.skipped.push({ id: entryId, table: entry.table, reason: 'no room left for it (disk space, or BACKUP_MAX_ATTACHMENT_BYTES)' });
          continue;
        }
        counters.bundledBytes += buf.length;
        counters.bundledCount += 1;
        take(key);
        yield { id: entryId, buffer: buf };
      }
    }
  }

  if (!opts.sweepUploads) return;
  for (const rel of listUploads(uploadDir)) {
    if (taken.has(rel)) continue;
    const id = encodeUploadEntryId(rel);
    let buf: Buffer;
    try {
      buf = await fs.promises.readFile(path.join(uploadDir, rel));
    } catch (err) {
      // Deleted since it was listed: nothing to back up.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') counters.skipped.push({ id, table: 'uploads', reason: `${rel}: ${err instanceof Error ? err.message : String(err)}` });
      continue;
    }
    if (counters.bundledBytes + buf.length > maxBytes) {
      counters.skipped.push({ id, table: 'uploads', reason: `${rel}: no room left for it (disk space, or BACKUP_MAX_ATTACHMENT_BYTES)` });
      continue;
    }
    counters.bundledBytes += buf.length;
    counters.bundledCount += 1;
    yield { id, buffer: buf };
  }
}

/** Every regular file under the upload folder. Names that start with a dot are working files (restores, caches). */
function* listUploads(root: string, rel = ''): Generator<string> {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) yield* listUploads(root, p);
    else if (e.isFile()) yield p;
  }
}

// ─── Local Backup Operations ─────────────────────────────────────

/**
 * Create a passphrase-encrypted per-tenant backup file (.vmb).
 *
 * Uses PBKDF2 + AES-256-GCM. The passphrase is not stored anywhere.
 */
export async function createBackup(
  tenantId: string,
  passphrase: string,
  options: { includeAttachments?: boolean; runTrigger?: BackupRunTrigger } = {},
  userId?: string,
): Promise<{ backupId: string; fileName: string; size: number; warning?: string }> {
  // Validate tenantId is a UUID
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
    throw AppError.badRequest('Invalid tenant id format');
  }

  // Run-log row: written at start, updated at completion — including the
  // failure path below. Log writers never throw (see backup-run-log).
  const runId = await startBackupRun({
    kind: 'tenant_backup',
    trigger: options.runTrigger ?? 'manual',
    tenantId,
  });
  try {
    return await createBackupInner(tenantId, passphrase, options, userId, runId);
  } catch (err) {
    await finishBackupRun(runId, {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

async function createBackupInner(
  tenantId: string,
  passphrase: string,
  options: { includeAttachments?: boolean; runTrigger?: BackupRunTrigger },
  userId: string | undefined,
  runId: string | null,
): Promise<{ backupId: string; fileName: string; size: number; warning?: string }> {
  const backupId = crypto.randomUUID();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(BACKUP_DIR, tenantId);
  ensureDir(dir);

  removeStaleBackupTemps(dir);

  const refs = new BundleFileRefs();
  let tableCount = 0;
  let totalRows = 0;

  // The dump's JSON text, straight from the database. The metadata comes last
  // because the counts are only known then; its checksum is the hash of the
  // text before it.
  const writeDump = async (sink: ByteSink): Promise<void> => {
    const out = new TextBlocks(async (chunk) => {
      if (out.bytes > MAX_JSON_DUMP_BYTES) {
        throw AppError.badRequest('This company has too much data for a company backup file. Ask an administrator to make a system backup instead.', 'BACKUP_TOO_LARGE');
      }
      await sink(chunk);
    });
    let txnCount = 0;
    await out.write('{"tables":{');
    await inSnapshot(async (tx) => {
      const tables = (await getSystemBackupTablePlan(tx)).tenantScoped;
      tableCount = tables.length;
      for (const [i, tableName] of tables.entries()) {
        await out.write(`${i ? ',' : ''}${JSON.stringify(tableName)}:[`);
        let rowCount = 0;
        for await (const batch of cursorRows(tx, sql`SELECT * FROM ${sql.identifier(tableName)} WHERE tenant_id = ${tenantId}`)) {
          for (const { row, json } of batch) {
            refs.add(tableName, row, tenantId);
            await out.write(rowCount++ ? `,${json}` : json);
          }
        }
        await out.write(']');
        totalRows += rowCount;
        if (tableName === 'transactions') txnCount = rowCount;
      }
    });
    await out.write('},"metadata":');
    await out.write(JSON.stringify({
      backup_type: 'tenant',
      version: '1.0.0',
      source_version: APP_VERSION,
      backupId,
      tenantId,
      created_at: new Date().toISOString(),
      encryption_method: 'passphrase_pbkdf2_aes256gcm',
      format: 'kis-books-backup-v3-portable',
      tableCount,
      rowCount: totalRows,
      transaction_count: txnCount,
      checksum: await out.checksum(),
    }) + '}');
    await out.flush();
  };

  // With attachments: a streamed .vmx package (rows + files). The
  // includeAttachments option used to be accepted and silently ignored —
  // tenant backups never carried a single file.
  if (options.includeAttachments) {
    const fileName = `kis-books-backup-${timestamp}.vmx`;
    assertSafeFileName(fileName);
    const filePath = path.join(dir, fileName);
    const counters: BundleFileCounters = { skipped: [], bundledBytes: 0, bundledCount: 0 };
    const result = await writeTenantPackage(
      filePath,
      passphrase,
      writeDump,
      bundleFileSource({ refs, counters, outDir: dir, perEntryMaxBytes: MAX_PACKAGE_ENTRY_BYTES - 1024 * 1024 }),
      {
        backup_type: 'tenant',
        source_version: APP_VERSION,
        created_at: new Date().toISOString(),
        includes_attachments: true,
      },
    );
    if (counters.skipped.length > 0) {
      console.warn(`[Backup] Tenant backup ${fileName}: bundled ${counters.bundledCount} file(s), skipped ${counters.skipped.length}.`);
    }

    uploadBackupFileToRemote(fileName, filePath, tenantId)
      .then((r) => updateRunRemote(runId, remoteDestination(r)))
      .catch((err) => {
        console.error('[Backup] Remote upload failed (non-fatal):', err.message);
      });
    const mirrorRes = await mirrorBackupFiles([filePath]);

    await auditLog(
      tenantId,
      'create',
      'backup',
      backupId,
      null,
      {
        fileName, size: result.size, tableCount, rowCount: totalRows,
        format: 'v3-portable-vmx', filesBundled: counters.bundledCount, filesSkipped: counters.skipped.length,
      },
      userId,
    );

    await finishBackupRun(runId, {
      status: 'success',
      sizeBytes: result.size,
      artifactName: fileName,
      destinations: { local: { configured: true, ok: true }, mirror: mirrorDestination(mirrorRes), files: filesDestination(counters) },
    });

    return {
      backupId,
      fileName,
      size: result.size,
      ...(counters.skipped.length > 0
        ? { warning: `${counters.skipped.length} document(s) could not be read and are not in this backup.` }
        : {}),
    };
  }

  const fileName = `kis-books-backup-${timestamp}.vmb`;
  assertSafeFileName(fileName);
  const filePath = path.join(dir, fileName);
  const size = await writeEncryptedFile(filePath, passphrase, writeDump);
  const mirrorRes = await mirrorBackupFiles([filePath]);

  // Upload to remote storage (fire-and-forget); the run-log row picks up
  // the result whenever it lands (success → no change, failure → partial).
  uploadBackupFileToRemote(fileName, filePath, tenantId)
    .then((r) => updateRunRemote(runId, remoteDestination(r)))
    .catch((err) => {
      console.error('[Backup] Remote upload failed (non-fatal):', err.message);
    });

  await auditLog(
    tenantId,
    'create',
    'backup',
    backupId,
    null,
    { fileName, size, tableCount, rowCount: totalRows, format: 'v3-portable' },
    userId,
  );

  await finishBackupRun(runId, {
    status: 'success',
    sizeBytes: size,
    artifactName: fileName,
    destinations: { local: { configured: true, ok: true }, mirror: mirrorDestination(mirrorRes) },
  });

  return { backupId, fileName, size };
}

/**
 * Create a full system backup (.vmb) — all tenants, users, and config.
 * For disaster recovery / cross-server restore.
 */
/** Per-part size budget for multi-part system backups. Defaults to 90 MB so
 *  every part clears the tightest common upload ceiling between an operator
 *  and an appliance (Cloudflare proxies request bodies up to 100 MB on most
 *  plans) with form-encoding headroom. Override via BACKUP_PART_MAX_MB. */
export function systemBackupPartMaxBytes(): number {
  const mb = Number(process.env['BACKUP_PART_MAX_MB'] || 90);
  return (Number.isFinite(mb) && mb >= 1 ? mb : 90) * 1024 * 1024;
}

export interface SystemBackupResult {
  backupId: string;
  /** First part's file name — kept for backward compatibility. */
  fileName: string;
  /** Total bytes across all parts. */
  size: number;
  partCount: number;
  files: Array<{ fileName: string; size: number; partIndex: number }>;
  /** Documents that could not be put into the backup. */
  filesSkipped?: number;
}

export async function createSystemBackup(
  passphrase: string,
  userId?: string,
  opts?: {
    includeAttachments?: boolean;
    partMaxBytes?: number;
    /** Run-log attribution: how this run was started (default manual). */
    runTrigger?: BackupRunTrigger;
    /** Run-log kind override — the DR-bundle route passes 'dr_bundle' so a
     *  one-click download is distinguishable from the nightly system run. */
    runKind?: BackupRunKind;
    /** A run row the caller already started. The background DR-bundle job
     *  starts its row first so the job id exists before the build begins. */
    runId?: string | null;
  },
): Promise<SystemBackupResult> {
  const kind: BackupRunKind = opts?.runKind ?? (opts?.includeAttachments ? 'system_backup' : 'db_backup');
  const runId = opts?.runId !== undefined
    ? opts.runId
    : await startBackupRun({ kind, trigger: opts?.runTrigger ?? 'manual' });
  try {
    return await createSystemBackupInner(passphrase, userId, opts, runId);
  } catch (err) {
    await finishBackupRun(runId, {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

async function createSystemBackupInner(
  passphrase: string,
  userId: string | undefined,
  opts: { includeAttachments?: boolean; partMaxBytes?: number } | undefined,
  runId: string | null,
): Promise<SystemBackupResult> {
  const backupId = crypto.randomUUID();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(BACKUP_DIR, '_system');
  ensureDir(dir);

  removeStaleBackupTemps(dir);

  // Phase C: capture installation-integrity files inside the backup so a
  // restore to a NEW server can cleanly branch on host-id mismatch (see
  // /restore/execute in setup.routes.ts). These files are dotfiles under
  // /data so they don't flow through the regular attachment path.
  //
  // /data/.sentinel is already AES-256-GCM encrypted with this server's
  // ENCRYPTION_KEY. We embed it raw; on restore, the receiving server
  // (which may have a different ENCRYPTION_KEY) treats the restored
  // sentinel as advisory metadata and generates a fresh one using its own
  // key. /data/.host-id is a plaintext UUID — comparing it to the new
  // server's host-id is the signal for cross-host detection.
  //
  // /data/.env.recovery is also embedded so operators don't lose their
  // Phase B recovery capability after a restore. The file is already
  // encrypted with the operator's recovery key (not the ENCRYPTION_KEY),
  // so it can be carried between servers safely — the new operator will
  // need to know the original recovery key to decrypt it, which matches
  // the existing threat model.
  const dataDir = process.env['DATA_DIR'] || '/data';
  const installationFiles: { sentinel: string | null; hostId: string | null; envRecovery: string | null; settings: Record<string, string> } = {
    sentinel: null,
    hostId: null,
    envRecovery: null,
    // What the operator typed into .env, to be shown on a new server.
    settings: collectServerSettings(),
  };
  try {
    const sp = path.join(dataDir, '.sentinel');
    if (fs.existsSync(sp)) installationFiles.sentinel = fs.readFileSync(sp).toString('base64');
  } catch { /* non-fatal */ }
  try {
    const hp = path.join(dataDir, '.host-id');
    if (fs.existsSync(hp)) installationFiles.hostId = fs.readFileSync(hp, 'utf8').trim();
  } catch { /* non-fatal */ }
  try {
    const rp = path.join(dataDir, '.env.recovery');
    if (fs.existsSync(rp)) installationFiles.envRecovery = fs.readFileSync(rp).toString('base64');
  } catch { /* non-fatal */ }

  if (opts?.includeAttachments) await makeRoomForBackup(dir);

  const refs = new BundleFileRefs();
  const counts = { tenants: 0, users: 0, transactions: 0 };
  let firstTenantId = 'system';

  // The whole database as NDJSON lines (system-dump-codec), straight from a
  // cursor per table:
  //   - tenants, users (hashed passwords preserved) and user_tenant_access;
  //   - every table without tenant_id, whole: system/global tables (Plaid, SMS,
  //     AI, firm integrations, OAuth grants, budget lines, …);
  //   - every table with a tenant_id, in ONE scan: each tenant's rows go to
  //     that tenant's section, and the tenant_id IS NULL rows of
  //     nullable-tenant tables (global bank rules, system payroll templates)
  //     to the global section.
  // Rows go in VERBATIM — including *_encrypted credential columns — because
  // the bundle itself is passphrase-encrypted (PBKDF2 + AES-256-GCM) and a DR
  // restore without provider credentials is not a restore. The old export
  // stripped anything matching api_key/secret/password and hardcoded a 2-table
  // list, which is exactly how Plaid/SMS/AI settings vanished from every
  // disaster recovery.
  const writeDump = async (sink: ByteSink): Promise<void> => {
    const out = new SystemDumpWriter(sink);
    await out.start(installationFiles);
    let globalTableCount = 0;
    let globalRowCount = 0;
    await inSnapshot(async (tx) => {
      const tenantIds: string[] = [];
      for await (const batch of cursorRows(tx, sql`SELECT * FROM tenants`)) {
        for (const { row, json } of batch) {
          tenantIds.push(row['id'] as string);
          await out.identityRow('tenants', json);
        }
      }
      counts.tenants = tenantIds.length;
      if (tenantIds[0]) firstTenantId = tenantIds[0];
      for await (const batch of cursorRows(tx, sql`SELECT * FROM users`)) {
        counts.users += batch.length;
        for (const { json } of batch) await out.identityRow('users', json);
      }
      for await (const batch of cursorRows(tx, sql`SELECT * FROM user_tenant_access`)) {
        for (const { json } of batch) await out.identityRow('uta', json);
      }

      const plan = await getSystemBackupTablePlan(tx);
      for (const table of plan.global) {
        globalTableCount += 1;
        await out.globalTable(table);
        for await (const batch of cursorRows(tx, sql`SELECT * FROM ${sql.identifier(table)}`)) {
          globalRowCount += batch.length;
          for (const { row, json } of batch) {
            refs.add(table, row, null);
            await out.globalRow(table, json);
          }
        }
      }
      const known = new Set(tenantIds);
      for (const table of plan.tenantScoped) {
        for (const id of tenantIds) await out.tenantTable(id, table);
        let nullRows = 0;
        for await (const batch of cursorRows(tx, sql`SELECT * FROM ${sql.identifier(table)}`)) {
          for (const { row, json } of batch) {
            const tenantId = row['tenant_id'] as string | null;
            if (tenantId === null) {
              nullRows += 1;
              await out.globalRow(table, json);
            } else if (!known.has(tenantId)) {
              // Its company is gone, or is being created right now. Kept all the same: a backup does not judge.
              nullRows += 1;
              await out.globalRow(table, json);
            } else {
              refs.add(table, row, tenantId);
              if (table === 'transactions') counts.transactions += 1;
              await out.tenantRow(tenantId, table, json);
            }
          }
        }
        if (nullRows > 0) {
          globalTableCount += 1;
          globalRowCount += nullRows;
        }
      }
    });
    await out.finish({
      backup_type: 'system',
      version: '1.0.0',
      source_version: APP_VERSION,
      backupId,
      created_at: new Date().toISOString(),
      encryption_method: 'passphrase_pbkdf2_aes256gcm',
      format: 'kis-books-system-v2',
      tenant_count: counts.tenants,
      user_count: counts.users,
      transaction_count: counts.transactions,
      global_table_count: globalTableCount,
      global_row_count: globalRowCount,
    });
  };

  // ─── Attachments-included path: a streamed, per-file-encrypted .vmx package
  // (ZIP) whose data.json.enc is the DB dump above and whose attachments/<id>
  // entries are the actual receipt/document files. This makes the system
  // backup genuinely restorable (rows + files) without base64-inflating every
  // blob into one JSON string. Files stream one at a time, capped by total
  // bytes; skips are recorded, never silent.
  if (opts?.includeAttachments) {
    const baseName = `kis-books-backup-${timestamp}`;
    const counters: BundleFileCounters = { skipped: [], bundledBytes: 0, bundledCount: 0 };

    // Multi-part write: every part is an independently-valid encrypted .vmx
    // bounded by the part budget, so (a) a disaster-recovery restore can
    // upload each part through proxies that cap request bodies, and (b) each
    // part is small enough to ship off-site — a host loss never strands the
    // only restorable copy just because the bundle grew past a size cap.
    const partMaxBytes = opts.partMaxBytes ?? systemBackupPartMaxBytes();
    // The dump goes to an encrypted temporary file first: a part names each
    // segment "k of n", so its size must be known before the first is written.
    const spool = await EncryptedSpool.create(backupTempPath(dir, `${baseName}.dump`));
    let multi: Awaited<ReturnType<typeof writeTenantPackageMulti>>;
    try {
      await writeDump(spool.write);
      multi = await writeTenantPackageMulti({
        outDir: dir,
        baseName,
        passphrase,
        backupId,
        // Payload comes from dataSpool (NDJSON); `data` is unused for it.
        data: null,
        dataSpool: spool,
        attachments: bundleFileSource({ refs, counters, outDir: dir, sweepUploads: true }),
        partMaxBytes,
        manifestMeta: {
          backup_type: 'system',
          source_version: APP_VERSION,
          created_at: new Date().toISOString(),
          tenant_count: counts.tenants,
          includes_attachments: true,
        },
      });
    } finally {
      await spool.dispose();
    }
    for (const f of multi.files) assertSafeFileName(f.fileName);
    const mirrorRes = await mirrorBackupFiles(multi.files.map((f) => f.path));

    if (counters.skipped.length > 0) {
      console.warn(`[Backup] System backup ${baseName}: bundled ${counters.bundledCount} file(s) (${counters.bundledBytes} bytes), skipped ${counters.skipped.length}:`, counters.skipped.slice(0, 10));
    }

    // Ship every part off-site.
    // Compute the GFS tiers ONCE so every part of this multi-part set shares
    // them — otherwise only the first part earns weekly/monthly/yearly and
    // GFS purges the siblings, leaving an unrestorable partial set.
    const partTiers = await tiersForNewBackup('_system');
    // Per-part upload results roll up into ONE remote destination record on
    // the run-log row: all parts uploaded → ok; any part failed → the run
    // is downgraded to partial with the first error surfaced.
    const partUploads: Array<Promise<DestinationResult>> = [];
    for (const f of multi.files) {
      partUploads.push(
        uploadBackupFileToRemote(f.fileName, f.path, '_system', partTiers)
          .then(remoteDestination)
          .catch((err) => {
            console.error(`[Backup] Remote upload of system backup part ${f.fileName} failed (non-fatal):`, err.message);
            return { configured: true, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies DestinationResult;
          }),
      );
    }
    void Promise.all(partUploads).then((results) => {
      if (results.length === 0) return;
      if (results.every((r) => !r.configured)) {
        return updateRunRemote(runId, { configured: false });
      }
      const failures = results.filter((r) => r.configured && r.ok === false);
      const uploaded = results.filter((r) => r.ok === true).length;
      return updateRunRemote(runId, {
        configured: true,
        ok: failures.length === 0,
        uploaded,
        partCount: results.length,
        ...(failures[0]?.error ? { error: failures[0].error } : {}),
        ...(failures.some((r) => r.skipped) ? { skipped: 'size_cap' } : {}),
      });
    }).catch(() => undefined);

      await auditLog(firstTenantId, 'create', 'system_backup', backupId, null, {
      fileName: multi.files[0]!.fileName, size: multi.totalSize, partCount: multi.partCount,
      files: multi.files.map((f) => f.fileName),
      tenantCount: counts.tenants, userCount: counts.users,
      transactionCount: counts.transactions,
      attachmentsBundled: counters.bundledCount, attachmentsSkipped: counters.skipped.length, attachmentBytes: counters.bundledBytes,
    }, userId);

    await finishBackupRun(runId, {
      status: 'success',
      sizeBytes: multi.totalSize,
      // Base name (no part suffix) — matches the verifier's unit naming so
      // its later proof lands on this run row.
      artifactName: `${baseName}.vmx`,
      destinations: {
        local: {
          configured: true,
          ok: true,
          partCount: multi.partCount,
          parts: multi.files.map((f) => ({ fileName: f.fileName, size: f.size })),
        },
        mirror: mirrorDestination(mirrorRes),
        files: filesDestination(counters),
      },
    });

    return {
      backupId,
      fileName: multi.files[0]!.fileName,
      filesSkipped: counters.skipped.length,
      size: multi.totalSize,
      partCount: multi.partCount,
      files: multi.files.map((f) => ({ fileName: f.fileName, size: f.size, partIndex: f.partIndex })),
    };
  }

  const fileName = `kis-books-backup-${timestamp}.vmb`;
  assertSafeFileName(fileName);
  const filePath = path.join(dir, fileName);
  // NDJSON (row-per-line), so a large DB-only backup never hits V8's 512 MiB
  // single-string cap on write or on restore-read.
  const size = await writeEncryptedFile(filePath, passphrase, writeDump);
  const mirrorRes = await mirrorBackupFiles([filePath]);

  // Upload system backup to remote storage (fire-and-forget; the result is
  // recorded on the run-log row whenever it lands).
  uploadBackupFileToRemote(fileName, filePath, '_system')
    .then((r) => updateRunRemote(runId, remoteDestination(r)))
    .catch((err) => {
      console.error('[Backup] Remote upload of system backup failed (non-fatal):', err.message);
    });

  await auditLog(
    firstTenantId,
    'create',
    'system_backup',
    backupId,
    null,
    {
      fileName,
      size,
      tenantCount: counts.tenants,
      userCount: counts.users,
      transactionCount: counts.transactions,
    },
    userId,
  );

  await finishBackupRun(runId, {
    status: 'success',
    sizeBytes: size,
    artifactName: fileName,
    destinations: { local: { configured: true, ok: true }, mirror: mirrorDestination(mirrorRes) },
  });

  return {
    backupId,
    fileName,
    size,
    partCount: 1,
    files: [{ fileName, size, partIndex: 1 }],
  };
}

export async function listBackups(tenantId: string) {
  const dir = path.join(BACKUP_DIR, tenantId);
  if (!fs.existsSync(dir)) return [];

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.kbk') || f.endsWith('.vmb') || f.endsWith('.vmx'))
    .sort()
    .reverse();
  return files.map((f) => {
    const stat = fs.statSync(path.join(dir, f));
    return {
      fileName: f,
      size: stat.size,
      createdAt: stat.mtime.toISOString(),
      format: f.endsWith('.vmx') ? 'portable-package' : f.endsWith('.vmb') ? 'portable' : 'legacy',
    };
  });
}

// Read a just-created system (_system) backup so the DR-bundle endpoint can
// stream it directly. System backups live outside the tenant dirs, so the
// tenant-scoped downloadBackup can't reach them.
export async function readSystemBackup(fileName: string): Promise<Buffer> {
  return fs.readFileSync(resolveSystemBackupPath(fileName));
}

// Validated absolute path to a system backup file, so callers can STREAM it
// (an attachments-included .vmx can be large — reading it fully into memory to
// send would risk OOM).
export function resolveSystemBackupPath(fileName: string): string {
  assertSafeFileName(fileName);
  const base = path.resolve(path.join(BACKUP_DIR, '_system'));
  const filePath = path.resolve(path.join(base, fileName));
  if (!filePath.startsWith(base + path.sep)) throw AppError.badRequest('Invalid backup file path');
  if (!fs.existsSync(filePath)) throw AppError.notFound('System backup file not found');
  return filePath;
}

export async function downloadBackup(tenantId: string, fileName: string, userId?: string): Promise<Buffer> {
  const filePath = resolveBackupPath(tenantId, fileName);
  if (!fs.existsSync(filePath)) throw AppError.notFound('Backup file not found');
  const buffer = fs.readFileSync(filePath);
  await auditLog(tenantId, 'update', 'backup_downloaded', null, null, { fileName, size: buffer.length }, userId);
  return buffer;
}

/** downloadBackup for streaming: the file's path and size instead of its bytes. */
export async function openBackupDownload(tenantId: string, fileName: string, userId?: string): Promise<{ filePath: string; size: number }> {
  const filePath = resolveBackupPath(tenantId, fileName);
  if (!fs.existsSync(filePath)) throw AppError.notFound('Backup file not found');
  const { size } = await fs.promises.stat(filePath);
  await auditLog(tenantId, 'update', 'backup_downloaded', null, null, { fileName, size }, userId);
  return { filePath, size };
}

export async function deleteBackup(tenantId: string, fileName: string, userId?: string) {
  const filePath = resolveBackupPath(tenantId, fileName);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  await auditLog(tenantId, 'delete', 'backup', null, { fileName }, null, userId);
}

async function firstBytes(filePath: string): Promise<Buffer> {
  const h = await fs.promises.open(filePath, 'r');
  try { return (await h.read(Buffer.alloc(4), 0, 4, 0)).buffer; } finally { await h.close(); }
}

/**
 * Validate and optionally restore a backup file.
 * Supports both passphrase-encrypted (new .vmb) and server-key encrypted (old .kbk) formats.
 */
export async function restoreFromBackup(
  tenantId: string,
  filePath: string,
  passphrase?: string,
  userId?: string,
): Promise<{
  success: boolean;
  validated: true;
  method: 'passphrase' | 'server_key';
  metadata: Record<string, unknown>;
  recommendation?: string;
  message: string;
}> {
  try {
    // Only the metadata block is read for validation; type it explicitly so
    // dot-access stays clean and no `any` leaks into the codebase.
    interface BackupMeta {
      format?: string; backup_type?: string; tenantId?: string; backupId?: string;
      created_at?: string; timestamp?: string; rowCount?: number; tableCount?: number;
      transaction_count?: number; tenant_count?: number; user_count?: number;
      source_version?: string; appVersion?: string;
    }
    if (isPackageFormat(await firstBytes(filePath)) && !passphrase) throw AppError.badRequest('Passphrase is required for .vmx packages');
    // The whole content is decrypted and read, so "validated" means it can be.
    const bundle = await openRestoreBundle([filePath], passphrase, path.join(process.env['UPLOAD_DIR'] || '/data/uploads', '.restore-tmp'));
    await bundle.dispose();
    const method = bundle.method;
    const metadata = bundle.metadata as BackupMeta;

    const validFormats = [
      'kis-books-backup-v1',
      'kis-books-backup-v2-tenant-scoped',
      'kis-books-backup-v3-portable',
      'kis-books-system-v1',
      'kis-books-system-v2',
    ];

    if (metadata.format && !validFormats.includes(metadata.format)) {
      throw AppError.badRequest('Incompatible backup format');
    }

    if (metadata.backup_type !== 'system' && metadata.tenantId && metadata.tenantId !== tenantId) {
      throw AppError.forbidden('Backup file belongs to a different tenant');
    }

    await auditLog(
      tenantId,
      'update',
      'backup_restore_validated',
      metadata.backupId || null,
      null,
      {
        timestamp: metadata.created_at || metadata.timestamp,
        rowCount: metadata.rowCount,
        tableCount: metadata.tableCount,
        format: metadata.format,
        encryptionMethod: method,
      },
      userId,
    );

    const recommendation = method === 'server_key'
      ? 'This backup uses the old server-key encryption format. We recommend creating a new backup with a passphrase for better portability.'
      : undefined;

    return {
      success: false,
      validated: true,
      method,
      metadata: {
        format: metadata.format,
        backup_type: metadata.backup_type,
        created_at: metadata.created_at || metadata.timestamp,
        source_version: metadata.source_version || metadata.appVersion,
        rowCount: metadata.rowCount,
        tableCount: metadata.tableCount,
        transaction_count: metadata.transaction_count,
        tenant_count: metadata.tenant_count,
        user_count: metadata.user_count,
      },
      recommendation,
      message:
        `Backup validated: ${metadata.created_at || metadata.timestamp} ` +
        `(${metadata.rowCount ?? '?'} rows across ${metadata.tableCount ?? '?'} tables). ` +
        `Encryption: ${method === 'passphrase' ? 'passphrase (portable)' : 'server-key (legacy)'}. ` +
        `Row restoration is not yet implemented — this endpoint only verifies file integrity. ` +
        `To actually restore data you must restore the database from an operator-level backup.`,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const msg = err instanceof Error ? err.message : 'Unknown error';
    if (msg.includes('Incorrect passphrase') || msg.includes('corrupted file')) {
      throw AppError.badRequest(msg);
    }
    throw AppError.badRequest('Invalid or corrupted backup file. ' + msg);
  }
}

// ─── Remote Storage Provider (system-level) ──────────────────────

async function getSystemRemoteProvider(): Promise<StorageProvider | null> {
  const provider = await getSetting('backup_remote_provider');
  if (!provider || provider === 'none') return null;

  const configStr = await getSetting('backup_remote_config');
  if (!configStr) return null;

  const config = JSON.parse(configStr) as Record<string, unknown>;

  switch (provider) {
    case 'dropbox': {
      const accessToken = config['access_token_encrypted'] ? decryptField(config['access_token_encrypted'] as string) : '';
      if (!accessToken) return null;
      const { DropboxProvider } = await import('./storage/dropbox.provider.js');
      return new DropboxProvider(accessToken, { root_folder: (config['root_folder'] as string) || '/Vibe MyBooks Backups' });
    }
    case 'google_drive': {
      const accessToken = config['access_token_encrypted'] ? decryptField(config['access_token_encrypted'] as string) : '';
      if (!accessToken) return null;
      const { GoogleDriveProvider } = await import('./storage/google-drive.provider.js');
      return new GoogleDriveProvider(accessToken, { folder_id: (config['folder_id'] as string) || 'root' });
    }
    case 'onedrive': {
      const accessToken = config['access_token_encrypted'] ? decryptField(config['access_token_encrypted'] as string) : '';
      if (!accessToken) return null;
      const { OneDriveProvider } = await import('./storage/onedrive.provider.js');
      return new OneDriveProvider(accessToken, { folder_id: (config['folder_id'] as string) || 'root', drive_id: (config['drive_id'] as string) || 'me' });
    }
    case 's3': {
      if (!config['bucket'] || !config['accessKeyId']) return null;
      const { S3Provider } = await import('./storage/s3.provider.js');
      return new S3Provider({
        bucket: config['bucket'] as string,
        region: config['region'] as string,
        endpoint: config['endpoint'] as string,
        accessKeyId: config['accessKeyId'] as string,
        secretAccessKey: config['secret_access_key_encrypted'] ? decryptField(config['secret_access_key_encrypted'] as string) : '',
        prefix: (config['prefix'] as string) || 'backups/',
      });
    }
    case 'b2': {
      if (!config['bucket'] || !config['keyId'] || !config['endpoint']) return null;
      const { B2Provider } = await import('./storage/b2.provider.js');
      return new B2Provider({
        bucket: config['bucket'] as string,
        endpoint: config['endpoint'] as string,
        keyId: config['keyId'] as string,
        applicationKey: config['application_key_encrypted'] ? decryptField(config['application_key_encrypted'] as string) : '',
        region: (config['region'] as string) || undefined,
        prefix: (config['prefix'] as string) || 'backups/',
      });
    }
    default:
      return null;
  }
}

// Exposed for tests — asserts provider construction (e.g. the 'b2'
// case) without any network calls. Not part of the public API.
export { getSystemRemoteProvider as __getSystemRemoteProviderForTests };

// ─── Remote Backup Manifest ──────────────────────────────────────

export interface BackupManifestEntry {
  key: string;
  fileName: string;
  size: number;
  uploadedAt: string;
  tenantId: string;
  tiers: string[];
}

async function getManifest(): Promise<BackupManifestEntry[]> {
  const raw = await getSetting('backup_remote_manifest');
  if (!raw) return [];
  // A damaged list must not read as empty: the next write would forget every backup in it.
  return JSON.parse(raw) as BackupManifestEntry[];
}

async function saveManifest(manifest: BackupManifestEntry[]): Promise<void> {
  await setSetting('backup_remote_manifest', JSON.stringify(manifest));
}

// The manifest is a single JSON value that uploads and purges read, change and
// write back, in the API and in the worker. One at a time in this process by
// the promise chain, and across processes by a Postgres lock.
let _manifestChain: Promise<unknown> = Promise.resolve();
function withManifestLock<T>(fn: () => Promise<T>): Promise<T> {
  const locked = () => db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('backup-remote-manifest')::bigint)`);
    return fn();
  });
  const run = _manifestChain.then(locked, locked);
  _manifestChain = run.then(() => undefined, () => undefined);
  return run;
}

/** Tiers a whole multi-part backup should share (computed once, from the
 *  current manifest, so every part gets the same daily/weekly/monthly/yearly
 *  retention and GFS keeps or purges the set as a unit). */
async function tiersForNewBackup(tenantId: string): Promise<string[]> {
  const manifest = await getManifest();
  return computeBackupTiers(new Date(), manifest.filter((e) => e.tenantId === tenantId));
}

// ─── GFS Tier Tagging ────────────────────────────────────────────

function computeBackupTiers(date: Date, existingManifest: BackupManifestEntry[]): string[] {
  const tiers: string[] = ['daily'];

  const dayOfWeek = date.getDay();
  const year = date.getFullYear();
  const month = date.getMonth();

  const isFirstThisWeek = dayOfWeek === 0 || !existingManifest.some((e) => {
    const d = new Date(e.uploadedAt);
    const diffDays = (date.getTime() - d.getTime()) / (1000 * 60 * 60 * 24);
    return diffDays < 7 && diffDays > 0 && e.tiers.includes('weekly');
  });
  if (isFirstThisWeek) tiers.push('weekly');

  const isFirstThisMonth = !existingManifest.some((e) => {
    const d = new Date(e.uploadedAt);
    return d.getFullYear() === year && d.getMonth() === month && e.tiers.includes('monthly');
  });
  if (isFirstThisMonth) tiers.push('monthly');

  const isFirstThisYear = !existingManifest.some((e) => {
    const d = new Date(e.uploadedAt);
    return d.getFullYear() === year && e.tiers.includes('yearly');
  });
  if (isFirstThisYear) tiers.push('yearly');

  return tiers;
}

// ─── Remote Backup Operations ────────────────────────────────────

export interface RemoteUploadResult { success: boolean; error?: string; skipped?: string }

/** Providers without streamed uploads take the whole file in memory. */
const BUFFERED_UPLOAD_MAX = 500 * 1024 * 1024;
const UPLOAD_ATTEMPTS = 4;
/** Pauses between attempts; a test sets them to 0. */
export const uploadRetry = { baseMs: 3000 };

/** Send one finished backup file off-site, look it up there, and only then record it. */
export async function uploadBackupToRemote(
  fileName: string, source: Buffer | { path: string }, tenantId: string,
  // When set, ALL parts of one backup share these tiers — computing tiers
  // per part would give only the first part the weekly/monthly/yearly tiers
  // and let GFS purge the sibling parts, breaking the multi-part set.
  sharedTiers?: string[],
): Promise<RemoteUploadResult> {
  const provider = await getSystemRemoteProvider();
  if (!provider) return { success: false, error: 'No remote provider configured' };

  try {
    const size = Buffer.isBuffer(source) ? source.length : (await fs.promises.stat(source.path)).size;
    if (!Buffer.isBuffer(source) && !provider.uploadFile && size > BUFFERED_UPLOAD_MAX) {
      return { success: false, skipped: 'size_cap', error: 'This file is too large for this storage service; it is kept on this server only' };
    }
    // Tenant-rooted key ('_system' for system backups). Old manifest
    // entries keep their legacy backups/{tenantId}/... keys — download,
    // delete, and GFS purge all operate on the key stored per entry.
    const key = tenantStorageKey(tenantId, 'backups', fileName);
    const meta = { fileName, mimeType: 'application/octet-stream', sizeBytes: size };
    const seen: string[] = [];
    for (let attempt = 1; ; attempt++) {
      try {
        if (Buffer.isBuffer(source)) await provider.upload(key, source, meta);
        else if (provider.uploadFile) await provider.uploadFile(key, source.path, meta);
        else await provider.upload(key, await fs.promises.readFile(source.path), meta);
        const there = provider.statObject ? await provider.statObject(key) : undefined;
        if (there === null) throw new Error('the storage service accepted the file but does not have it');
        if (there && there.sizeBytes !== size) throw new Error(`the stored file has ${there.sizeBytes} bytes instead of ${size}`);
        break;
      } catch (err) {
        seen.push(err instanceof Error ? err.message : String(err));
        // A refused upload often ends as a bare broken connection; report the attempt that said why.
        if (attempt >= UPLOAD_ATTEMPTS) throw new Error(seen.find((m) => !/UnknownError|ECONNRESET|EPIPE|socket hang up/.test(m)) ?? seen.at(-1));
        log.warn({ component: 'backup', event: 'remote_upload_retry', fileName, attempt, message: err instanceof Error ? err.message : String(err) });
        await new Promise((r) => setTimeout(r, uploadRetry.baseMs * 3 ** (attempt - 1)));
      }
    }

    // Atomic append (serialized): compute tiers under the lock against a
    // fresh manifest read unless the caller supplied shared tiers.
    const tiers = await withManifestLock(async () => {
      const manifest = (await getManifest()).filter((e) => e.key !== key);
      const t = sharedTiers ?? computeBackupTiers(new Date(), manifest.filter((e) => e.tenantId === tenantId));
      manifest.push({ key, fileName, size, uploadedAt: new Date().toISOString(), tenantId, tiers: t });
      await saveManifest(manifest);
      return t;
    });

    console.log(`[Backup] Remote upload OK: ${fileName} (tiers: ${tiers.join(', ')})`);
    return { success: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.error(`[Backup] Remote upload failed: ${msg}`);
    return { success: false, error: msg };
  }
}

// Off-site uploads of finished backup files run one at a time: a nightly run
// starts one per company and one per part.
let uploadChain: Promise<unknown> = Promise.resolve();
function uploadBackupFileToRemote(
  fileName: string, filePath: string, tenantId: string, sharedTiers?: string[],
): Promise<RemoteUploadResult> {
  const run = uploadChain.then(() => uploadBackupToRemote(fileName, { path: filePath }, tenantId, sharedTiers));
  uploadChain = run.catch(() => undefined);
  return run;
}

/** A file younger than this may still be on its way. */
const CATCH_UP_AFTER_MS = 15 * 60 * 1000;

/**
 * Make sure the newest backup of every company and of the system really is
 * off-site, and send it again if not: the upload may have failed, the process
 * may have been restarted in between, or the storage was set up later. Runs on
 * every scheduler tick.
 */
export async function catchUpRemoteBackups(now = Date.now()): Promise<{ uploaded: number; failed: number }> {
  const out = { uploaded: 0, failed: 0 };
  const provider = await getSystemRemoteProvider();
  if (!provider) return out;
  // The system backup is the one that rebuilds everything: it goes first.
  const folders = localBackupFolders(BACKUP_DIR).sort((a, b) => Number(b.name === '_system') - Number(a.name === '_system'));
  for (const folder of folders) {
    for (const set of newestSets(folder.sets)) {
      if (now - set.at < CATCH_UP_AFTER_MS) continue;
      const known = new Map((await getManifest()).filter((e) => e.tenantId === folder.name).map((e) => [e.fileName, e]));
      const missing: typeof set.files = [];
      for (const f of set.files) {
        const entry = known.get(f.name);
        // Asking costs one small request. An error is not an answer: only "not there" sends it again.
        const there = entry && provider.statObject ? await provider.statObject(entry.key).catch(() => undefined) : undefined;
        if (!entry || there === null || (there && there.sizeBytes !== fs.statSync(f.path).size)) missing.push(f);
      }
      if (missing.length === 0) continue;
      const tiers = set.files.map((f) => known.get(f.name)?.tiers).find((t) => t) ?? await tiersForNewBackup(folder.name);
      let last: RemoteUploadResult = { success: true };
      for (const f of missing) {
        const r = await uploadBackupFileToRemote(f.name, f.path, folder.name, tiers);
        if (r.success) out.uploaded += 1; else { out.failed += 1; last = r; break; }
      }
      await recordLateUpload(set.name, remoteDestination(last));
      // The storage does not take files now. The next tick tries again; the rest would only wait for the same answer.
      if (!last.success && !last.skipped) return out;
    }
  }
  return out;
}

export async function listRemoteBackups(): Promise<BackupManifestEntry[]> {
  return getManifest();
}

export async function downloadRemoteBackup(key: string): Promise<Buffer> {
  const provider = await getSystemRemoteProvider();
  if (!provider) throw AppError.badRequest('No remote provider configured');
  return provider.download(key);
}

export async function deleteRemoteBackup(key: string): Promise<void> {
  const provider = await getSystemRemoteProvider();
  if (!provider) throw AppError.badRequest('No remote provider configured');

  await provider.delete(key);

  // Mutate under the manifest lock against a fresh read so a concurrent
  // upload append (which also holds the lock) is not lost. See
  // purgeExpiredRemoteBackups for the same clobber hazard.
  await withManifestLock(async () => {
    const fresh = await getManifest();
    await saveManifest(fresh.filter((e) => e.key !== key));
  });
}

// ─── Local Backup Purge (N days) ─────────────────────────────────

interface LocalBackupFile { name: string; path: string; at: number }

/** The backup files under a folder, by company folder (`_system` for system backups), as sets. */
function localBackupFolders(baseDir: string): Array<{ name: string; sets: ReturnType<typeof groupIntoSets<LocalBackupFile>> }> {
  if (!fs.existsSync(baseDir)) return [];
  const out: ReturnType<typeof localBackupFolders> = [];
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const files: LocalBackupFile[] = [];
    for (const name of fs.readdirSync(path.join(baseDir, entry.name))) {
      if (!BACKUP_FILENAME_RE.test(name)) continue;
      const p = path.join(baseDir, entry.name, name);
      try { files.push({ name, path: p, at: fs.statSync(p).mtimeMs }); } catch { /* deleted meanwhile */ }
    }
    out.push({ name: entry.name, sets: groupIntoSets(files, (f) => f.name, (f) => f.at) });
  }
  return out;
}

/**
 * A full disk would push documents out of the next backup. Before that, the
 * oldest system backups go that are also in the off-site storage; nothing that
 * exists only here, and never the newest.
 */
async function makeRoomForBackup(dir: string): Promise<void> {
  try {
    const folder = localBackupFolders(BACKUP_DIR).find((f) => f.name === '_system');
    const last = folder && newestSets(folder.sets).find((s) => s.name.endsWith('.vmx'));
    if (!last) return;
    const sizeOf = (s: { files: LocalBackupFile[] }) => s.files.reduce((n, f) => n + fs.statSync(f.path).size, 0);
    const st = await fs.promises.statfs(dir);
    let missing = sizeOf(last) * 1.25 + DISK_RESERVE_BYTES - st.bavail * st.bsize;
    if (missing <= 0) return;
    const provider = await getSystemRemoteProvider();
    if (!provider?.statObject) return;
    const offsite = new Map((await getManifest()).filter((e) => e.tenantId === '_system').map((e) => [e.fileName, e]));
    const keep = new Set(newestSets(folder!.sets));
    const whole = await lastWholeBackups();
    for (const set of [...folder!.sets].sort((a, b) => a.at - b.at)) {
      if (missing <= 0) return;
      if (keep.has(set) || whole.has(set.name)) continue;
      let safe = set.complete;
      for (const f of set.files) {
        const e = offsite.get(f.name);
        safe &&= !!e && (await provider.statObject(e.key))?.sizeBytes === fs.statSync(f.path).size;
      }
      if (!safe) continue;
      const bytes = sizeOf(set);
      for (const f of set.files) fs.unlinkSync(f.path);
      missing -= bytes;
      log.warn({ component: 'backup', event: 'old_backup_removed_for_space', name: set.name, bytes });
    }
  } catch (err) {
    log.warn({ component: 'backup', event: 'make_room_failed', message: err instanceof Error ? err.message : String(err) });
  }
}

/** The newest complete full system backup, on this server or in the off-site storage. */
export async function newestSystemBackup(source: 'local' | 'offsite'): Promise<{ name: string; at: number; size: number; fetch: (dir: string) => Promise<string[]>; check: () => Promise<string | null> } | null> {
  if (source === 'local') {
    const folder = localBackupFolders(BACKUP_DIR).find((f) => f.name === '_system');
    const set = folder && newestSets(folder.sets).find((s) => s.name.endsWith('.vmx'));
    if (!set) return null;
    return { name: set.name, at: set.at, size: set.files.reduce((n, f) => n + fs.statSync(f.path).size, 0), fetch: async () => set.files.map((f) => f.path).sort(), check: async () => null };
  }
  const entries = (await getManifest()).filter((e) => e.tenantId === '_system');
  const set = newestSets(groupIntoSets(entries, (e) => e.fileName, (e) => new Date(e.uploadedAt).getTime())).find((s) => s.name.endsWith('.vmx'));
  if (!set) return null;
  return {
    name: set.name, at: set.at, size: set.files.reduce((n, e) => n + e.size, 0),
    // Our list says what was sent, the storage what is there now: someone may have emptied or changed the bucket.
    check: async () => {
      const provider = await getSystemRemoteProvider();
      if (!provider?.statObject) return null;
      for (const e of set.files) {
        const there = await provider.statObject(e.key);
        if (!there) return `${e.fileName} is no longer in the off-site storage`;
        if (there.sizeBytes !== e.size) return `${e.fileName} in the off-site storage is not the file that was sent`;
      }
      return null;
    },
    fetch: async (dir) => {
      const provider = await getSystemRemoteProvider();
      if (!provider) throw AppError.badRequest('No remote provider configured');
      const out: string[] = [];
      for (const e of set.files) {
        const to = path.join(dir, path.basename(e.fileName));
        if (provider.downloadToFile) await provider.downloadToFile(e.key, to, e.size);
        else await fs.promises.writeFile(to, await provider.download(e.key));
        out.push(to);
      }
      return out.sort();
    },
  };
}

function pruneBackupDir(baseDir: string, cutoff: number, whole: Set<string>): number {
  let deleted = 0;
  for (const folder of localBackupFolders(baseDir)) {
    const keep = new Set(newestSets(folder.sets));
    for (const set of folder.sets) {
      if (keep.has(set) || whole.has(set.name) || set.at >= cutoff) continue;
      for (const f of set.files) {
        try { fs.unlinkSync(f.path); deleted++; } catch { /* tried again next time */ }
      }
    }
  }
  return deleted;
}

export async function purgeExpiredLocalBackups(retentionDays: number): Promise<number> {
  if (retentionDays <= 0) return 0;
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  // Prune ONLY the app-owned BACKUP_DIR. The mirror directory is a
  // deliberately durable/archival copy (e.g. an external drive) and may
  // contain files the app didn't write — the app must never auto-delete it.
  // Retention on the drive is the operator's to manage.
  return pruneBackupDir(BACKUP_DIR, cutoff, await lastWholeBackups());
}

// ─── Remote Backup Purge (GFS) ──────────────────────────────────

export interface GfsRetentionConfig {
  dailyDays: number;
  weeklyWeeks: number;
  monthlyMonths: number;
  yearlyYears: number;
}

export async function purgeExpiredRemoteBackups(config: GfsRetentionConfig): Promise<number> {
  const manifest = await getManifest();
  if (manifest.length === 0) return 0;

  if (config.dailyDays === 0 && config.weeklyWeeks === 0 &&
      config.monthlyMonths === 0 && config.yearlyYears === 0) return 0;

  const now = new Date();
  const toDelete: BackupManifestEntry[] = [];
  const whole = await lastWholeBackups();
  const wanted = (entry: BackupManifestEntry): boolean => {
    const uploadDate = new Date(entry.uploadedAt);
    let shouldKeep = false;

    for (const tier of entry.tiers) {
      switch (tier) {
        case 'daily':
          if (config.dailyDays === 0) { shouldKeep = true; break; }
          if (diffDays(now, uploadDate) <= config.dailyDays) shouldKeep = true;
          break;
        case 'weekly':
          if (config.weeklyWeeks === 0) { shouldKeep = true; break; }
          if (diffDays(now, uploadDate) <= config.weeklyWeeks * 7) shouldKeep = true;
          break;
        case 'monthly':
          if (config.monthlyMonths === 0) { shouldKeep = true; break; }
          if (diffMonths(now, uploadDate) <= config.monthlyMonths) shouldKeep = true;
          break;
        case 'yearly':
          if (config.yearlyYears === 0) { shouldKeep = true; break; }
          if (diffYears(now, uploadDate) <= config.yearlyYears) shouldKeep = true;
          break;
      }
      if (shouldKeep) break;
    }

    return shouldKeep;
  };
  // By set: one part still wanted keeps them all. The newest stays in any case.
  for (const owner of new Set(manifest.map((e) => e.tenantId))) {
    const sets = groupIntoSets(manifest.filter((e) => e.tenantId === owner), (e) => e.fileName, (e) => new Date(e.uploadedAt).getTime());
    const newest = new Set(newestSets(sets));
    for (const set of sets) if (!newest.has(set) && !whole.has(set.name) && !set.files.some(wanted)) toDelete.push(...set.files);
  }

  const provider = await getSystemRemoteProvider();
  let deleted = 0;
  // Track keys we ACTUALLY deleted, not the keys we intended to delete.
  // A provider.delete() that throws (now that OneDrive/Drive surface non-2xx)
  // must leave the manifest entry intact — otherwise a backup that still
  // exists remotely is dropped from tracking and silently orphaned.
  const deletedKeys = new Set<string>();
  for (const entry of toDelete) {
    try {
      if (provider) await provider.delete(entry.key);
      deletedKeys.add(entry.key);
      deleted++;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      log.error({ component: 'backup', event: 'remote_purge_failed', key: entry.key, message: msg });
    }
  }

  if (deletedKeys.size > 0) {
    // Mutate under the same lock uploadBackupToRemote uses, against a FRESH
    // read — never the stale `manifest` snapshot taken before the (slow,
    // network) deletes above. Otherwise a fire-and-forget upload that appended
    // its entry while we were deleting would be clobbered by writing back the
    // pre-append snapshot, silently dropping a just-uploaded (multi-part) backup
    // from tracking.
    await withManifestLock(async () => {
      const fresh = await getManifest();
      await saveManifest(fresh.filter((e) => !deletedKeys.has(e.key)));
    });
  }

  return deleted;
}

function diffDays(a: Date, b: Date): number {
  return Math.floor((a.getTime() - b.getTime()) / (1000 * 60 * 60 * 24));
}

function diffMonths(a: Date, b: Date): number {
  return (a.getFullYear() - b.getFullYear()) * 12 + (a.getMonth() - b.getMonth());
}

function diffYears(a: Date, b: Date): number {
  return a.getFullYear() - b.getFullYear();
}
