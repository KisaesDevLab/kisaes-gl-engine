// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, sessions, companies, accounts, tfaConfig, tfaCodes, tfaTrustedDevices } from '../db/schema/index.js';
import { auditLog } from '../db/schema/index.js';
import * as authService from './auth.service.js';
import * as tfaService from './tfa.service.js';
import * as tfaEnrollment from './tfa-enrollment.service.js';
import * as tfaConfigService from './tfa-config.service.js';

// Every fixture user in this file is registered with this fixed email
// (see createTestUser); cleanup scopes to the user/tenant rows that
// email owns instead of truncating shared tables, so concurrently
// running suites keep their data.
const TEST_EMAIL = 'tfa-test@example.com';

async function cleanDb() {
  const testUsers = await db
    .select({ id: users.id, tenantId: users.tenantId })
    .from(users)
    .where(eq(users.email, TEST_EMAIL));
  const userIds = testUsers.map((u) => u.id);
  const tenantIds = testUsers.map((u) => u.tenantId);

  if (userIds.length > 0) {
    // tfa_codes / tfa_trusted_devices have no tenant_id — keyed by user_id.
    await db.delete(tfaTrustedDevices).where(inArray(tfaTrustedDevices.userId, userIds));
    await db.delete(tfaCodes).where(inArray(tfaCodes.userId, userIds));
  }
  // global table — no tenant column; suites share it by design
  await db.delete(tfaConfig);
  if (tenantIds.length > 0) {
    await db.delete(auditLog).where(inArray(auditLog.tenantId, tenantIds));
    await db.delete(accounts).where(inArray(accounts.tenantId, tenantIds));
    await db.delete(companies).where(inArray(companies.tenantId, tenantIds));
  }
  if (userIds.length > 0) {
    // sessions has no tenant_id — keyed by user_id.
    await db.delete(sessions).where(inArray(sessions.userId, userIds));
  }
  if (tenantIds.length > 0) {
    await db.delete(users).where(inArray(users.tenantId, tenantIds));
    await db.delete(tenants).where(inArray(tenants.id, tenantIds));
  }
}

async function createTestUser() {
  const result = await authService.register({
    email: 'tfa-test@example.com',
    password: 'password123',
    displayName: 'TFA Test User',
    companyName: 'TFA Test Co',
  });
  return result;
}

async function enableSystemTfa() {
  await tfaConfigService.updateConfig({ isEnabled: true, allowedMethods: ['email', 'totp'] });
}

describe('TFA Config Service', () => {
  beforeEach(async () => { await cleanDb(); });
  afterEach(async () => { await cleanDb(); });

  it('should create default config on first access', async () => {
    const config = await tfaConfigService.getConfig();
    expect(config.isEnabled).toBe(false);
    expect(config.allowedMethods).toContain('email');
    expect(config.allowedMethods).toContain('totp');
  });

  it('should enable/disable 2FA system-wide', async () => {
    await tfaConfigService.updateConfig({ isEnabled: true });
    let config = await tfaConfigService.getConfig();
    expect(config.isEnabled).toBe(true);

    await tfaConfigService.updateConfig({ isEnabled: false });
    config = await tfaConfigService.getConfig();
    expect(config.isEnabled).toBe(false);
  });

  it('should update allowed methods', async () => {
    await tfaConfigService.updateConfig({ allowedMethods: ['email', 'sms', 'totp'] });
    const config = await tfaConfigService.getConfig();
    expect(config.allowedMethods).toEqual(['email', 'sms', 'totp']);
  });

  it('should report availability correctly', async () => {
    expect(await tfaConfigService.isTfaAvailable()).toBe(false);
    await tfaConfigService.updateConfig({ isEnabled: true });
    expect(await tfaConfigService.isTfaAvailable()).toBe(true);
  });
});

describe('TFA Enrollment Service', () => {
  beforeEach(async () => { await cleanDb(); });
  afterEach(async () => { await cleanDb(); });

  it('should enable 2FA and return recovery codes', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();

    const codes = await tfaEnrollment.enableTfa(user.id);
    expect(codes).toHaveLength(10);
    codes.forEach((code: string) => {
      expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    });

    const status = await tfaEnrollment.getTfaStatus(user.id);
    expect(status.userEnabled).toBe(true);
    expect(status.recoveryCodesRemaining).toBe(10);
  });

  it('should reject enable when system 2FA is disabled', async () => {
    const { user } = await createTestUser();
    await expect(tfaEnrollment.enableTfa(user.id)).rejects.toThrow(/not enabled/);
  });

  it('should add and remove email method', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaEnrollment.enableTfa(user.id);

    await tfaEnrollment.addEmailMethod(user.id);
    let status = await tfaEnrollment.getTfaStatus(user.id);
    expect(status.methods).toContain('email');

    await tfaEnrollment.removeMethodFromUser(user.id, 'email');
    status = await tfaEnrollment.getTfaStatus(user.id);
    expect(status.methods).not.toContain('email');
  });

  it('should set up and verify TOTP', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaEnrollment.enableTfa(user.id);

    const { secret, qrUri } = await tfaEnrollment.addTotpMethod(user.id);
    expect(secret).toBeTruthy();
    expect(qrUri).toContain('otpauth://');

    // Generate a valid TOTP code
    const { generateSync, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const plugins = { crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() };
    const code = generateSync({ secret, ...plugins });

    const ok = await tfaEnrollment.verifyTotpSetup(user.id, code);
    expect(ok).toBe(true);

    const status = await tfaEnrollment.getTfaStatus(user.id);
    expect(status.methods).toContain('totp');
    expect(status.totpConfigured).toBe(true);
  });

  it('should disable 2FA with correct password', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaEnrollment.enableTfa(user.id);

    await tfaEnrollment.disableTfa(user.id, 'password123');
    const status = await tfaEnrollment.getTfaStatus(user.id);
    expect(status.userEnabled).toBe(false);
    expect(status.methods).toHaveLength(0);
  });

  it('should reject disable with wrong password', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaEnrollment.enableTfa(user.id);

    await expect(tfaEnrollment.disableTfa(user.id, 'wrongpassword')).rejects.toThrow(/Invalid password/);
  });

  it('should regenerate recovery codes', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    const originalCodes = await tfaEnrollment.enableTfa(user.id);

    const newCodes = await tfaEnrollment.regenerateRecoveryCodes(user.id, 'password123');
    expect(newCodes).toHaveLength(10);
    // New codes should be different from original
    expect(newCodes).not.toEqual(originalCodes);
  });
});

describe('TFA Core Service', () => {
  beforeEach(async () => { await cleanDb(); });
  afterEach(async () => { await cleanDb(); });

  it('should not require 2FA when system is disabled', async () => {
    const { user } = await createTestUser();
    const result = await tfaService.checkTfaRequired(user.id);
    expect(result.required).toBe(false);
  });

  it('should not require 2FA when user has not enabled it', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    const result = await tfaService.checkTfaRequired(user.id);
    expect(result.required).toBe(false);
  });

  it('should require 2FA when enabled for user', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaEnrollment.enableTfa(user.id);
    await tfaEnrollment.addEmailMethod(user.id);

    const result = await tfaService.checkTfaRequired(user.id);
    expect(result.required).toBe(true);
    expect(result.methods).toContain('email');
  });

  it('should generate TFA token and verify it', () => {
    const token = tfaService.generateTfaToken('test-user-id');
    expect(token).toBeTruthy();

    const payload = tfaService.verifyTfaToken(token);
    expect(payload).not.toBeNull();
    expect(payload!.userId).toBe('test-user-id');
  });

  it('should reject invalid TFA token', () => {
    const payload = tfaService.verifyTfaToken('invalid-token');
    expect(payload).toBeNull();
  });

  it('should verify TOTP code correctly', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaEnrollment.enableTfa(user.id);

    const { secret } = await tfaEnrollment.addTotpMethod(user.id);
    const { generateSync, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const plugins = { crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() };
    const code = generateSync({ secret, ...plugins });
    await tfaEnrollment.verifyTotpSetup(user.id, code);

    // Now verify through the core service. The enrolment code's time-step
    // is now consumed (replay guard), so use the NEXT step's code — a real
    // authenticator would show it 30 s later.
    const freshCode = generateSync({ secret, epoch: Math.floor(Date.now() / 1000) + 30, ...plugins });
    const result = await tfaService.verifyCode(user.id, freshCode, 'totp');
    expect(result.valid).toBe(true);
    // And the same code a second time is refused.
    const replay = await tfaService.verifyCode(user.id, freshCode, 'totp');
    expect(replay.valid).toBe(false);
  });

  it('should reject invalid TOTP code', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaEnrollment.enableTfa(user.id);

    const { secret } = await tfaEnrollment.addTotpMethod(user.id);
    const { generateSync, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const plugins = { crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() };
    const code = generateSync({ secret, ...plugins });
    await tfaEnrollment.verifyTotpSetup(user.id, code);

    const result = await tfaService.verifyCode(user.id, '000000', 'totp');
    expect(result.valid).toBe(false);
    expect(result.remainingAttempts).toBeDefined();
  });

  it('should lock out after max failed attempts', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaConfigService.updateConfig({ maxAttempts: 3, lockoutDurationMinutes: 15 });
    await tfaEnrollment.enableTfa(user.id);

    const { secret } = await tfaEnrollment.addTotpMethod(user.id);
    const { generateSync, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const plugins = { crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() };
    const code = generateSync({ secret, ...plugins });
    await tfaEnrollment.verifyTotpSetup(user.id, code);

    // Fail 3 times
    for (let i = 0; i < 3; i++) {
      await tfaService.verifyCode(user.id, '000000', 'totp');
    }

    // Should be locked
    const result = await tfaService.verifyCode(user.id, '000000', 'totp');
    expect(result.valid).toBe(false);
    expect(result.lockedUntil).toBeDefined();
  });

  it('should verify and consume recovery code', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    const codes = await tfaEnrollment.enableTfa(user.id);

    const firstCode = codes[0]!;
    const ok = await tfaService.verifyRecoveryCode(user.id, firstCode);
    expect(ok).toBe(true);

    const status = await tfaEnrollment.getTfaStatus(user.id);
    expect(status.recoveryCodesRemaining).toBe(9);

    // Same code should not work again
    const reuse = await tfaService.verifyRecoveryCode(user.id, firstCode);
    expect(reuse).toBe(false);
  });

  it('should reject invalid recovery code', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaEnrollment.enableTfa(user.id);

    const ok = await tfaService.verifyRecoveryCode(user.id, 'XXXX-XXXX');
    expect(ok).toBe(false);
  });
});

// "Trust this device" was removed (0.9.247): the fingerprint was browser,
// screen and time zone text, so it could be guessed or copied. A stored
// device never skips the second step, nothing new is stored, and the list
// and revoke calls still work on devices stored before.
describe('TFA Trusted Devices (removed)', () => {
  beforeEach(async () => { await cleanDb(); });
  afterEach(async () => { await cleanDb(); });

  /** A device as an older version stored it. */
  async function storeDevice(userId: string, fingerprint: string, deviceName = 'Chrome/120', days = 30) {
    await db.insert(tfaTrustedDevices).values({
      userId, deviceName, ipAddress: '192.168.1.1',
      deviceFingerprintHash: crypto.createHash('sha256').update(fingerprint).digest('hex'),
      expiresAt: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
    });
  }

  it('a stored, unexpired trusted device with the matching fingerprint still gets the 2FA step', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaEnrollment.enableTfa(user.id);
    await tfaEnrollment.addEmailMethod(user.id);
    await storeDevice(user.id, 'fingerprint-abc');
    expect((await tfaConfigService.getConfig()).trustDeviceEnabled).toBe(true);

    const result = await tfaService.checkTfaRequired(user.id, 'fingerprint-abc');
    expect(result.required).toBe(true);
    expect(result.methods).toContain('email');
  });

  it('trustDevice stores nothing', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await tfaService.trustDevice(user.id, 'fingerprint-abc', 'Chrome/120', '192.168.1.1');
    expect(await db.select().from(tfaTrustedDevices).where(eq(tfaTrustedDevices.userId, user.id))).toHaveLength(0);
  });

  it('lists devices stored before, and revokes one', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await storeDevice(user.id, 'fingerprint-abc');
    const devices = await tfaService.listTrustedDevices(user.id);
    expect(devices).toHaveLength(1);
    expect(devices[0]!.deviceName).toBe('Chrome/120');
    await tfaService.revokeDevice(user.id, devices[0]!.id);
    expect(await tfaService.listTrustedDevices(user.id)).toHaveLength(0);
  });

  it('should revoke all devices', async () => {
    const { user } = await createTestUser();
    await enableSystemTfa();
    await storeDevice(user.id, 'fp-1', 'Chrome');
    await storeDevice(user.id, 'fp-2', 'Firefox');
    expect(await tfaService.listTrustedDevices(user.id)).toHaveLength(2);

    await tfaService.revokeAllDevices(user.id);
    expect(await tfaService.listTrustedDevices(user.id)).toHaveLength(0);
  });
});

describe('TFA login-step method gate (2026-08-18 review)', () => {
  beforeEach(async () => { await cleanDb(); });
  afterEach(async () => { await cleanDb(); });

  it('only enrolled methods may complete a login; magic-link handoffs never accept email', async () => {
    const { user } = await createTestUser();
    // Enrolled with TOTP only.
    await db.update(users).set({ tfaEnabled: true, tfaMethods: 'totp' }).where(eq(users.id, user.id));

    await expect(tfaService.assertLoginTfaMethodAllowed(user.id, 'email', 'password')).rejects.toMatchObject({ code: 'TFA_METHOD_NOT_ALLOWED' });
    await expect(tfaService.assertLoginTfaMethodAllowed(user.id, 'sms', 'password')).rejects.toMatchObject({ code: 'TFA_METHOD_NOT_ALLOWED' });
    await expect(tfaService.assertLoginTfaMethodAllowed(user.id, 'totp', 'password')).resolves.toBeUndefined();

    // Even when email IS enrolled, a magic-link-originated handoff can't use it.
    await db.update(users).set({ tfaMethods: 'email,totp' }).where(eq(users.id, user.id));
    await expect(tfaService.assertLoginTfaMethodAllowed(user.id, 'email', 'password')).resolves.toBeUndefined();
    await expect(tfaService.assertLoginTfaMethodAllowed(user.id, 'email', 'magic_link')).rejects.toMatchObject({ code: 'TFA_METHOD_NOT_ALLOWED' });
    await expect(tfaService.assertLoginTfaMethodAllowed(user.id, 'totp', 'magic_link')).resolves.toBeUndefined();
  });

  it('tfa tokens carry their origin', () => {
    const t1 = tfaService.verifyTfaToken(tfaService.generateTfaToken('00000000-0000-0000-0000-000000000001'));
    expect(t1?.origin).toBe('password');
    const t2 = tfaService.verifyTfaToken(tfaService.generateTfaToken('00000000-0000-0000-0000-000000000001', 'magic_link'));
    expect(t2?.origin).toBe('magic_link');
  });
});
