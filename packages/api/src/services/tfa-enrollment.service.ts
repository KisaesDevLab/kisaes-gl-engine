// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema/index.js';
import { whilePasswordIs } from '../desktop/main-admin-account.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import * as tfaConfigService from './tfa-config.service.js';
import * as tfaService from './tfa.service.js';
import { env } from '../config/env.js';
import { encrypt, decrypt } from '../utils/encryption.js';
import { wrongPassword } from './desktop-recovery-key.service.js';

/**
 * The caller as they were when their password was checked (desktop; the route
 * does it for every change that takes one). Absent on the server.
 */
export type CheckedUser = { id: string; passwordHash: string };

/**
 * Writes the caller's two-step settings; on the desktop only while the
 * password that was checked is still theirs (else 400 INVALID_CURRENT_PASSWORD).
 */
async function saveTwoStep(userId: string, set: Partial<typeof users.$inferInsert>, checked: CheckedUser | undefined): Promise<void> {
  const rows = await db.update(users).set({ ...set, updatedAt: new Date() })
    .where(checked ? whilePasswordIs(checked) : eq(users.id, userId)).returning({ id: users.id });
  if (checked && rows.length === 0) throw wrongPassword();
}

// Column name includes "Encrypted" but earlier versions stored the raw
// TOTP secret. We now encrypt at rest and decrypt on verify. To remain
// compatible with pre-hardening rows that are still plaintext (not yet
// re-enrolled), decryption silently falls back to the input. This lets
// users keep using their existing TOTP generator; next re-enrol writes
// the encrypted form.
function decryptTotpSecret(stored: string): string {
  try {
    return decrypt(stored);
  } catch {
    return stored;
  }
}

function generateRecoveryCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) {
    code += chars[bytes[i]! % chars.length];
  }
  return code.slice(0, 4) + '-' + code.slice(4);
}

async function generateRecoveryCodes(): Promise<{ plaintext: string[]; hashes: string[] }> {
  const codes: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < 10; i++) {
    const code = generateRecoveryCode();
    codes.push(code);
    hashes.push(await bcrypt.hash(code.replace(/-/g, ''), env.BCRYPT_ROUNDS));
  }
  return { plaintext: codes, hashes };
}

export async function enableTfa(userId: string, checked?: CheckedUser): Promise<string[]> {
  const available = await tfaConfigService.isTfaAvailable();
  if (!available) throw AppError.badRequest('Two-factor authentication is not enabled for this system');

  const { plaintext, hashes } = await generateRecoveryCodes();

  const before = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!before) throw AppError.notFound('User not found');
  // Login step-up only accepts ENROLLED methods (assertLoginTfaMethodAllowed),
  // so "enabled with no method yet" would be a hard lockout (recovery codes
  // only) if the user closes the page before adding one. Seed email — the
  // method that needs no further setup — when the instance allows it; the
  // user can still add TOTP/SMS and remove email afterwards.
  const hadMethods = (before.tfaMethods || '').split(',').filter(Boolean).length > 0;
  const seedEmail = !hadMethods && await tfaConfigService.isMethodAvailable('email');

  await saveTwoStep(userId, {
    tfaEnabled: true,
    tfaRecoveryCodesEncrypted: JSON.stringify(hashes),
    tfaRecoveryCodesRemaining: 10,
    ...(seedEmail ? { tfaMethods: 'email' } : {}),
  }, checked);

  await auditLog(before.tenantId, 'create', 'tfa_enabled', userId, null, null, userId);
  if (seedEmail) await auditLog(before.tenantId, 'create', 'tfa_method_added', userId, null, { method: 'email', seeded: true }, userId);

  return plaintext;
}

export async function disableTfa(userId: string, password: string, checked?: CheckedUser): Promise<void> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) throw AppError.unauthorized('Invalid password');

  await saveTwoStep(userId, tfaService.TWO_STEP_OFF, checked);

  await tfaService.revokeAllDevices(userId);
  await auditLog(user.tenantId, 'create', 'tfa_disabled', userId, null, null, userId);
}

function addMethod(current: string, method: string): string {
  const methods = current.split(',').filter(Boolean);
  if (!methods.includes(method)) methods.push(method);
  return methods.join(',');
}

function removeMethod(current: string, method: string): string {
  return current.split(',').filter((m) => m && m !== method).join(',');
}

export async function addEmailMethod(userId: string, checked?: CheckedUser): Promise<void> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  await saveTwoStep(userId, {
    tfaMethods: addMethod(user.tfaMethods || '', 'email'),
  }, checked);

  await auditLog(user.tenantId, 'create', 'tfa_method_added', userId, null, { method: 'email' }, userId);
}

export async function addSmsMethod(userId: string, phoneNumber: string, checked?: CheckedUser): Promise<void> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  await saveTwoStep(userId, {
    tfaPhone: phoneNumber,
    tfaPhoneVerified: false,
  }, checked);

  // Send verification code
  await tfaService.generateAndSendCode(userId, 'sms');
}

export async function verifySmsSetup(userId: string, code: string, checked?: CheckedUser): Promise<boolean> {
  const result = await tfaService.verifyCode(userId, code, 'sms');
  if (!result.valid) return false;

  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) return false;

  await saveTwoStep(userId, {
    tfaPhoneVerified: true,
    tfaMethods: addMethod(user.tfaMethods || '', 'sms'),
  }, checked);

  await auditLog(user.tenantId, 'create', 'tfa_method_added', userId, null, { method: 'sms' }, userId);
  return true;
}

export async function addTotpMethod(userId: string, checked?: CheckedUser): Promise<{ secret: string; qrUri: string }> {
  const { generateSecret, generateURI, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
  const plugins = { crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() };
  const secret = generateSecret(plugins);

  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  await saveTwoStep(userId, {
    // AES-256-GCM at rest via utils/encryption.encrypt. DB compromise
    // no longer yields every user's TOTP generator.
    tfaTotpSecretEncrypted: encrypt(secret),
    tfaTotpVerified: false,
  }, checked);

  const qrUri = generateURI({ label: user.email, issuer: 'Vibe MyBooks', secret });
  return { secret, qrUri };
}

export async function verifyTotpSetup(userId: string, code: string, checked?: CheckedUser): Promise<boolean> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user || !user.tfaTotpSecretEncrypted) return false;

  const { verifySync, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
  const plugins = { crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() };
  const secret = decryptTotpSecret(user.tfaTotpSecretEncrypted);
  const result = verifySync({ token: code, secret, epochTolerance: 30, ...plugins });
  const valid = result.valid;
  if (!valid) return false;

  await saveTwoStep(userId, {
    tfaTotpVerified: true,
    tfaMethods: addMethod(user.tfaMethods || '', 'totp'),
    // Record the accepted step so the enrolment code can't be replayed at
    // the login step-up a moment later (tfa.service replay guard).
    tfaTotpLastStep: (result as { timeStep?: number }).timeStep ?? null,
  }, checked);

  await auditLog(user.tenantId, 'create', 'tfa_method_added', userId, null, { method: 'totp' }, userId);
  return true;
}

export async function removeMethodFromUser(userId: string, method: string, checked?: CheckedUser): Promise<void> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  const updates: any = {
    tfaMethods: removeMethod(user.tfaMethods || '', method),
  };

  if (method === 'sms') { updates.tfaPhone = null; updates.tfaPhoneVerified = false; }
  if (method === 'totp') { updates.tfaTotpSecretEncrypted = null; updates.tfaTotpVerified = false; }

  // Auto-disable TFA if no methods left
  if (updates.tfaMethods === '') updates.tfaEnabled = false;

  await saveTwoStep(userId, updates, checked);

  await auditLog(user.tenantId, 'create', 'tfa_method_removed', userId, null, { method }, userId);
}

export async function regenerateRecoveryCodes(userId: string, password: string, checked?: CheckedUser): Promise<string[]> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) throw AppError.unauthorized('Invalid password');

  const { plaintext, hashes } = await generateRecoveryCodes();

  await saveTwoStep(userId, {
    tfaRecoveryCodesEncrypted: JSON.stringify(hashes),
    tfaRecoveryCodesRemaining: 10,
  }, checked);

  return plaintext;
}

export async function setPreferredMethod(userId: string, method: string): Promise<void> {
  await db.update(users).set({ tfaPreferredMethod: method, updatedAt: new Date() }).where(eq(users.id, userId));
}

export async function getTfaStatus(userId: string) {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');
  const config = await tfaConfigService.getConfig();

  return {
    systemEnabled: config.isEnabled,
    userEnabled: user.tfaEnabled || false,
    methods: (user.tfaMethods || '').split(',').filter(Boolean),
    preferredMethod: user.tfaPreferredMethod,
    phoneMasked: user.tfaPhone ? user.tfaPhone.replace(/^(.*)(.{4})$/, '***$2') : null,
    totpConfigured: user.tfaTotpVerified || false,
    recoveryCodesRemaining: user.tfaRecoveryCodesRemaining || 0,
    allowedMethods: config.allowedMethods,
    trustDeviceEnabled: config.trustDeviceEnabled,
    trustDeviceDurationDays: config.trustDeviceDurationDays,
  };
}
