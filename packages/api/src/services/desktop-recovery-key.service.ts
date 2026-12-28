// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Desktop per-user recovery key (U-23, capability recovery-key-v1; Q-210,
 * Q-P29m). Not the appliance's installation recovery key
 * (recovery-key.service.ts, which unlocks /data/.env.recovery).
 *
 * A key is 25 characters from a 32-letter alphabet (125 random bits), shown
 * in five groups of five. The engine stores only the SHA-256 of the
 * normalised key (uppercase letters and digits only, so "abcde-fghij" and
 * "ABCDE FGHIJ" are the same key, as ClientLedger normalises it). The key's
 * entropy makes a fast hash sufficient, as for refresh tokens.
 *
 * Using the key (recoverPassword) sets the new password, clears the lockout
 * and the must-change flag, ends every session, removes the user's passkeys
 * and two-step sign-in and replaces the key with a fresh one, returned once. The swap is a compare-and-set on the old hash,
 * so a key works once even under concurrent use. It also turns off a password
 * reset through the firm's page (portal-reset-v1) set up for the user. All of
 * it, with its audit rows, is one transaction. Keys never reach logs or audit
 * data.
 */

import bcrypt from 'bcrypt';
import crypto from 'node:crypto';
import { and, eq, type SQL } from 'drizzle-orm';
import { PASSWORD_MIN_LENGTH, PASSWORD_MIN_MESSAGE } from '@kis-books/shared';
import { db, type DbOrTx } from '../db/index.js';
import { apiKeys, sessions, users } from '../db/schema/index.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { auditTenantsForUser } from '../desktop/workspace.js';
import { passwordChangedInTx } from '../desktop/main-admin-account.js';
import { removePortalResetLink } from '../desktop/portal-reset-request.js';
import { turnOffTwoStepInTx } from './tfa.service.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 letters: no I, O, 0, 1
const KEY_CHARS = 25;

/** Uppercase letters and digits only. */
export function normalizeRecoveryKey(typed: string): string {
  return typed.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function hashRecoveryKey(typed: string): string {
  return crypto.createHash('sha256').update(normalizeRecoveryKey(typed)).digest('hex');
}

/** A new key in display form (XXXXX-XXXXX-XXXXX-XXXXX-XXXXX) and its hash. */
export function generateRecoveryKey(): { key: string; hash: string } {
  const bytes = crypto.randomBytes(KEY_CHARS);
  let raw = '';
  // 256 is a multiple of 32, so the low five bits are unbiased.
  for (let i = 0; i < KEY_CHARS; i++) raw += ALPHABET[bytes[i]! & 31];
  const key = raw.match(/.{5}/g)!.join('-');
  return { key, hash: hashRecoveryKey(key) };
}

// Compared when there is no stored hash, so every failure does the same work.
const DUMMY_HASH = crypto.createHash('sha256').update('no-recovery-key').digest('hex');

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Sets a fresh key for the user and returns it (shown once). */
export async function issueRecoveryKey(userId: string): Promise<string> {
  const { key, hash } = generateRecoveryKey();
  await db.update(users).set({ recoveryKeyHash: hash, updatedAt: new Date() }).where(eq(users.id, userId));
  return key;
}

/**
 * One per-user audit row, written where the company can read it: the user's
 * home tenant, or on the desktop (home = the workspace) the context company
 * or every company the user belongs to (auditTenantsForUser). Pass the
 * transaction to make the change and its record succeed or fail together.
 */
export async function auditUser(
  homeTenantId: string, userId: string, entityType: string, after: unknown, contextTenantId?: string | null, exec: DbOrTx = db,
): Promise<void> {
  for (const t of await auditTenantsForUser(homeTenantId, userId, contextTenantId, exec)) {
    await auditLog(t, 'update', entityType, userId, null, after, userId, exec);
  }
}

export function wrongPassword(): AppError {
  return AppError.badRequest('Current password is incorrect', 'INVALID_CURRENT_PASSWORD');
}

/**
 * The signed-in person's own password, before opening or replacing a way into
 * their account (a new recovery key, a link to a firm). A wrong one is 400
 * INVALID_CURRENT_PASSWORD and one audit row of type `failedType`. As
 * change-password: bounded by the route's limiter and not counted toward the
 * sign-in lockout.
 */
export async function assertCurrentPassword(
  user: { id: string; tenantId: string; passwordHash: string }, password: string, failedType: string, contextTenantId: string,
): Promise<void> {
  if (await bcrypt.compare(password, user.passwordHash)) return;
  await auditUser(user.tenantId, user.id, failedType, { reason: 'wrong_password' }, contextTenantId);
  throw wrongPassword();
}

/**
 * Replaces the caller's own key (owner or super admin; the route checks) once
 * they gave their password: a key is a way to set a new one, so making it
 * takes the current one (recovery-key-password-v1).
 */
export async function rotateRecoveryKey(tenantId: string, userId: string, password: string): Promise<string> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');
  await assertCurrentPassword(user, password, 'user_recovery_key_failed', tenantId);
  const { key, hash } = generateRecoveryKey();
  await db.transaction(async (tx) => {
    const rows = await tx.update(users).set({ recoveryKeyHash: hash, updatedAt: new Date() })
      .where(and(eq(users.id, userId), eq(users.passwordHash, user.passwordHash))).returning({ id: users.id });
    // The password was changed since it was checked.
    if (rows.length === 0) throw wrongPassword();
    // `tenantId` is the session's: a company (the row goes there, as before),
    // or the workspace, in which case it goes to the caller's companies.
    await auditUser(tenantId, userId, 'user_recovery_key', { rotated: true }, null, tx);
  });
  return key;
}

function invalid(): AppError {
  return AppError.unauthorized('The email or recovery key is not right', 'INVALID_CREDENTIALS');
}

/** The rules for a password set without a session: length, and bcrypt's 72 bytes. */
export function assertNewPassword(newPassword: string): void {
  if (newPassword.length < PASSWORD_MIN_LENGTH) {
    throw AppError.badRequest(PASSWORD_MIN_MESSAGE, 'VALIDATION_ERROR');
  }
  if (Buffer.byteLength(newPassword, 'utf8') > 72) {
    throw AppError.badRequest('Password must be at most 72 bytes (UTF-8)', 'VALIDATION_ERROR');
  }
}

/**
 * What a recovery does to the account, shared by the recovery key and the
 * firm's reset code (portal-reset-v1): new password and recovery key, lockout
 * and must-change flag cleared, every session, passkey and API key ended,
 * two-step sign-in turned off, an open portal reset request cancelled. False (nothing changed) when no user row
 * matches `where`; else what the audit row adds.
 */
export async function resetAccessInTx(
  tx: DbOrTx, where: SQL | undefined, userId: string, to: { passwordHash: string; recoveryKeyHash: string },
): Promise<false | { passkeysRemoved?: number; twoStepTurnedOff?: true }> {
  const rows = await tx.update(users)
    .set({
      ...to, loginFailedAttempts: 0, loginLockedUntil: null,
      passwordChangeRequired: false, updatedAt: new Date(),
    })
    .where(where)
    .returning({ id: users.id });
  if (rows.length === 0) return false;
  await tx.delete(sessions).where(eq(sessions.userId, userId));
  // Security review S3: recovery ends every way in, API keys included.
  await tx.update(apiKeys).set({ isActive: false }).where(and(eq(apiKeys.userId, userId), eq(apiKeys.isActive, true)));
  const twoStep = await turnOffTwoStepInTx(tx, userId);
  return { ...await passwordChangedInTx(tx, userId), ...(twoStep ? { twoStepTurnedOff: true as const } : {}) };
}

export interface RecoverInput { email: string; recoveryKey: string; newPassword: string }

/**
 * Resets the password with the recovery key. 401 INVALID_CREDENTIALS for an
 * unknown email, a user without a key, an inactive user or a wrong key (the
 * same answer, and the same hash comparison, for each). Returns a fresh key.
 */
export async function recoverPassword(input: RecoverInput): Promise<{ recoveryKey: string }> {
  assertNewPassword(input.newPassword);
  const email = input.email.trim().toLowerCase();
  const typedHash = hashRecoveryKey(input.recoveryKey);
  const user = await db.query.users.findFirst({ where: eq(users.email, email) });
  const stored = user?.recoveryKeyHash ?? null;
  const equal = sameHash(typedHash, stored ?? DUMMY_HASH);
  if (!user) throw invalid();
  const match = equal && stored !== null && normalizeRecoveryKey(input.recoveryKey).length > 0;
  if (!match || !user.isActive) {
    // Security review Minor 2: the refusal does not wait for the audit row, so a known email answers as fast as an
    // unknown one (no email guessing by timing). The row is still written.
    // The tenant lookup stays inside the un-awaited chain for the same reason.
    const reason = stored === null ? 'no_key' : !match ? 'wrong_key' : 'inactive';
    auditUser(user.tenantId, user.id, 'user_password_recovery_failed', { reason })
      .catch(() => { /* best effort; the refusal stands either way */ });
    throw invalid();
  }

  const passwordHash = await bcrypt.hash(input.newPassword, env.BCRYPT_ROUNDS);
  const fresh = generateRecoveryKey();
  const swapped = await db.transaction(async (tx) => {
    const done = await resetAccessInTx(
      tx, and(eq(users.id, user.id), eq(users.recoveryKeyHash, stored!)), user.id, { passwordHash, recoveryKeyHash: fresh.hash },
    );
    if (!done) return false;
    const audit = (type: string, after: unknown) => auditUser(user.tenantId, user.id, type, after, null, tx);
    const link = await removePortalResetLink(tx, user.id);
    if (link) await audit('user_portal_reset_link', { linked: false, ...link, reason: 'recovery_key' });
    await audit('user_password_recovery',
      { sessionsRevoked: true, apiKeysRevoked: true, lockoutCleared: true, recoveryKeyRotated: true, ...done });
    return true;
  });
  // Lost a race with another use of the same key: it no longer works.
  if (!swapped) throw invalid();
  return { recoveryKey: fresh.key };
}
