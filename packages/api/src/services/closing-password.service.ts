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
import { getActiveForTenant } from './tenant-firm-assignment.service.js';
import { getRoleForUser } from './firm-users.service.js';
import { sessionSignedInByExtension } from './auth-extension.js';

/** bcrypt reads at most 72 bytes; a longer password would silently truncate. */
export const CLOSING_PASSWORD_MAX_BYTES = 72;
/** Applies to new passwords only; one set earlier keeps working until changed. */
export const CLOSING_PASSWORD_MIN_LENGTH = 12;

/** Where a wrong closing-date password was tried (closing_password_failed audit rows). */
export type ClosingPasswordFailure =
  | 'posting' | 'change_password' | 'closing_date' | 'reset_not_owner'
  // closing-password-reset-sso-v1: a reset sent without the sign-in password
  // from a session that did not come from single sign-on.
  | 'reset_account_password_missing'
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

export async function getClosingDateStatus(tenantId: string, companyId: string, actor?: ClosingPasswordActor) {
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
    // closing-date-editors-v1: whether THIS caller may set or move the date
    // (the screens disable the control for everyone else). False without an actor.
    canChangeClosingDate: await canChangeClosingDate(tenantId, actor),
    // closing-password-reset-sso-v1: whether the owner reset asks THIS
    // session for the sign-in password (false only for single sign-on).
    resetNeedsAccountPassword: await resetNeedsAccountPassword(actor),
  };
}

export interface ClosingPasswordActor {
  userId?: string;
  userRole?: string;
  isSuperAdmin?: boolean;
  /** 'agent' for an AI connection (U-297): never a closing-date admin. */
  principalKind?: PrincipalKind;
  /**
   * The verified session token's chain id (`req.sessionChainId`); absent for
   * an API key. Only resetNeedsAccountPassword reads it.
   */
  sessionChainId?: string;
}

/**
 * closing-password-reset-sso-v1 (owner decision 2026-12-23): does the owner
 * reset of a forgotten closing date password need the caller's sign-in
 * password? Yes, except when this session was started by the host's single
 * sign-on: such a person may have no sign-in password they know (an account
 * made by single sign-on holds a random one), and the identity provider has
 * already signed them in. The answer comes from the sign-in extension's own
 * server-side record of the session chain (auth-extension.ts), never from
 * the request body or a header. True (password needed) with no extension,
 * in desktop mode, for an API key or an AI connection, and when the check
 * fails. Who may reset at all is a separate rule (owner or super admin).
 */
export async function resetNeedsAccountPassword(actor: ClosingPasswordActor | undefined): Promise<boolean> {
  if (!actor || isAgentPrincipal(actor)) return true;
  return !(await sessionSignedInByExtension({ userId: actor.userId, sid: actor.sessionChainId }));
}

export function accountPasswordRequired(): AppError {
  return AppError.badRequest('Enter your sign-in password.', 'ACCOUNT_PASSWORD_REQUIRED');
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
 *
 * No longer the rule for the date (closing-date-editors-v1) or for
 * PUT /company/closing-password (closing-password-editors-v1): both use
 * canChangeClosingDate. Kept for callers outside this file.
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
 * Who may set, move or clear the closing date (lock date). The one rule for
 * both routes that write it, PUT /company/settings `lockDate` and
 * PUT /tb/closing-date (closing-date-editors-v1):
 *   - never an AI connection;
 *   - the company owner or a super admin, in both engine modes;
 *   - desktop mode (owner-only-gates.ts): nobody else, as before;
 *   - server mode: also the accountant role, and a firm admin of the firm
 *     that manages the company, whatever their role in the company.
 *     Bookkeepers and below may not, on either route.
 * The route's own permission (company_settings update, or the Trial Balance
 * module) and the closing date password still apply on top.
 */
export async function canChangeClosingDate(tenantId: string, actor: ClosingPasswordActor | undefined): Promise<boolean> {
  if (!actor || isAgentPrincipal(actor)) return false;
  if (actor.isSuperAdmin === true || actor.userRole === 'owner') return true;
  if (ownerOnlyGates()) return false;
  if (actor.userRole === 'accountant') return true;
  if (!actor.userId) return false;
  const assignment = await getActiveForTenant(tenantId);
  if (!assignment) return false;
  return (await getRoleForUser(assignment.firmId, actor.userId)) === 'firm_admin';
}

/** 403 for a closing-date change by someone canChangeClosingDate refuses; the text follows the engine mode. */
export function closingDateChangeRefused(): AppError {
  if (ownerOnlyGates()) return closingDateAdminOnly();
  return AppError.forbidden(
    'Only the owner, an accountant or a firm administrator can change the closing date.',
    CLOSING_DATE_ADMIN_ONLY,
  );
}

/** What a successful PUT /company/closing-password did (audit only). */
function closingPasswordAction(wasSet: boolean, isSet: boolean): 'set' | 'change' | 'clear' | 'none' {
  if (isSet) return wasSet ? 'change' : 'set';
  return wasSet ? 'clear' : 'none';
}

/** 403 for a password change by someone canChangeClosingDate refuses; the text follows the engine mode. */
function closingPasswordChangeRefused(wasSet: boolean): AppError {
  if (ownerOnlyGates()) {
    return wasSet
      ? closingDateAdminOnly()
      : AppError.forbidden('Only the company owner can set the closing date password.', 'CLOSING_PASSWORD_OWNER_REQUIRED');
  }
  return AppError.forbidden(
    'Only the owner, an accountant or a firm administrator can set, change or clear the closing date password.',
    wasSet ? CLOSING_DATE_ADMIN_ONLY : 'CLOSING_PASSWORD_OWNER_REQUIRED',
  );
}

/**
 * Set, change or clear the password. For the people who may change the
 * closing date itself, one rule (canChangeClosingDate, closing-password-
 * editors-v1): the owner or a super admin; in server mode also the
 * accountant role and a firm admin of the managing firm; never an AI
 * connection. Anyone else is refused BEFORE the current password is looked
 * at (so the route is no password oracle for them, and knowing the password
 * does not help): 403 CLOSING_DATE_ADMIN_ONLY when a password is set
 * (audited as a failed attempt), 403 CLOSING_PASSWORD_OWNER_REQUIRED when
 * none is. With one set, `currentPassword` must match.
 * Audited as `closing_password` with set/not-set flags
 * (`closingDateProtected`: a key auditLog() does not strip as
 * secret-looking) and which of set / change / clear it was; never the
 * password or a hash.
 */
export async function setClosingPassword(
  tenantId: string,
  companyId: string,
  input: { currentPassword?: string; newPassword: string | null },
  actor: ClosingPasswordActor,
): Promise<{ closingPasswordSet: boolean }> {
  if (input.newPassword !== null) assertNewClosingPassword(input.newPassword);
  const allowed = await canChangeClosingDate(tenantId, actor);
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ hash: companies.closingPasswordHash, updatedAt: companies.updatedAt }).from(companies)
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
      .for('update')
      .limit(1);
    if (!row) throw AppError.notFound('Company not found');
    // The route's stamp (U-291), compared under this row lock (race fix).
    checkExpectedStamp('companies', companyId, row, 'The company settings');
    const wasSet = !!row.hash;
    if (!allowed) {
      // Own connection (as the wrong-password row below), kept on rollback.
      if (wasSet) await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'change_password_not_admin');
      throw closingPasswordChangeRefused(wasSet);
    }
    if (wasSet && !(await closingPasswordMatches(row.hash, input.currentPassword))) {
      await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'change_password');
      throw closingPasswordInvalid();
    }
    const hash = input.newPassword === null ? null : await hashClosingPassword(input.newPassword);
    await tx.update(companies).set({ closingPasswordHash: hash, updatedAt: new Date() })
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
    await auditLog(tenantId, 'update', 'closing_password', companyId,
      { closingDateProtected: wasSet },
      { closingDateProtected: hash !== null, change: closingPasswordAction(wasSet, hash !== null) },
      actor.userId, tx);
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
 *
 * closing-password-reset-sso-v1: `accountPassword` may be left out only on a
 * session that came from single sign-on (resetNeedsAccountPassword); the
 * audit row then says `method: 'sso_session'`. Left out on any other
 * session: 400 ACCOUNT_PASSWORD_REQUIRED, audited, nothing changed. A
 * password that IS sent is always checked, whatever the session.
 */
export async function resetClosingPassword(
  tenantId: string,
  companyId: string,
  input: { accountPassword?: string; newPassword: string | null },
  actor: ClosingPasswordActor,
): Promise<{ closingPasswordSet: boolean }> {
  if (!canSetFirstPassword(actor)) {
    await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'reset_not_owner');
    throw AppError.forbidden('Only the company owner can reset the closing date password.', 'CLOSING_PASSWORD_OWNER_REQUIRED');
  }
  if (input.newPassword !== null) assertNewClosingPassword(input.newPassword);

  const accountPassword = input.accountPassword;
  let method: 'account_password' | 'sso_session';
  if (accountPassword === undefined) {
    if (await resetNeedsAccountPassword(actor)) {
      await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'reset_account_password_missing');
      throw accountPasswordRequired();
    }
    method = 'sso_session';
  } else {
    const user = actor.userId
      ? await db.query.users.findFirst({ where: eq(users.id, actor.userId), columns: { passwordHash: true } })
      : undefined;
    // A malformed stored hash counts as wrong.
    const ok = !!user?.passwordHash && accountPassword.length > 0
      && await bcrypt.compare(accountPassword, user.passwordHash).catch(() => false);
    if (!ok) {
      // Outside the write transaction so the failed attempt stays recorded.
      await auditLog(tenantId, 'update', 'closing_password_reset_failed', companyId, null, null, actor.userId);
      throw accountPasswordInvalid();
    }
    method = 'account_password';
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
      { closingDateProtected: wasSet }, { closingDateProtected: hash !== null, method }, actor.userId, tx);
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
 * U-229, closing-date-editors-v1: only the people canChangeClosingDate
 * allows may change the date (403 CLOSING_DATE_ADMIN_ONLY, audited, checked
 * before any password). With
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
  // closing-date-editors-v1: one rule for both routes (canChangeClosingDate).
  const admin = await canChangeClosingDate(tenantId, actor);
  if (!admin && opts.dateChanges !== false) {
    await auditClosingPasswordFailed(tenantId, companyId, actor.userId, 'closing_date_not_admin');
    throw closingDateChangeRefused();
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
