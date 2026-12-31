// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Resetting the main Admin's lost password with a signed code from the
 * firm's page (portal-reset-v1, desktop only). A second way in beside the
 * recovery key, off until the main Admin links the install to a firm.
 *
 *   link      signed in, with the password: stores the firm id and name.
 *   request   no session: a random request code, good for an hour.
 *   complete  no session: a reset code signed for the linked firm and the
 *             open request sets the password as the recovery key does.
 *
 * "Main Admin" is an active super admin, read from the database each time
 * (never from the token). A link whose user is no longer one counts as off.
 * The engine never calls the firm's page; people carry both codes.
 * Neither code is ever logged or audited. A link, an unlink and a completed
 * reset write their audit row in their own transaction, so none of them can
 * succeed without a record.
 */

import bcrypt from 'bcrypt';
import { and, eq, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../db/index.js';
import { desktopPortalReset, users } from '../db/schema/index.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { PORTAL_RESET_KEYS } from '../desktop/portal-reset-keys.js';
import { newRequestCode, verifyResetCode } from '../desktop/portal-reset-code.js';
import { forgetRequestCodes, hashRequestCode, rememberRequestCode, rememberedRequestCode } from '../desktop/portal-reset-request.js';
import {
  assertCurrentPassword, assertNewPassword, auditUser, generateRecoveryKey, resetAccessInTx, wrongPassword,
} from './desktop-recovery-key.service.js';

export const REQUEST_MINUTES = 60;

export interface PortalResetLink {
  linked: boolean;
  firmId: string | null;
  firmName: string | null;
  linkedAt: string | null;
}

const OFF: PortalResetLink = { linked: false, firmId: null, firmName: null, linkedAt: null };

export function assertPortalResetAvailable(): void {
  if (PORTAL_RESET_KEYS.length === 0) {
    throw AppError.conflict('This version cannot reset a password through the firm\'s page.', 'PORTAL_RESET_UNAVAILABLE');
  }
}

/** The user when they are the main Admin now; `lock` keeps them so until the transaction ends. */
async function mainAdmin(exec: DbOrTx, userId: string, lock = false): Promise<typeof users.$inferSelect | null> {
  const q = exec.select().from(users)
    .where(and(eq(users.id, userId), eq(users.isActive, true), eq(users.isSuperAdmin, true)));
  const [user] = lock ? await q.for('update') : await q;
  return user ?? null;
}

export async function assertMainAdmin(userId: string): Promise<void> {
  if (!(await mainAdmin(db, userId))) throw notMainAdmin();
}

export function notMainAdmin(): AppError {
  return AppError.forbidden('Only the main Admin can do this', 'MAIN_ADMIN_REQUIRED');
}

/** The link and its user, or null when nothing is linked or the user is no longer the main Admin. */
async function liveLink() {
  const [row] = await db.select().from(desktopPortalReset);
  const user = row ? await mainAdmin(db, row.userId) : null;
  return row && user ? { row, user } : null;
}

function describeLink(row: typeof desktopPortalReset.$inferSelect): PortalResetLink {
  return { linked: true, firmId: row.firmId, firmName: row.firmName, linkedAt: row.linkedAt.toISOString() };
}

export async function getLink(): Promise<PortalResetLink> {
  const link = await liveLink();
  return link ? describeLink(link.row) : OFF;
}

/** Links the install to a firm for the caller, replacing any link and cancelling any open request. */
export async function linkFirm(
  input: { firmId: string; firmName: string; password: string },
  caller: { userId: string; tenantId: string },
): Promise<PortalResetLink> {
  const user = await mainAdmin(db, caller.userId);
  if (!user) throw notMainAdmin();
  await assertCurrentPassword(user, input.password, 'user_portal_reset_link_failed', caller.tenantId);
  const row = await db.transaction(async (tx) => {
    const now = await mainAdmin(tx, user.id, true);
    if (!now) throw notMainAdmin();
    if (now.passwordHash !== user.passwordHash) throw wrongPassword();
    const link = {
      userId: user.id, firmId: input.firmId, firmName: input.firmName, linkedAt: sql`now()`, requestHash: null, requestExpiresAt: null,
    };
    const [saved] = await tx.insert(desktopPortalReset).values({ id: 1, ...link })
      .onConflictDoUpdate({ target: desktopPortalReset.id, set: link }).returning();
    await auditUser(user.tenantId, user.id, 'user_portal_reset_link', { linked: true, firmId: saved!.firmId, firmName: saved!.firmName }, caller.tenantId, tx);
    return saved!;
  });
  forgetRequestCodes();
  return describeLink(row);
}

/** Removes the link and with it any open request. Nothing linked: the same answer, no audit row. */
export async function unlinkFirm(caller: { userId: string; tenantId: string }): Promise<PortalResetLink> {
  const user = await mainAdmin(db, caller.userId);
  if (!user) throw notMainAdmin();
  await db.transaction(async (tx) => {
    const [gone] = await tx.delete(desktopPortalReset).returning();
    if (gone) {
      await auditUser(user.tenantId, user.id, 'user_portal_reset_link', { linked: false, firmId: gone.firmId, firmName: gone.firmName }, caller.tenantId, tx);
    }
  });
  forgetRequestCodes();
  return OFF;
}

/**
 * Removes the link a restored database brought back (first start after a full
 * restore): which firm may help is for the main Admin of today to say, so they
 * turn it on again. Call it in the transaction that ends the restored sessions.
 */
export async function unlinkRestored(tx: DbOrTx): Promise<void> {
  const [gone] = await tx.delete(desktopPortalReset).returning();
  if (!gone) return;
  forgetRequestCodes();
  const [user] = await tx.select({ tenantId: users.tenantId }).from(users).where(eq(users.id, gone.userId));
  // Without its user the link was already dead, and there is no company to tell.
  if (!user) return;
  await auditUser(user.tenantId, gone.userId, 'user_portal_reset_link',
    { linked: false, firmId: gone.firmId, firmName: gone.firmName, reason: 'restore' }, null, tx);
}

/** Opens a request for the linked user and firm; an earlier one stops working. */
export async function openRequest(): Promise<{ requestCode: string; expiresInMinutes: number; firmName: string }> {
  const off = () => AppError.conflict('Resetting a password through the firm\'s page is not turned on.', 'PORTAL_RESET_OFF');
  const link = await liveLink();
  if (!link) throw off();
  const requestCode = newRequestCode();
  forgetRequestCodes();
  const firmName = await db.transaction(async (tx) => {
    if (!(await mainAdmin(tx, link.user.id, true))) throw off();
    const [row] = await tx.update(desktopPortalReset)
      .set({ requestHash: hashRequestCode(requestCode), requestExpiresAt: sql`clock_timestamp() + make_interval(mins => ${REQUEST_MINUTES})` })
      .where(eq(desktopPortalReset.userId, link.user.id))
      .returning({ firmName: desktopPortalReset.firmName });
    if (!row) throw off();
    return row.firmName;
  });
  rememberRequestCode(requestCode);
  await auditUser(link.user.tenantId, link.user.id, 'user_portal_reset_request', { expiresInMinutes: REQUEST_MINUTES });
  return { requestCode, expiresInMinutes: REQUEST_MINUTES, firmName };
}

/** No request is open: never made, expired, used or cancelled. Said without looking at the code. */
function noOpenRequest(): AppError {
  return AppError.conflict('This request has ended. Make a new request code and get a new reset code for it.', 'RESET_REQUEST_EXPIRED');
}

const notExpired = sql`${desktopPortalReset.requestExpiresAt} > clock_timestamp()`;

/**
 * Sets the linked user's password with a reset code. Does what the recovery
 * key does (resetAccessInTx) in the transaction that uses up the request, so
 * of two completions, or a completion and an unlink, one wins.
 */
export async function completeReset(input: { resetCode: string; newPassword: string }): Promise<{ email: string; recoveryKey: string }> {
  assertNewPassword(input.newPassword);
  const link = await liveLink();
  if (!link) throw noOpenRequest();
  const { row, user } = link;
  const refused = (reason: string) =>
    auditUser(user.tenantId, user.id, 'user_password_recovery_failed', { method: 'portal_reset', reason });

  const requestCode = rememberedRequestCode(row.requestHash);
  const [open] = await db.select({ id: desktopPortalReset.id }).from(desktopPortalReset)
    .where(and(eq(desktopPortalReset.requestHash, row.requestHash ?? ''), notExpired));
  if (!requestCode || !open) {
    await refused('no_open_request');
    throw noOpenRequest();
  }
  const verified = verifyResetCode(input.resetCode, { keys: PORTAL_RESET_KEYS, firmId: row.firmId, requestCode });
  if (!verified.ok) {
    await refused(verified.reason);
    throw AppError.unauthorized('The reset code is not right', 'RESET_CODE_INVALID');
  }

  const passwordHash = await bcrypt.hash(input.newPassword, env.BCRYPT_ROUNDS);
  const fresh = generateRecoveryKey();
  await db.transaction(async (tx) => {
    // The users row first, as every other writer (see cancelPortalResetRequest).
    if (!(await mainAdmin(tx, user.id, true))) throw noOpenRequest();
    const used = await tx.update(desktopPortalReset)
      .set({ requestHash: null, requestExpiresAt: null })
      .where(and(
        eq(desktopPortalReset.userId, user.id), eq(desktopPortalReset.firmId, row.firmId),
        eq(desktopPortalReset.requestHash, hashRequestCode(requestCode)), notExpired,
      ))
      .returning({ id: desktopPortalReset.id });
    if (used.length === 0) throw noOpenRequest();
    const done = await resetAccessInTx(tx, eq(users.id, user.id), user.id, { passwordHash, recoveryKeyHash: fresh.hash });
    await auditUser(user.tenantId, user.id, 'user_password_recovery', {
      method: 'portal_reset', firmId: row.firmId,
      sessionsRevoked: true, apiKeysRevoked: true, lockoutCleared: true, recoveryKeyRotated: true, ...done,
    }, null, tx);
  });
  forgetRequestCodes();
  return { email: user.email, recoveryKey: fresh.key };
}
