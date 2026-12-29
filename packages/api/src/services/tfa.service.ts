// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import crypto from 'crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { eq, and, or, isNull, lt, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../db/index.js';
import { users, tfaCodes, tfaTrustedDevices } from '../db/schema/index.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import * as tfaConfigService from './tfa-config.service.js';
import * as systemEmail from './system-email.service.js';
import { auditLog } from '../middleware/audit.js';
import { lockCheckedPassword, passwordFingerprint, whilePasswordIs } from '../desktop/main-admin-account.js';
import { isDesktop } from '../desktop/profile.js';

// ─── Code Generation & Verification ────────────────────────────

function generateCode(length: number = 6): string {
  const max = Math.pow(10, length);
  const code = crypto.randomInt(0, max);
  return String(code).padStart(length, '0');
}

/**
 * Whether sign-in needs the second step. `_deviceFingerprint` is accepted for
 * older callers and ignored: "trusted devices" were removed (0.9.247). The
 * fingerprint was browser, screen size and time zone text, so anyone holding
 * the password could send it and skip the second step.
 */
export async function checkTfaRequired(userId: string, _deviceFingerprint?: string): Promise<{
  required: boolean;
  methods?: string[];
  preferredMethod?: string;
  phoneMasked?: string;
  emailMasked?: string;
}> {
  const config = await tfaConfigService.getConfig();
  if (!config.isEnabled) return { required: false };

  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user || !user.tfaEnabled) return { required: false };

  let methods = (user.tfaMethods || '').split(',').filter(Boolean);
  if (methods.length === 0) {
    // Enabled but never finished enrolling (pre-seeding rows, or an
    // abandoned setup): the login gate only accepts enrolled methods, so
    // fall back to — and persist — email when the instance allows it,
    // exactly the method that used to be the implicit default. Otherwise
    // the user is left with recovery codes only (as before).
    if (config.allowedMethods.includes('email')) {
      methods = ['email'];
      await db.update(users).set({ tfaMethods: 'email', updatedAt: new Date() }).where(whilePasswordIs(user));
    }
  }
  const emailMasked = user.email.replace(/^(.{1,2})(.*)(@.*)$/, '$1***$3');
  const phoneMasked = user.tfaPhone ? user.tfaPhone.replace(/^(.*)(.{4})$/, '***$2') : undefined;

  return {
    required: true,
    methods,
    preferredMethod: user.tfaPreferredMethod || methods[0],
    phoneMasked,
    emailMasked,
  };
}

// Minimum interval between code issuances for a single user+method. Prevents
// an attacker with a valid tfaToken from spamming SMS/email to exhaust
// quotas, cost us money, or DoS the real user's inbox.
const CODE_ISSUE_MIN_INTERVAL_MS = 30_000;

export async function generateAndSendCode(userId: string, method: 'email' | 'sms'): Promise<{
  method: string;
  destinationMasked: string;
  expiresInSeconds: number;
}> {
  const config = await tfaConfigService.getConfig();
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  // If the user is in a TFA lockout, refuse to issue more codes so an
  // attacker can't keep burning delivery quota while locked out.
  if (user.tfaLockedUntil && new Date() < user.tfaLockedUntil) {
    throw AppError.tooManyRequests('Too many failed attempts. Try again later.');
  }

  // Throttle issuance per user+method so a stolen tfaToken can't spam the
  // user's inbox or rack up SMS cost. Uses the existing codes table as the
  // rate-limit ledger — no extra state needed.
  const [recent] = await db.select({ createdAt: tfaCodes.createdAt })
    .from(tfaCodes)
    .where(and(eq(tfaCodes.userId, userId), eq(tfaCodes.method, method)))
    .orderBy(sql`${tfaCodes.createdAt} DESC`)
    .limit(1);
  if (recent?.createdAt && Date.now() - new Date(recent.createdAt).getTime() < CODE_ISSUE_MIN_INTERVAL_MS) {
    throw AppError.tooManyRequests('Please wait a moment before requesting another code.');
  }

  const code = generateCode(config.codeLength);
  const codeHash = await bcrypt.hash(code, env.BCRYPT_ROUNDS);
  const expiresAt = new Date(Date.now() + config.codeExpirySeconds * 1000);

  // Delete any existing unused codes for this user + method
  await db.delete(tfaCodes).where(and(eq(tfaCodes.userId, userId), eq(tfaCodes.method, method), eq(tfaCodes.used, false)));

  let destination = '';
  if (method === 'email') {
    destination = user.email;
    try {
      const brand = await (async () => {
        try { const { getBranding } = await import('./admin.service.js'); return (await getBranding()).appName; }
        catch { return 'Vibe MyBooks'; }
      })();
      await systemEmail.sendActionEmail({
        to: user.email,
        subject: `Your ${brand} verification code`,
        bodyText: `Your verification code is: ${code}\n\nThis code expires in ${config.codeExpirySeconds / 60} minutes.`,
      });
    } catch {
      await systemEmail.sendPasswordResetEmail(user.email, code); // fallback
    }
  } else if (method === 'sms') {
    if (!user.tfaPhone || !user.tfaPhoneVerified) throw AppError.badRequest('Phone number not verified');
    destination = user.tfaPhone;
    // Send via configured SMS provider
    try {
      const { getSmsProvider } = await import('./sms-providers/index.js');
      const { getRawConfig } = await import('./tfa-config.service.js');
      const rawConfig = await getRawConfig();
      const provider = getSmsProvider(rawConfig);
      const smsBrand = await (async () => {
        try { const { getBranding } = await import('./admin.service.js'); return (await getBranding()).appName; }
        catch { return 'Vibe MyBooks'; }
      })();
      const result = await provider.sendCode(destination, code, smsBrand);
      if (!result.success) throw new Error(result.error || 'SMS send failed');
    } catch (err: any) {
      throw AppError.internal(`Failed to send SMS: ${err.message}`);
    }
  }

  await db.insert(tfaCodes).values({ userId, codeHash, method, destination, expiresAt });

  const masked = method === 'email'
    ? user.email.replace(/^(.{1,2})(.*)(@.*)$/, '$1***$3')
    : destination.replace(/^(.*)(.{4})$/, '***$2');

  return { method, destinationMasked: masked, expiresInSeconds: config.codeExpirySeconds };
}

/**
 * Does a stored TOTP secret look like `encrypt()` output (iv:tag:ciphertext,
 * all base64)? Raw base32 secrets from the pre-hardening build contain no
 * colons, so this cleanly separates "legacy plaintext" from "ciphertext we
 * cannot open with this server's key".
 */
export function looksLikeCiphertext(value: string): boolean {
  const parts = value.split(':');
  if (parts.length !== 3) return false;
  const b64 = /^[A-Za-z0-9+/]+={0,2}$/;
  return parts.every((p) => p.length > 0 && b64.test(p));
}

export async function verifyCode(userId: string, code: string, method: string): Promise<{
  valid: boolean;
  remainingAttempts?: number;
  lockedUntil?: Date;
  /**
   * The stored authenticator secret is ciphertext this server's
   * PLAID_ENCRYPTION_KEY cannot open (restore onto a new host without the
   * recovery key, or a key rotation). No code the user types can ever match,
   * so this is reported as a configuration failure — not counted as a wrong
   * attempt — and the caller tells the user what to do.
   */
  secretUnreadable?: boolean;
}> {
  const config = await tfaConfigService.getConfig();
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  // Check lockout
  if (user.tfaLockedUntil && new Date() < user.tfaLockedUntil) {
    return { valid: false, lockedUntil: user.tfaLockedUntil };
  }

  let isValid = false;

  if (method === 'totp') {
    // Verify TOTP
    if (!user.tfaTotpSecretEncrypted || !user.tfaTotpVerified) {
      return { valid: false, remainingAttempts: config.maxAttempts - (user.tfaFailedAttempts || 0) - 1 };
    }
    try {
      const { verifySync, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
      const { decrypt } = await import('../utils/encryption.js');
      const plugins = { crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() };
      // Stored value is AES-GCM ciphertext. Fall back to raw ONLY for the
      // legacy plaintext shape (pre-hardening build; those rows re-encrypt
      // on re-enrolment). Ciphertext that fails to decrypt means the key
      // changed — silently using the ciphertext as the secret would make
      // every code fail with a misleading "Invalid code".
      let secret: string;
      try {
        secret = decrypt(user.tfaTotpSecretEncrypted);
      } catch {
        if (looksLikeCiphertext(user.tfaTotpSecretEncrypted)) {
          return { valid: false, secretUnreadable: true };
        }
        secret = user.tfaTotpSecretEncrypted;
      }
      const result = verifySync({ token: code, secret, epochTolerance: 30, ...plugins });
      isValid = result.valid;
      // Replay guard: a code is single-use. The verifier tells us which
      // 30-second step matched; refuse anything at or before the last
      // accepted step (RFC 6238 §5.2) and remember the new high-water mark.
      // The high-water mark is advanced with a CONDITIONAL update so two
      // concurrent verifies of the same code can't both pass (the read
      // above is not enough — only the row that actually moved the mark
      // counts as the accepted use).
      if (isValid) {
        const step = (result as { timeStep?: number }).timeStep;
        if (typeof step === 'number') {
          const claimed = await db.update(users)
            .set({ tfaTotpLastStep: step })
            .where(and(whilePasswordIs(user), or(isNull(users.tfaTotpLastStep), lt(users.tfaTotpLastStep, step))))
            .returning({ id: users.id });
          if (claimed.length === 0) isValid = false;
        }
      }
    } catch {
      isValid = false;
    }
  } else {
    // Verify email/SMS code
    const activeCode = await db.query.tfaCodes.findFirst({
      where: and(eq(tfaCodes.userId, userId), eq(tfaCodes.method, method), eq(tfaCodes.used, false)),
    });

    if (!activeCode || new Date() > activeCode.expiresAt) {
      isValid = false;
    } else {
      isValid = await bcrypt.compare(code, activeCode.codeHash);
      if (isValid) {
        await db.update(tfaCodes).set({ used: true, usedAt: new Date() }).where(eq(tfaCodes.id, activeCode.id));
      }
    }
  }

  if (isValid) {
    await db.update(users).set({ tfaFailedAttempts: 0, tfaLockedUntil: null }).where(whilePasswordIs(user));
    return { valid: true };
  }

  // Failed attempt
  const attempts = (user.tfaFailedAttempts || 0) + 1;
  const updates: any = { tfaFailedAttempts: attempts };

  if (attempts >= config.maxAttempts) {
    updates.tfaLockedUntil = new Date(Date.now() + config.lockoutDurationMinutes * 60 * 1000);
    await auditLog(user.tenantId, 'create', 'tfa_lockout', userId, null, { attempts }, userId);
  }

  await db.update(users).set(updates).where(whilePasswordIs(user));

  return {
    valid: false,
    remainingAttempts: Math.max(0, config.maxAttempts - attempts),
    lockedUntil: updates.tfaLockedUntil,
  };
}

export async function verifyRecoveryCode(userId: string, code: string): Promise<boolean> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user || !user.tfaRecoveryCodesEncrypted) return false;

  const codes: string[] = JSON.parse(user.tfaRecoveryCodesEncrypted);
  for (let i = 0; i < codes.length; i++) {
    if (await bcrypt.compare(code.replace(/-/g, ''), codes[i]!)) {
      // Remove used code
      codes.splice(i, 1);
      await db.update(users).set({
        tfaRecoveryCodesEncrypted: JSON.stringify(codes),
        tfaRecoveryCodesRemaining: codes.length,
        tfaFailedAttempts: 0,
        tfaLockedUntil: null,
      }).where(whilePasswordIs(user));
      await auditLog(user.tenantId, 'create', 'tfa_recovery_used', userId, null, { remaining: codes.length }, userId);
      return true;
    }
  }
  return false;
}

// ─── TFA Token (short-lived JWT proving password was correct) ───

// Signed with a key DERIVED from JWT_SECRET (not the raw secret) so a
// tfa-pending handoff can never be presented as any other token family
// and nothing else verifies as a tfa token. authenticate() additionally
// rejects tfa_pending-marked payloads by shape — this is defense in depth.
function tfaTokenSecret(): Buffer {
  return crypto.createHmac('sha256', env.JWT_SECRET).update('tfa-pending').digest();
}

export type TfaTokenOrigin = 'password' | 'magic_link';

/**
 * Short-lived handoff token between first factor and second factor.
 * `origin` records HOW the first factor was proven so the second-factor
 * routes can refuse a same-channel "second" factor: a magic-link login has
 * already proven mailbox control, so an email OTP would be no factor at
 * all — and any tfa token minted from a magic link must not be redeemable
 * through the password-login verify routes with method 'email' either.
 */
export function generateTfaToken(userId: string, origin: TfaTokenOrigin = 'password', checkedPasswordHash?: string): string {
  // Desktop: the token is good for the password of the first step only.
  const pwf = isDesktop() && checkedPasswordHash !== undefined ? { pwf: passwordFingerprint(checkedPasswordHash) } : {};
  return jwt.sign({ userId, tfa_pending: true, origin, ...pwf }, tfaTokenSecret(), { expiresIn: 300 }); // 5 minutes
}

export interface TfaTokenPayload {
  userId: string;
  origin: TfaTokenOrigin;
  /** Desktop: fingerprint of the password the first step was checked against. */
  pwf?: string;
}

export function verifyTfaToken(token: string): TfaTokenPayload | null {
  try {
    const payload = jwt.verify(token, tfaTokenSecret(), { algorithms: ['HS256'] }) as any;
    if (!payload.tfa_pending) return null;
    return {
      userId: payload.userId,
      origin: payload.origin === 'magic_link' ? 'magic_link' : 'password',
      ...(typeof payload.pwf === 'string' ? { pwf: payload.pwf } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * verifyTfaToken for the sign-in routes. Desktop: null too when the password
 * was set anew or the user deactivated since the first step. Looked at before
 * a code is tried, so none is used up; issueSignInSession looks again.
 */
export async function verifySignInTfaToken(token: string): Promise<TfaTokenPayload | null> {
  const payload = verifyTfaToken(token);
  if (!payload || !isDesktop()) return payload;
  const { pwf } = payload;
  return pwf !== undefined && await db.transaction((tx) => lockCheckedPassword(tx, payload.userId, pwf)) ? payload : null;
}

/**
 * Second-factor method gate for the LOGIN step-up routes. Only methods the
 * user has actually enrolled (users.tfa_methods) may be used to complete a
 * login, and a magic-link-originated handoff can never be completed with
 * an email code. Enrollment flows (tfa-enrollment.service) call
 * generateAndSendCode/verifyCode directly and are unaffected.
 */
export async function assertLoginTfaMethodAllowed(userId: string, method: string, origin: TfaTokenOrigin): Promise<void> {
  if (origin === 'magic_link' && method === 'email') {
    throw AppError.badRequest('Email verification is not available for magic link login. Use your authenticator app or SMS.', 'TFA_METHOD_NOT_ALLOWED');
  }
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');
  const enrolled = (user.tfaMethods || '').split(',').map((m) => m.trim()).filter(Boolean);
  if (!enrolled.includes(method)) {
    throw AppError.badRequest('That verification method is not enabled for this account.', 'TFA_METHOD_NOT_ALLOWED');
  }
}

// ─── Turning it off ─────────────────────────────────────────────

/** A users row without two-step sign-in. */
export const TWO_STEP_OFF = {
  tfaEnabled: false,
  tfaMethods: '',
  tfaPreferredMethod: null,
  tfaPhone: null,
  tfaPhoneVerified: false,
  tfaTotpSecretEncrypted: null,
  tfaTotpVerified: false,
  tfaRecoveryCodesEncrypted: null,
  tfaRecoveryCodesRemaining: 0,
  tfaFailedAttempts: 0,
  tfaLockedUntil: null,
} as const;

/**
 * Turns a person's two-step sign-in off in the caller's transaction: every
 * method, the recovery codes, codes not used yet and trusted devices. Whether
 * it was on.
 */
export async function turnOffTwoStepInTx(tx: DbOrTx, userId: string): Promise<boolean> {
  const [was] = await tx.select({ on: users.tfaEnabled }).from(users).where(eq(users.id, userId));
  await tx.update(users).set({ ...TWO_STEP_OFF, tfaTotpLastStep: null }).where(eq(users.id, userId));
  await tx.delete(tfaCodes).where(and(eq(tfaCodes.userId, userId), eq(tfaCodes.used, false)));
  await revokeAllDevices(userId, tx);
  return was?.on === true;
}

// ─── Device Trust ───────────────────────────────────────────────

/**
 * Removed (0.9.247): nothing is stored any more, and a stored device no
 * longer skips the second step (see checkTfaRequired). Kept so older callers
 * still compile. Devices stored before can be listed and revoked below.
 */
export async function trustDevice(_userId: string, _fingerprint: string, _userAgent: string, _ipAddress: string): Promise<void> {
  // Intentionally empty.
}

export async function listTrustedDevices(userId: string) {
  return db.select().from(tfaTrustedDevices)
    .where(and(eq(tfaTrustedDevices.userId, userId), eq(tfaTrustedDevices.isActive, true)));
}

export async function revokeDevice(userId: string, deviceId: string) {
  await db.update(tfaTrustedDevices).set({ isActive: false })
    .where(and(eq(tfaTrustedDevices.userId, userId), eq(tfaTrustedDevices.id, deviceId)));
}

export async function revokeAllDevices(userId: string, exec: DbOrTx = db) {
  await exec.update(tfaTrustedDevices).set({ isActive: false })
    .where(eq(tfaTrustedDevices.userId, userId));
}
