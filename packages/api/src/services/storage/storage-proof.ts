// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import crypto from 'node:crypto';
import type { StorageProvider } from './storage-provider.interface.js';

export interface StorageProof { status: 'healthy' | 'error'; latencyMs: number; error?: string; warning?: string }

const why = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Show that backups can be kept in this storage and brought back: write a small
 * file, find it in the list (a new server finds the backups that way), read it
 * and delete it. That the bucket answers is not enough: a key may only read, or
 * may not list.
 */
export async function proveStorage(provider: StorageProvider, folder: string): Promise<StorageProof> {
  const start = Date.now();
  const done = (r: Omit<StorageProof, 'latencyMs'>): StorageProof => ({ ...r, latencyMs: Date.now() - start });
  const data = crypto.randomBytes(64);
  // Always the same name, so a storage that keeps everything keeps one file.
  const dir = `${folder}/write-test`;
  let key = `${dir}/write-test.txt`;
  try {
    key = (await provider.upload(key, data, { fileName: 'write-test.txt', mimeType: 'text/plain', sizeBytes: data.length })).key;
  } catch (err) { return done({ status: 'error', error: `Files cannot be written there: ${why(err)}` }); }
  try {
    if (!(await provider.download(key)).equals(data)) return done({ status: 'error', error: 'A file came back changed' });
  } catch (err) { return done({ status: 'error', error: `Files can be written there, but not read back: ${why(err)}` }); }
  const lister = provider as StorageProvider & { listObjects?: (prefix: string) => Promise<Array<{ key: string }>> };
  if (lister.listObjects) {
    try {
      if (!(await lister.listObjects(dir)).some((o) => o.key === key)) return done({ status: 'error', error: 'A file was written, but the storage does not list it' });
    } catch (err) { return done({ status: 'error', error: `Files cannot be listed there, so a new server would not find the backups: ${why(err)}` }); }
  }
  try { await provider.delete(key); } catch (err) {
    return done({ status: 'healthy', warning: `Backups can be stored and read, but not deleted, so old ones will stay there: ${why(err)}` });
  }
  return done({ status: 'healthy' });
}
