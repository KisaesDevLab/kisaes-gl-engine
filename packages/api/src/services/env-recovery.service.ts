// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import fs from 'fs';
import path from 'path';
import { encryptWithPassphrase, decryptWithPassphrase } from './portable-encryption.service.js';
import { recoveryKeyToPassphrase, parseRecoveryKey } from './recovery-key.service.js';
import { writeAtomicSync } from '../utils/atomic-write.js';
import { assertNoSecretWriteInDesktop } from '../desktop/profile.js';

/**
 * Encrypted backup of the three env values that cannot be reconstructed
 * without a pre-existing copy: ENCRYPTION_KEY, JWT_SECRET, DATABASE_URL.
 * Stored at /data/.env.recovery, encrypted with the operator's recovery key
 * (which is shown to them exactly once during setup).
 *
 * Reuses portable-encryption.service.ts so we don't maintain two separate
 * passphrase-based AES-256-GCM paths. The VMBP magic bytes are the same as
 * system backups; we rely on the file location + loader code to discriminate
 * purpose.
 *
 * Intentionally NOT stored: SMTP creds, Plaid keys, AI keys, etc. Those are
 * re-enterable through the admin UI after a recovery. Only values without a
 * re-entry path are recovered here.
 */

export interface RecoveryEnvValues {
  encryptionKey: string;
  jwtSecret: string;
  databaseUrl: string;
  /**
   * v2: the credential-encryption key (utils/encryption.ts keys *_encrypted
   * DB columns off PLAID_ENCRYPTION_KEY). Without it, a cross-host restore
   * leaves every restored Plaid/SMS/AI/storage credential undecryptable and
   * unrecoverable. Optional so v1 files still parse.
   */
  plaidEncryptionKey?: string;
}

export interface RecoveryFileContents extends RecoveryEnvValues {
  version: 1 | 2;
  createdAt: string;
  installationId: string | null;
}

export function getRecoveryFilePath(): string {
  return path.join(process.env['DATA_DIR'] || '/data', '.env.recovery');
}

/**
 * Where a cross-host restore parks the SOURCE installation's recovery file.
 * The regular path gets a freshly-keyed file for THIS host; the source copy
 * stays available so the operator can later enter their ORIGINAL recovery
 * key and recover the source credential-encryption key (see
 * credential-reencrypt.service.ts).
 */
export function getSourceRecoveryFilePath(): string {
  return path.join(process.env['DATA_DIR'] || '/data', '.env.recovery.source');
}

export function recoveryFileExists(): boolean {
  return fs.existsSync(getRecoveryFilePath());
}

export function sourceRecoveryFileExists(): boolean {
  return fs.existsSync(getSourceRecoveryFilePath());
}

/**
 * Create or overwrite /data/.env.recovery. The caller supplies the recovery
 * key (already parsed into canonical form) and the env values to protect.
 */
export function writeRecoveryFile(recoveryKey: string, values: RecoveryEnvValues, installationId: string | null): void {
  assertNoSecretWriteInDesktop('The recovery file');
  const parsed = parseRecoveryKey(recoveryKey);
  const passphrase = recoveryKeyToPassphrase(parsed);

  const payload: RecoveryFileContents = {
    version: 2,
    createdAt: new Date().toISOString(),
    installationId,
    encryptionKey: values.encryptionKey,
    jwtSecret: values.jwtSecret,
    databaseUrl: values.databaseUrl,
    ...(values.plaidEncryptionKey ? { plaidEncryptionKey: values.plaidEncryptionKey } : {}),
  };
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = encryptWithPassphrase(plaintext, passphrase);
  writeAtomicSync(getRecoveryFilePath(), encrypted, 0o600);
}

/**
 * Restore a previously written recovery file byte-for-byte, without knowing
 * the recovery key that encrypts it. Used by same-host system restore: the
 * backup bundle carries the source install's .env.recovery verbatim, and on
 * the same host the env values inside it are still correct — writing it back
 * keeps the operator's original recovery key valid instead of rotating it.
 */
export function writeRecoveryFileRaw(raw: Buffer): void {
  assertNoSecretWriteInDesktop('The recovery file');
  const magic = Buffer.from('VMBP', 'ascii');
  if (raw.length < 64 || !raw.subarray(0, magic.length).equals(magic)) {
    throw new Error('not a valid recovery file: VMBP header missing');
  }
  writeAtomicSync(getRecoveryFilePath(), raw, 0o600);
}

/**
 * Park the SOURCE installation's recovery file (from a bundle) during a
 * cross-host restore, where the main path gets a new key's file instead.
 */
export function writeSourceRecoveryFileRaw(raw: Buffer): void {
  const magic = Buffer.from('VMBP', 'ascii');
  if (raw.length < 64 || !raw.subarray(0, magic.length).equals(magic)) {
    throw new Error('not a valid recovery file: VMBP header missing');
  }
  writeAtomicSync(getSourceRecoveryFilePath(), raw, 0o600);
}

/**
 * Read /data/.env.recovery and decrypt it with the supplied key. Returns
 * null if the file does not exist. Throws on parse / decrypt failure with a
 * clear error — the caller displays this to the operator in the EnvMissing
 * diagnostic page.
 */
export function readRecoveryFile(recoveryKey: string): RecoveryFileContents | null {
  return readRecoveryFileAt(getRecoveryFilePath(), recoveryKey);
}

/**
 * Read the parked SOURCE installation recovery file (cross-host restores).
 * Decrypts with the operator's ORIGINAL recovery key.
 */
export function readSourceRecoveryFile(recoveryKey: string): RecoveryFileContents | null {
  return readRecoveryFileAt(getSourceRecoveryFilePath(), recoveryKey);
}

function readRecoveryFileAt(filePath: string, recoveryKey: string): RecoveryFileContents | null {
  return fs.existsSync(filePath) ? decodeRecoveryFile(fs.readFileSync(filePath), recoveryKey) : null;
}

/** Open the content of a recovery file, e.g. the one inside a backup. */
export function decodeRecoveryFile(fileBuf: Buffer, recoveryKey: string): RecoveryFileContents {
  const parsed = parseRecoveryKey(recoveryKey);
  const passphrase = recoveryKeyToPassphrase(parsed);

  let decrypted: Buffer;
  try {
    decrypted = decryptWithPassphrase(fileBuf, passphrase);
  } catch (err) {
    throw new Error(`recovery key did not decrypt the file — check for typos: ${(err as Error).message}`);
  }
  let json: RecoveryFileContents;
  try {
    json = JSON.parse(decrypted.toString('utf8')) as RecoveryFileContents;
  } catch {
    throw new Error('recovery file decrypted but contains invalid JSON');
  }
  // v1 lacks plaidEncryptionKey; both versions carry the three core values.
  if (json.version !== 1 && json.version !== 2) {
    throw new Error(`unsupported recovery file version ${json.version}`);
  }
  if (!json.encryptionKey || !json.jwtSecret || !json.databaseUrl) {
    throw new Error('recovery file is missing one or more required fields');
  }
  return json;
}

/**
 * Make sure the recovery file holds the values this server runs with. Setups
 * of earlier versions wrote a credential key into it that the server never
 * used, so the recovery key opened the file but not one stored credential.
 * Returns whether the file had to be written anew; the recovery key stays the same.
 */
export function correctRecoveryFile(recoveryKey: string): boolean {
  const held = readRecoveryFile(recoveryKey);
  const [encryptionKey, jwtSecret, databaseUrl, plaidEncryptionKey] = ['ENCRYPTION_KEY', 'JWT_SECRET', 'DATABASE_URL', 'PLAID_ENCRYPTION_KEY'].map((n) => process.env[n]);
  if (!held || !encryptionKey || !jwtSecret || !databaseUrl || !plaidEncryptionKey) return false;
  if (held.encryptionKey === encryptionKey && held.jwtSecret === jwtSecret && held.databaseUrl === databaseUrl && held.plaidEncryptionKey === plaidEncryptionKey) return false;
  writeRecoveryFile(recoveryKey, { encryptionKey, jwtSecret, databaseUrl, plaidEncryptionKey }, held.installationId);
  return true;
}

/** Delete the recovery file. Used by factory-reset and regeneration flows. */
export function deleteRecoveryFile(): void {
  if (recoveryFileExists()) fs.unlinkSync(getRecoveryFilePath());
}
