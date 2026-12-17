// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Opens a backup of any kind for restoring: .vmb / .kbk (one encrypted file)
// and .vmx (a package, possibly in several parts). Everything is decrypted and
// proven intact before this returns, so a damaged file is refused before the
// database is touched.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backupTempPath } from './backup-stream.js';
import { decryptBackupFile } from './portable-encryption.service.js';
import { isPackageFormat, readTenantPackageMulti, type PackageAttachment } from './vmx-package.js';
import { DumpReader, RowSpool, type DumpHead } from './dump-reader.js';

export interface RestoreBundle extends DumpHead {
  rows: RowSpool;
  method: 'passphrase' | 'server_key';
  /** The files in the backup, or null for a backup of the database only. */
  attachments: (() => AsyncGenerator<PackageAttachment>) | null;
  /** The package's own description (readable without the passphrase), {} for other files. */
  manifest: Record<string, unknown>;
  dispose(): Promise<void>;
}

function startsAsPackage(filePath: string): boolean {
  const head = Buffer.alloc(4);
  const fd = fs.openSync(filePath, 'r');
  try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); }
  return isPackageFormat(head);
}

/** Refuse early when the disk cannot hold the temporary copy. */
function requireFreeSpace(dir: string, bytes: number): void {
  let free: number;
  try { const s = fs.statfsSync(dir); free = s.bavail * s.bsize; } catch { return; }
  if (free < bytes * 1.1) {
    const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;
    throw new Error(`Not enough free disk space to open this backup: it needs about ${gb(bytes * 1.1)} in ${dir} and ${gb(free)} is free.`);
  }
}

/** `workDir` holds one encrypted temporary file until dispose(). */
export async function openRestoreBundle(files: string[], passphrase: string | undefined, workDir: string): Promise<RestoreBundle> {
  if (files.length === 0) throw new Error('No backup files provided');
  fs.mkdirSync(workDir, { recursive: true });
  const rows = await RowSpool.create(backupTempPath(workDir, `kis-books-restore-${crypto.randomUUID()}`));
  try {
    const reader = new DumpReader(rows);
    const isPackage = startsAsPackage(files[0]!);
    if (!isPackage && files.length > 1) throw new Error('Multiple files provided but the first is not a multi-part backup');
    if (isPackage) {
      if (!passphrase) throw new Error('This backup is passphrase-encrypted. Please provide the passphrase.');
      const pkg = await readTenantPackageMulti(files, passphrase, { dataSink: reader.write });
      await reader.end();
      return { ...reader.head, rows, method: 'passphrase', attachments: () => pkg.attachments(), manifest: pkg.manifest, dispose: () => rows.dispose() };
    }
    requireFreeSpace(workDir, fs.statSync(files[0]!).size);
    const method = await decryptBackupFile(files[0]!, passphrase, reader.write);
    await reader.end();
    return { ...reader.head, rows, method, attachments: null, manifest: {}, dispose: () => rows.dispose() };
  } catch (err) {
    await rows.dispose();
    // The ZIP reader's own words for a file that was cut off.
    if (err instanceof Error && /FILE_ENDED|invalid signature|unexpected end of file/i.test(err.message)) {
      throw new Error('This backup file is incomplete or damaged (it was cut off). Copy or download it again, or choose another backup.', { cause: err });
    }
    throw err;
  }
}

/** The temporary copy of a running restore is encrypted with a key that only exists in memory; after a crash it is waste. */
export function removeRestoreTemps(workDir: string): void {
  try {
    for (const f of fs.readdirSync(workDir)) if (/^\.kis-books-restore-.*\.tmp$/.test(f)) fs.rmSync(path.join(workDir, f), { force: true });
  } catch { /* nothing there */ }
}
