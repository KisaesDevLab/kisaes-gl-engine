// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The main Admin's account in the desktop app (main-admin-account-v1):
 *
 *   - Main Admin rights (users.is_super_admin) are given at first run only.
 *   - The ways in are the password, the recovery key and a reset the main
 *     Admin set up beforehand. Nothing emailed (a reset link, a sign-in link)
 *     signs a main Admin in or sets their password, and passkeys are not
 *     offered to anyone.
 *   - A new password ends the user's passkeys and sign-ins from before it,
 *     also a sign-in or a password change that is under way: whatever was
 *     checked against the password before it no longer counts.
 *
 * On the server nothing here changes what the callers do.
 */

import crypto from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { env } from '../config/env.js';
import type { DbOrTx } from '../db/index.js';
import { passkeys, sessions, users } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { cancelPortalResetRequest } from './portal-reset-request.js';
import { isDesktop } from './profile.js';

/** Whether this user gets no emailed link: a main Admin, in the desktop app. */
export function noEmailedLinks(user: { isSuperAdmin: boolean | null }): boolean {
  return isDesktop() && user.isSuperAdmin === true;
}

/**
 * What a new password ends, whoever set it: an open portal reset request, the
 * user's passkeys and their sessions. Call it in the transaction that sets the
 * password, after the users row. The result is for the audit row.
 */
export async function passwordChangedInTx(tx: DbOrTx, userId: string): Promise<{ passkeysRemoved?: number }> {
  if (!isDesktop()) return {};
  await cancelPortalResetRequest(tx, userId);
  await tx.delete(sessions).where(eq(sessions.userId, userId));
  const gone = await tx.delete(passkeys).where(eq(passkeys.userId, userId)).returning({ id: passkeys.id });
  return gone.length > 0 ? { passkeysRemoved: gone.length } : {};
}

/**
 * Which password a first step was checked against, for the second step's
 * token to carry (desktop). Keyed with the signing secret, so the token says
 * nothing about the password or its stored hash.
 */
export function passwordFingerprint(passwordHash: string): string {
  const key = crypto.createHmac('sha256', env.JWT_SECRET).update('tfa-password').digest();
  return crypto.createHmac('sha256', key).update(passwordHash).digest('base64url');
}

/**
 * Whether the password a sign-in was checked against is still the user's, and
 * the user still active. First step of the transaction that stores the
 * sign-in's session, so a password change of the same user is wholly before it
 * (and the sign-in is refused) or wholly after it (and ends the session). The
 * lock is the one an update of the row takes: sign-ins of one user go one by
 * one, and it can be followed by such an update.
 */
export async function lockCheckedPassword(tx: DbOrTx, userId: string, fingerprint: string): Promise<boolean> {
  const [now] = await tx.select({ passwordHash: users.passwordHash, isActive: users.isActive })
    .from(users).where(eq(users.id, userId)).for('no key update');
  return now?.isActive === true && passwordFingerprint(now.passwordHash) === fingerprint;
}

/**
 * For a write that follows a password check outside its transaction: this user,
 * and on the desktop only while the password is still the one checked.
 */
export function whilePasswordIs(user: { id: string; passwordHash: string }): SQL | undefined {
  return isDesktop() ? and(eq(users.id, user.id), eq(users.passwordHash, user.passwordHash)) : eq(users.id, user.id);
}

/**
 * First step of a transaction that continues a session (refresh, company
 * switch): it and a password change of the same user run one after the other,
 * so the change ends the continued session too. The users row comes first, as
 * in every writer of a password.
 */
export async function lockUserForSession(tx: DbOrTx, userId: string): Promise<void> {
  if (!isDesktop()) return;
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('share');
}

/**
 * 401 SESSION_REVOKED unless the caller's session is still live: an access
 * token outlasts its session by some minutes and must not start another. In
 * LAN mode authenticate() already checked it for the request.
 */
export async function assertSessionLiveInTx(tx: DbOrTx, userId: string, chainId: string | undefined): Promise<void> {
  if (!isDesktop() || !chainId) return;
  const [live] = await tx.select({ id: sessions.id }).from(sessions)
    .where(and(eq(sessions.chainId, chainId), eq(sessions.userId, userId), sql`${sessions.expiresAt} > NOW()`)).limit(1);
  if (!live) throw AppError.unauthorized('This sign-in has ended. Sign in again.', 'SESSION_REVOKED');
}
