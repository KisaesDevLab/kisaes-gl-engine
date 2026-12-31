// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * A deleted client's files outside this server's upload folder: the client's
 * own cloud storage, or the install's.
 *
 * The client's storage settings are deleted with its rows, so what a retry
 * needs is kept in the delete marker: the keys still to remove and, for the
 * client's own storage, its settings row with the secrets encrypted as they
 * were in the database. It goes when the last file is gone, and after
 * REMOTE_RETRY_DAYS at the latest.
 */

import type { storageProviders } from '../../db/schema/index.js';
import { keyBelongsToTenant } from '../../utils/contained-path.js';
import { AppError } from '../../utils/errors.js';
import { getProviderForTenant, providerFromRecord } from '../storage/storage-provider.factory.js';
import type { StorageProvider } from '../storage/storage-provider.interface.js';
import { unscopedProvider } from '../storage/tenant-scoped.provider.js';

export const REMOTE_RETRY_DAYS = 7;
const PARALLEL = 8;

export type StorageRecord = typeof storageProviders.$inferSelect;

export interface RemoteFiles {
  /** Null: the install's own storage, still configured after the delete. */
  record: StorageRecord | null;
  provider: string;
  /** Storage keys, or file ids where the provider addresses files by id. */
  keys: string[];
  since: string;
}

const LABELS: Record<string, string> = {
  local: 'storage folder', dropbox: 'Dropbox', google_drive: 'Google Drive', onedrive: 'OneDrive', s3: 'S3 storage', b2: 'Backblaze B2 storage',
};
export const storageLabel = (provider: string): string => LABELS[provider] ?? provider;

/** Google Drive and OneDrive know a file by the id they gave it, never by our key. */
export const addressesById = (provider: string): boolean => provider === 'google_drive' || provider === 'onedrive';

function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p, new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Before anything is deleted: the storage opens and answers, or 409
 * STORAGE_UNREACHABLE. Returns null when the files are only in the upload folder.
 */
export async function openRemote(tenantId: string, record: StorageRecord | null): Promise<Omit<RemoteFiles, 'keys'> | null> {
  if (record?.provider === 'local' && !(record.config as Record<string, unknown> | null)?.['base_path']) return null;
  let name = record?.provider ?? 'local';
  try {
    const provider = record ? await providerFromRecord(tenantId, record) : await getProviderForTenant(tenantId);
    name = provider.name;
    if (!record && name === 'local') return null;
    const health = await within(8_000, provider.checkHealth());
    if (health.status === 'error') throw new Error(health.error ?? 'unhealthy');
  } catch (err) {
    console.warn(`[client-purge] tenant ${tenantId}: storage ${name} can't be reached: ${(err as Error)?.message ?? 'error'}`);
    throw AppError.conflict(
      record
        ? `This client's files are in its own ${storageLabel(name)}, which can't be reached, so nothing was deleted. Reconnect it in the client's file storage settings, or disconnect it there to leave those files where they are.`
        : `Your ${storageLabel(name)}, which holds this client's files, can't be reached, so nothing was deleted. Try again when it works.`,
      'STORAGE_UNREACHABLE',
    );
  }
  return { record, provider: name, since: new Date().toISOString() };
}

/**
 * Removes what it can within `budgetMs` and returns the keys still there. Never throws.
 * `refused`: keys removeFiles refused on this disk; the install's cloud storage also deletes its local copy.
 */
export async function removeRemoteFiles(tenantId: string, remote: RemoteFiles, budgetMs: number, refused: ReadonlySet<string>): Promise<string[]> {
  let provider: StorageProvider;
  try {
    provider = remote.record
      ? await providerFromRecord(tenantId, { ...remote.record, tokenExpiresAt: remote.record.tokenExpiresAt ? new Date(remote.record.tokenExpiresAt) : null })
      : await getProviderForTenant(tenantId);
  } catch (err) {
    console.warn(`[tenant-delete] tenant ${tenantId}: storage ${remote.provider} can't be opened: ${(err as Error)?.message ?? 'error'}`);
    return remote.keys;
  }
  // The install's storage was changed since: its new provider would answer "gone" for files it never had.
  if (provider.name !== remote.provider) return remote.keys;
  const byId = addressesById(remote.provider);
  const target = byId ? unscopedProvider(provider) : provider;
  const todo = remote.keys.filter((k) => byId || (keyBelongsToTenant(k, tenantId) && !refused.has(k)));
  const left: string[] = [];
  const deadline = Date.now() + budgetMs;
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (next < todo.length) {
      const key = todo[next++]!;
      const ms = deadline - Date.now();
      try {
        if (ms <= 0) throw new Error('out of time');
        await within(ms, target.delete(key));
      } catch {
        left.push(key);
      }
    }
  }));
  return left.sort();
}

export function remoteExpired(remote: RemoteFiles): boolean {
  return !(Date.now() - Date.parse(remote.since) < REMOTE_RETRY_DAYS * 24 * 60 * 60 * 1000);
}
