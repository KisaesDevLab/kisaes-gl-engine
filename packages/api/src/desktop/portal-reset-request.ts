// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The open reset request (portal-reset-v1): at most one, tied to the linked
 * user and firm, kept in two halves.
 *
 *   - The database row (desktop_portal_reset) holds the SHA-256 of the
 *     request code and when it ends. Using or cancelling a request clears it.
 *   - The code itself is kept only in this process's memory. Without it a
 *     reset code cannot be checked, so a request that comes back with a
 *     restored database (open then, or used since) is never usable again,
 *     whatever the clock says. An engine restart therefore also ends an open
 *     request; the person makes a new one.
 *
 * The link in the same row does come back with a restored database. The first
 * start after a full restore (CL_REVOKE_SESSIONS_ON_START) removes it.
 *
 * One engine process per database (as desktop/maintenance.ts assumes).
 */

import crypto from 'node:crypto';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { DbOrTx } from '../db/index.js';
import { desktopPortalReset } from '../db/schema/index.js';
import { isDesktop } from './profile.js';

const codes = new Map<string, string>(); // SHA-256 (hex) -> request code

export function hashRequestCode(code: string): string {
  return crypto.createHash('sha256').update(code, 'ascii').digest('hex');
}

export function rememberRequestCode(code: string): void {
  codes.set(hashRequestCode(code), code);
}

/** The code behind a stored hash, if this process made it and it was neither used nor cancelled. */
export function rememberedRequestCode(hash: string | null): string | null {
  return hash === null ? null : codes.get(hash) ?? null;
}

export function forgetRequestCodes(): void {
  codes.clear();
}

/**
 * Cancels the open request when it is this user's. Called wherever the
 * password (by the user, an administrator or a recovery), active flag or main
 * Admin flag of an existing user changes, in the same transaction and after
 * the users row (every writer takes the users row first, then this one, so two
 * of them never deadlock). No-op on the server.
 *
 * Writers that need no call: disableTenant (refused on the desktop), enableTenant
 * (only switches users on; switching them off cancelled the request) and the AI
 * connections (an agent cannot sign in, so it is never the linked user).
 */
export async function cancelPortalResetRequest(exec: DbOrTx, userId: string): Promise<void> {
  if (!isDesktop()) return;
  const cancelled = await exec.update(desktopPortalReset)
    .set({ requestHash: null, requestExpiresAt: null })
    .where(and(eq(desktopPortalReset.userId, userId), isNotNull(desktopPortalReset.requestHash)))
    .returning({ id: desktopPortalReset.id });
  if (cancelled.length > 0) forgetRequestCodes();
}

/**
 * Removes the user's link to a firm, and with it an open request, for the
 * recovery key: after it the main Admin turns the link on again. Returns the firm it was linked to, or null when there
 * was no link. Same place in a transaction as cancelPortalResetRequest. No-op
 * on the server.
 */
export async function removePortalResetLink(exec: DbOrTx, userId: string): Promise<{ firmId: string; firmName: string } | null> {
  if (!isDesktop()) return null;
  const [gone] = await exec.delete(desktopPortalReset).where(eq(desktopPortalReset.userId, userId))
    .returning({ firmId: desktopPortalReset.firmId, firmName: desktopPortalReset.firmName });
  if (gone) forgetRequestCodes();
  return gone ?? null;
}
