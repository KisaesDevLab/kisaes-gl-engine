// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users, passkeys, tfaConfig } from '../db/schema/index.js';
import * as tfaConfigService from './tfa-config.service.js';
import { isSmtpConfigured } from './system-email.service.js';
import { isDesktop } from '../desktop/profile.js';

// ─── Cached System Capabilities ────────────────────────────────

let cachedCapabilities: { smtpReady: boolean; smsReady: boolean; ts: number } | null = null;
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

export function invalidateCapabilitiesCache() {
  cachedCapabilities = null;
}

export async function getSystemCapabilities() {
  if (cachedCapabilities && Date.now() - cachedCapabilities.ts < CACHE_TTL) {
    return { ...cachedCapabilities, passkeysSupported: true, totpSupported: true };
  }

  const smtpReady = await isSmtpConfigured();
  const config = await tfaConfigService.getConfig();
  const smsReady = config.smsConfigured;

  cachedCapabilities = { smtpReady, smsReady, ts: Date.now() };
  return { smtpReady, smsReady, passkeysSupported: true, totpSupported: true };
}

// ─── Effective Methods (admin toggles × infrastructure) ────────

export async function getEffectiveLoginMethods() {
  // The desktop app offers the password only, whatever the settings say.
  if (isDesktop()) return { password: true, magicLink: false, passkey: false };
  const caps = await getSystemCapabilities();
  const config = await getPasswordlessConfig();

  return {
    password: true,
    magicLink: config.magicLinkEnabled && caps.smtpReady,
    passkey: config.passkeysEnabled,
  };
}

export async function getEffective2faMethods() {
  const caps = await getSystemCapabilities();
  const config = await tfaConfigService.getConfig();

  const methods: string[] = [];
  if (config.allowedMethods.includes('email') && caps.smtpReady) methods.push('email');
  if (config.allowedMethods.includes('sms') && caps.smsReady) methods.push('sms');
  if (config.allowedMethods.includes('totp')) methods.push('totp');
  return methods;
}

// ─── User-Specific Method Availability ─────────────────────────

export async function getUserAvailableMethods(userId: string) {
  const loginMethods = await getEffectiveLoginMethods();
  const tfaMethods = await getEffective2faMethods();

  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) return { loginMethods: { password: true, magicLink: false, passkey: false }, tfaMethods: [], preferredLogin: 'password' as const, preferredTfa: null };

  const userTfaMethods = (user.tfaMethods || '').split(',').filter(Boolean);
  const passkeyCount = (await db.select({ id: passkeys.id }).from(passkeys).where(eq(passkeys.userId, userId))).length;

  // Filter login methods by user state. Magic-link is available to any active
  // user whenever the system offers it — no per-user opt-in or second-factor
  // prerequisite (a user WITH TOTP/SMS still completes it on verify).
  const userLoginMethods = {
    password: true,
    magicLink: loginMethods.magicLink,
    passkey: loginMethods.passkey && passkeyCount > 0,
  };

  // Filter 2FA methods by user setup
  const userTfa = tfaMethods.filter((m) => {
    if (m === 'email') return userTfaMethods.includes('email');
    if (m === 'sms') return userTfaMethods.includes('sms') && user.tfaPhoneVerified;
    if (m === 'totp') return userTfaMethods.includes('totp') && user.tfaTotpVerified;
    return false;
  });

  return {
    loginMethods: userLoginMethods,
    tfaMethods: userTfa,
    preferredLogin: user.preferredLoginMethod || 'password',
    preferredTfa: user.tfaPreferredMethod || userTfa[0] || null,
  };
}

// ─── Public Auth Methods Endpoint Data ─────────────────────────

export async function getAuthMethods(email?: string) {
  const loginMethods = await getEffectiveLoginMethods();
  const caps = await getSystemCapabilities();
  const config = await tfaConfigService.getConfig();

  // The response shape is fixed regardless of whether the caller supplied
  // an email, whether that email is registered, and whether that account
  // has passkeys. Previously, registered emails got two extra fields
  // (`userHasPasskeys`, `userPreferredMethod`) appended — which turned the
  // endpoint into a reliable email-enumeration oracle. Always return the
  // same keys with safe defaults; only mutate the values we've decided are
  // safe to disclose (currently: none).
  // Turnstile site key is safe to expose to the browser — it's the
  // public half of the pair (the secret lives server-side). Admin-UI
  // writes land in system_settings; env is the fallback so an
  // airgapped first-boot still works. `disabled` or empty either way
  // means "no widget on the login page", which aligns with the
  // server-side verifier's skip-on-disabled path.
  let turnstileSiteKey: string | null = null;
  let registrationEnabled = true;
  try {
    const { getSetting } = await import('./admin.service.js');
    const { SystemSettingsKeys } = await import('../constants/system-settings-keys.js');
    const [siteKeyValue, registrationValue] = await Promise.all([
      getSetting(SystemSettingsKeys.TURNSTILE_SITE_KEY),
      getSetting(SystemSettingsKeys.REGISTRATION_ENABLED),
    ]);
    if (siteKeyValue && siteKeyValue !== 'disabled') turnstileSiteKey = siteKeyValue;
    // Default ON when the row is absent so existing installs keep their
    // current open-registration behavior. Only an explicit 'false'
    // disables sign-up.
    if (registrationValue === 'false') registrationEnabled = false;
  } catch {
    // DB unreachable — fall through to env / defaults.
  }
  if (!turnstileSiteKey) {
    const rawSiteKey = process.env['TURNSTILE_SITE_KEY'];
    turnstileSiteKey = rawSiteKey && rawSiteKey !== 'disabled' ? rawSiteKey : null;
  }

  const base = {
    loginMethods: {
      password: true,
      magicLink: loginMethods.magicLink,
      passkey: loginMethods.passkey,
    },
    tfaAvailable: config.isEnabled,
    smtpReady: caps.smtpReady,
    smsReady: caps.smsReady,
    userHasPasskeys: false,
    userPreferredMethod: 'password' as string,
    turnstileSiteKey,
    // Surfaced so LoginPage can hide the "Don't have an account? Sign up"
    // link when an admin has disabled public registration. Server-side
    // enforcement still happens in POST /api/v1/auth/register — this
    // field only governs the UI affordance.
    registrationEnabled,
  };

  if (!email) return base;

  // Touch the DB either way so timing matches when the email is / isn't
  // registered. The result is intentionally discarded — see note above.
  await db.query.users.findFirst({ where: eq(users.email, email.trim().toLowerCase()) });
  return base;
}

// ─── Public registration toggle ────────────────────────────────

/**
 * Whether public sign-up via /api/v1/auth/register is allowed. Reads
 * the `registration_enabled` setting from system_settings; defaults
 * `true` when the row is absent or when the DB is unreachable so that
 * upgrades and degraded-DB scenarios don't accidentally lock anyone
 * out of registering. Only an explicit `'false'` value disables it.
 */
export async function isRegistrationEnabled(): Promise<boolean> {
  try {
    const { getSetting } = await import('./admin.service.js');
    const { SystemSettingsKeys } = await import('../constants/system-settings-keys.js');
    const value = await getSetting(SystemSettingsKeys.REGISTRATION_ENABLED);
    return value !== 'false';
  } catch {
    return true;
  }
}

// ─── Helper to get passwordless config ─────────────────────────

async function getPasswordlessConfig() {
  const config = await db.query.tfaConfig.findFirst();
  return {
    passkeysEnabled: config?.passkeysEnabled || false,
    magicLinkEnabled: config?.magicLinkEnabled || false,
    magicLinkExpiryMinutes: config?.magicLinkExpiryMinutes || 15,
    magicLinkMaxAttempts: config?.magicLinkMaxAttempts || 3,
  };
}

export { getPasswordlessConfig };
