// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Closing-date password (U-15). An optional per-company password that
// guards the closed period: with one set, a change to the closing date and
// any posting dated on or before it needs the password. The hash lives in
// companies.closing_password_hash (bcrypt). The password itself is never
// stored, logged, audited, exported or echoed; error messages never say
// more than "wrong password". Without a password the closed-period rules
// are exactly as before (ADR-TB-04).

import bcrypt from 'bcrypt';
import { and, eq, isNotNull } from 'drizzle-orm';
import { checkExpectedStamp } from './stale-context.js';
import { db, type Tx } from '../db/index.js';
import { companies, users } from '../db/schema/index.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { isAgentPrincipal, type PrincipalKind } from './principal-context.js';
import { ownerOnlyGates } from './owner-only-gates.js';

/** bcrypt reads at most 72 bytes; a longer password would silently truncate. */
export const CLOSING_PASSWORD_MAX_BYTES = 72;
/** Applies to new passwords only; one set earlier keeps working until changed. */
export const CLOSING_PASSWORD_MIN_LENGTH = 12;

/** Where a wrong closing-date password was tried (closing_password_failed audit rows). */
export type ClosingPasswordFailure =
  | 'posting' | 'change_password' | 'closing_date' | 'reset_not_owner'
  // U-229: a non-admin tried to move the closing date or change the password.
  | 'closing_date_not_admin' | 'change_password_not_admin';

/**
 * Records a failed closing-date password attempt as `closing_password_failed`:
 * who, which company, where, and for a posting the transaction and date.
 * Never the password or a hash. Written on its own connection (never the
 * caller's transaction), so it stays when the caller rolls back; audit_log
 * has no foreign keys, so it can't wait on the caller's row lock.
 */
export async function auditClosingPasswordFailed(
  tenantId: string,
  companyId: string | null,
  userId: string | undefined,
  context: ClosingPasswordFailure,
  facts: { transactionId?: string | null; txnDate?: string | null } = {},
): Promise<void> {
  await auditLog(tenantId, 'update', 'closing_password_failed', companyId, null, { context, ...facts }, userId);
}

export function closingPasswordInvalid(): AppError {
  return AppError.forbidden('The closing date password is not correct.', 'CLOSING_PASSWORD_INVALID');
}

export function closingPasswordRequired(): AppError {
  return AppError.forbidden('Enter the closing date password to change the closing date.', 'CLOSING_PASSWORD_REQUIRED');
}

/** A usable new password, or a 400 explaining the rule. */
export function assertNewClosingPassword(password: string): void {
  if (password.length < CLOSING_PASSWORD_MIN_LENGTH) {
    throw AppError.badRequest(
      `The closing date password must be at least ${CLOSING_PASSWORD_MIN_LENGTH} characters.`,
      'VALIDATION_ERROR',
    );
  }
  if (Buffer.byteLength(password, 'utf8') > CLOSING_PASSWORD_MAX_BYTES) {
    throw AppError.badRequest('The closing date password is too long.', 'VALIDATION_ERROR');
  }
}

export async function hashClosingPassword(password: string): Promise<string> {
  return bcrypt.hash(password, env.BCRYPT_ROUNDS);
}

/** Constant-time bcrypt check; false for a missing hash or password. */
export async function closingPasswordMatches(hash: string | null | undefined, password: string | undefined): Promise<boolean> {
  if (!hash || typeof password !== 'string' || password.length === 0) return false;
  if (Buffer.byteLength(password, 'utf8') > CLOSING_PASSWORD_MAX_BYTES) return false;
  return bcrypt.compare(password, hash);
}

/**
 * Checks the request's closing-date password once, before a bulk action
 * posts its items one at a time (U-165, the Bank Feed bulk routes). A bulk
 * route reports per-item failures in a 200 body, which the rate limiter
 * would not count, so a wrong password must fail the whole request first:
 * 403 CLOSING_PASSWORD_INVALID (audited), nothing posted. Checked against
 * the company's password (`companyId`), or every company of the tenant
 * with a closing date and a password. A company without a password can't
 * be opened with one. A verified hash is remembered in the lock context,
 * so the per-item checks don't hash again. No password: nothing to do.
 */
export async function precheckClosingPassword(
  tenantId: string,
  companyId: string | null | undefined,
  ctx: { closingPassword?: string; verifiedClosingPasswordHashes?: Set<string>; userId?: string } | undefined,
): Promise<void> {
  if (!ctx || ctx.closingPassword === undefined) return;
  const rows = companyId
    ? await db.select({ hash: companies.closingPasswordHash }).from(companies)
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
    : await db.select({ hash: companies.closingPasswordHash }).from(companies)
      .where(and(eq(companies.tenantId, tenantId), isNotNull(companies.lockDate), isNotNull(companies.closingPasswordHash)));
  const hashes = rows.map((r) => r.hash);
  let ok = hashes.length > 0;
  for (const hash of hashes) {
    if (!ok) break;
    if (hash && ctx.verifiedClosingPasswordHashes?.has(hash)) continue;
    ok = await closingPasswordMatches(hash, ctx.closingPassword);
    if (ok && hash) (ctx.verifiedClosingPasswordHashes ??= new Set()).add(hash);
  }
  if (!ok) {
    await auditClosingPasswordFailed(tenantId, companyId ?? null, ctx.userId, 'posting');
    throw closingPasswordInvalid();
  }
}

/** Reads the hash and locks the company row until `tx` ends. */
async function lockAndReadHash(tx: Tx, tenantId: string, companyId: string): Promise<string | null> {
  const [row] = await tx.select({ hash: companies.closingPasswordHash }).from(companies)
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
    .for('update')
    .limit(1);
  if (!row) throw AppError.notFound('Company not found');
  return row.hash ?? null;
}

export async function getClosingDateStatus(tenantId: string, companyId: string) {
  const [row] = await db.select({
    lockDate: companies.lockDate,
    lockDateSetBy: companies.lockDateSetBy,
    lockDateSetAt: companies.lockDateSetAt,
    hash: companies.closingPasswordHash,
  }).from(companies)
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
    .limit(1);
  if (!row) throw AppError.notFound('Company not found');
  return {
    closingDate: row.lockDate ?? null,
    setBy: row.lockDateSetBy ?? null,
    setAt: row.lockDateSetAt ?? null,
    closingPasswordSet: !!row.hash,
  };
}

export interface ClosingPasswordActor {
  userId?: string;
  userRole?: string;
  isSuperAdmin?: boolean;
  /** 'agent' for an AI connection (U-297): never a closing-date admin. */
  principalKind?: PrincipalKind;
}

function canSetFirstPassword(actor: ClosingPasswordActor): boolean {
  // U-297 / Q-332: an agent principal never moves the closing date or sets
  // its password, whatever its role (the request store is checked too, for
  // callers that build the actor without the kind).
  if (isAgentPrincipal(actor)) return false;
  return actor.isSuperAdmin === true || actor.userRole === 'owner';
}

/**
 * U-229 (closing-date-admin-v1, Q-155): moving or clearing the closing date
 * and setting, changing, clearing or resetting its password are for the
 * company owner or a super admin only, the rule PUT /tb/closing-date already
 * used. Entering the password to post into the closed period is not
 * affected.
 *
 * Desktop mode only (owner-only-gates.ts). In server mode the rule before
 * U-229 stands: whoever the route's company_settings permission lets in may
 * move the date or change an existing password, with the current password
 * when one is set. Never an AI connection. Setting the first password and
 * the owner reset stay owner-only in both modes (canSetFirstPassword).
 */
export function isClosingDateAdmin(actor: ClosingPasswordActor | undefined): boolean {
  if (!actor) return false;
  if (canSetFirstPassword(actor)) return true;
  return !ownerOnlyGates() && !isAgentPrincipal(actor);
}

export const CLOSING_DATE_ADMIN_ONLY = 'CLOSING_DATE_ADMIN_ONLY';

export function closingDateAdminOnly(): AppError {
  return AppError.forbidden(
    'Only the company owner can change the closing date or the closing date password.',
    CLOSING_DATE_ADMIN_ONLY,
  );
}

/**
 * Set, change or clear the password. Owner or super admin only (U-229):
 * with one set, anyone else gets 403 CLOSING_DATE_ADMIN_ONLY before the
 * current password is checked (so the route is no password oracle for
 * them); with none set, 403 CLOSING_PASSWORD_OWNER_REQUIRED as before.
 * With one set, `currentPassword` must match.
 * Audited as `closing_password` with only a set/not-set flag
 * (`closingDateProtected`: a key auditLog() does not strip as secret-looking).
 */
export async function setClosingPassword(
  tenantId: string,
  companyId: string,
  input: { currentPassword?: string; newPassword: string | null },
  actor: ClosingPasswordActor,
): Promise<{ closingPasswordSet: boolean }> {
  if (input.newPassword !== null) assertNewClosingPassword(input.newPassword);
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ hash: companies.closingPasswordHash, updatedAt: companies.updatedAt }).from(companies)
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
      .for('update')
      .limit(1);
    if (!row) throw AppError.notFound('Company not found');
    // The route's stamp (U-291), compared under this row lock (race fix).
    checkExpectedStamp('companies', companyId, row, 'The company settings');
    const wasSet = !!row.hash;
    if (wasSet && !isClosingDateAdmin(actor)) {
      // Own connection (as the wrong-password row below), kept on rollback.
      await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'change_password_not_admin');
      throw closingDateAdminOnly();
    }
    if (wasSet) {
      if (!(await closingPasswordMatches(row.hash, input.currentPassword))) {
        await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'change_password');
        throw closingPasswordInvalid();
      }
    } else if (!canSetFirstPassword(actor)) {
      throw AppError.forbidden('Only the company owner can set the closing date password.', 'CLOSING_PASSWORD_OWNER_REQUIRED');
    }
    const hash = input.newPassword === null ? null : await hashClosingPassword(input.newPassword);
    await tx.update(companies).set({ closingPasswordHash: hash, updatedAt: new Date() })
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
    await auditLog(tenantId, 'update', 'closing_password', companyId,
      { closingDateProtected: wasSet }, { closingDateProtected: hash !== null }, actor.userId, tx);
    return { closingPasswordSet: hash !== null };
  });
}

export function accountPasswordInvalid(): AppError {
  return AppError.forbidden('Your sign-in password is not correct.', 'ACCOUNT_PASSWORD_INVALID');
}

/**
 * Owner reset of a forgotten closing-date password (Q-239, part of
 * closing-password-v1): clears (`newPassword: null`) or replaces it without
 * the old one. Only the company owner or a super admin, and only after
 * re-entering their own sign-in password (bcrypt against their user row;
 * wrong or none: 403 ACCOUNT_PASSWORD_INVALID, audited as a failed reset).
 * Audited as `closing_password_reset` with set/not-set flags only — never a
 * password or hash.
 */
export async function resetClosingPassword(
  tenantId: string,
  companyId: string,
  input: { accountPassword: string; newPassword: string | null },
  actor: ClosingPasswordActor,
): Promise<{ closingPasswordSet: boolean }> {
  if (!canSetFirstPassword(actor)) {
    await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'reset_not_owner');
    throw AppError.forbidden('Only the company owner can reset the closing date password.', 'CLOSING_PASSWORD_OWNER_REQUIRED');
  }
  if (input.newPassword !== null) assertNewClosingPassword(input.newPassword);

  const user = actor.userId
    ? await db.query.users.findFirst({ where: eq(users.id, actor.userId), columns: { passwordHash: true } })
    : undefined;
  // A malformed stored hash (e.g. an SSO-only account) counts as wrong.
  const ok = !!user?.passwordHash && input.accountPassword.length > 0
    && await bcrypt.compare(input.accountPassword, user.passwordHash).catch(() => false);
  if (!ok) {
    // Outside the write transaction so the failed attempt stays recorded.
    await auditLog(tenantId, 'update', 'closing_password_reset_failed', companyId, null, null, actor.userId);
    throw accountPasswordInvalid();
  }

  return db.transaction(async (tx) => {
    const [row] = await tx.select({ hash: companies.closingPasswordHash }).from(companies)
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
      .for('update')
      .limit(1);
    if (!row) throw AppError.notFound('Company not found');
    const wasSet = !!row.hash;
    const hash = input.newPassword === null ? null : await hashClosingPassword(input.newPassword);
    await tx.update(companies).set({ closingPasswordHash: hash, updatedAt: new Date() })
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
    await auditLog(tenantId, 'update', 'closing_password_reset', companyId,
      { closingDateProtected: wasSet }, { closingDateProtected: hash !== null, method: 'account_password' }, actor.userId, tx);
    return { closingPasswordSet: hash !== null };
  });
}

/**
 * Gate for a closing-date change (PUT /company/settings `lockDate`,
 * PUT /tb/closing-date). Call only when the date actually changes.
 * - Password set: `password` must match (missing: CLOSING_PASSWORD_REQUIRED,
 *   wrong: CLOSING_PASSWORD_INVALID).
 * - None set and a password given: it becomes the company's password
 *   ("set or confirm"); only an owner or super admin may do that.
 * Returns the hash to store when a first password is being set.
 *
 * U-229: only the owner or a super admin may change the date (403
 * CLOSING_DATE_ADMIN_ONLY, audited, checked before any password). With
 * `dateChanges: false` (a password sent along with an unchanged date) a
 * non-admin changes nothing: a set password is not checked, and setting a
 * first one stays 403 CLOSING_PASSWORD_OWNER_REQUIRED.
 */
export async function authorizeLockDateChange(
  // The caller's transaction: the company row stays locked until the new
  // closing date (and a first password) are written in the same tx.
  tx: Tx,
  tenantId: string,
  companyId: string,
  password: string | undefined,
  actor: ClosingPasswordActor,
  opts: { dateChanges?: boolean } = {},
): Promise<{ newHash: string | null }> {
  const admin = isClosingDateAdmin(actor);
  if (!admin && opts.dateChanges !== false) {
    await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'closing_date_not_admin');
    throw closingDateAdminOnly();
  }
  const hash = await lockAndReadHash(tx, tenantId, companyId);
  if (hash && !admin) return { newHash: null };
  if (hash) {
    if (password === undefined) throw closingPasswordRequired();
    if (!(await closingPasswordMatches(hash, password))) {
      await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'closing_date');
      throw closingPasswordInvalid();
    }
    return { newHash: null };
  }
  if (password === undefined) return { newHash: null };
  if (!canSetFirstPassword(actor)) {
    throw AppError.forbidden('Only the company owner can set the closing date password.', 'CLOSING_PASSWORD_OWNER_REQUIRED');
  }
  assertNewClosingPassword(password);
  return { newHash: await hashClosingPassword(password) };
}

/** Removes the hash from a company row before it leaves the service layer. */
export function withoutClosingPasswordHash<T extends { closingPasswordHash?: unknown }>(row: T): Omit<T, 'closingPasswordHash'> {
  const { closingPasswordHash: _hash, ...rest } = row;
  return rest;
}
