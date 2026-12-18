// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Cross-host credential recovery. After a restore onto a server whose
// PLAID_ENCRYPTION_KEY differs from the source's, every restored
// *_encrypted column (Plaid, SMS/2FA, AI keys, firm integrations, storage
// OAuth tokens) fails AES-GCM authentication. This service re-encrypts them
// under THIS server's key, given the SOURCE key — supplied either directly
// (operator still has the old .env) or recovered from the parked source
// recovery file (/data/.env.recovery.source, written by cross-host restores
// from v2 bundles) by entering the ORIGINAL recovery key.
//
// The operation is verify-first (the source key must decrypt at least one
// stored ciphertext before anything is written) and runs in a single
// transaction — it either migrates everything it can decrypt or nothing.

import { db } from '../db/index.js';
import { AppError } from '../utils/errors.js';
import { CredentialWalker, deriveStorageKey } from './credential-walker.js';
import { readSourceRecoveryFile, sourceRecoveryFileExists } from './env-recovery.service.js';

export interface ReencryptReport {
  perTable: Record<string, { reencrypted: number; alreadyCurrent: number; unreadable: number }>;
  totals: { reencrypted: number; alreadyCurrent: number; unreadable: number };
  sourceKeyOrigin: 'direct' | 'recovery_file';
}

/**
 * Resolve the source key: direct value wins; otherwise decrypt the parked
 * source recovery file with the operator's original recovery key.
 */
export function resolveSourceKey(input: { sourceKey?: string; recoveryKey?: string }): {
  key: string;
  origin: 'direct' | 'recovery_file';
} {
  if (input.sourceKey?.trim()) return { key: input.sourceKey.trim(), origin: 'direct' };
  if (input.recoveryKey?.trim()) {
    if (!sourceRecoveryFileExists()) {
      throw AppError.badRequest(
        'No source recovery file is present on this server. Cross-host restores from v0.9.115+ bundles park it automatically; otherwise paste the source PLAID_ENCRYPTION_KEY directly.',
      );
    }
    const contents = readSourceRecoveryFile(input.recoveryKey.trim());
    if (!contents) throw AppError.badRequest('Source recovery file not found');
    if (!contents.plaidEncryptionKey) {
      throw AppError.badRequest(
        'The source recovery file predates v2 and does not carry the credential-encryption key. Paste the source PLAID_ENCRYPTION_KEY directly instead.',
      );
    }
    return { key: contents.plaidEncryptionKey, origin: 'recovery_file' };
  }
  throw AppError.badRequest('Provide either the original recovery key or the source PLAID_ENCRYPTION_KEY');
}

/**
 * Re-encrypt every stored credential from the source key to this server's
 * current key: columns, JSON settings (off-site backup, file storage) and
 * check-signature images. Values that already open with the current key are
 * left untouched; values neither key can open are counted (never modified).
 */
export async function recoverCredentialEncryption(input: {
  sourceKey?: string;
  recoveryKey?: string;
}): Promise<ReencryptReport> {
  const { key: sourceKey, origin } = resolveSourceKey(input);
  const currentKey = process.env['PLAID_ENCRYPTION_KEY'];
  if (!currentKey) throw AppError.badRequest('PLAID_ENCRYPTION_KEY is not set on this server');
  const from = deriveStorageKey(sourceKey);
  const to = deriveStorageKey(currentKey);
  if (from.equals(to)) {
    throw AppError.badRequest('The supplied key is identical to this server’s current key — nothing to migrate');
  }

  const walker = new CredentialWalker(from, to, true);
  await db.transaction(async (tx) => {
    await walker.database(tx);
    const t = walker.report.totals;
    if (t.rotate === 0 && t.unreadable > 0) {
      // The key opened nothing — abort so a wrong key can never half-touch
      // the row set (transaction rolls back the zero writes regardless).
      throw AppError.badRequest(
        'The supplied key did not decrypt any stored credential. Check the key and try again; nothing was changed.',
      );
    }
  });
  // After the commit: the rows are what the key was proven against.
  walker.signatureFiles(process.env['UPLOAD_DIR'] || '/data/uploads');

  const report: ReencryptReport = { perTable: {}, totals: { reencrypted: 0, alreadyCurrent: 0, unreadable: 0 }, sourceKeyOrigin: origin };
  for (const [site, n] of Object.entries(walker.report.perSite)) {
    const table = site.startsWith('files:') ? site : site.split('.')[0]!;
    const t = (report.perTable[table] ??= { reencrypted: 0, alreadyCurrent: 0, unreadable: 0 });
    for (const into of [t, report.totals]) {
      into.reencrypted += n.rotate;
      into.alreadyCurrent += n.current;
      into.unreadable += n.unreadable;
    }
  }
  return report;
}
