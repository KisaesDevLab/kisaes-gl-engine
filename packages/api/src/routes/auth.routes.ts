// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import { loginSchema, registerSchema, forgotPasswordSchema, resetPasswordSchema, changePasswordSchema, updatePreferencesSchema, createClientSchema } from '@kis-books/shared';
import { validate } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { authenticate, requireSessionAuth } from '../middleware/auth.js';
import * as authService from '../services/auth.service.js';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema/index.js';
import rateLimit from 'express-rate-limit';
import { setRefreshCookie, clearRefreshCookie, readRefreshCookie } from '../utils/refresh-cookie.js';
import { requireTurnstile } from '../utils/turnstile.js';
import { isRegistrationEnabled } from '../services/auth-availability.service.js';
import { getRateLimitStore } from '../utils/rate-limit-store.js';
import { desktopOnly, notInDesktop } from '../desktop/features.js';
import { limiterClientKey, limiterDefaultKey } from '../desktop/lan-context.js';
import * as recoveryKeys from '../services/desktop-recovery-key.service.js';

// Per-IP limiter — the existing loose bound (10 requests / minute from
// the same IP across any auth endpoint). Redis-backed when
// RATE_LIMIT_REDIS=1 so counters survive a container restart; falls
// back to in-memory otherwise.
const authLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10,
  store: getRateLimitStore('auth'),
  keyGenerator: limiterDefaultKey,
  message: { error: { message: 'Too many requests, please try again later', code: 'RATE_LIMIT' } },
});

// Per-account login limiter — see CLOUDFLARE_TUNNEL_PLAN Phase 5.
// Caps the number of login attempts against a single email address to
// 10 in 15 minutes, regardless of how many source IPs they come from.
// Blocks the "spray attack" pattern where a credential-stuffing tool
// rotates through residential proxies to stay under the per-IP bound
// while hammering the same target account. Keyed by normalized email
// from the JSON body; requests without an email fall through to the
// per-IP limiter alone.
const loginAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: getRateLimitStore('login-account'),
  keyGenerator: (req) => {
    const email = (req.body && typeof req.body === 'object' && 'email' in req.body
      ? String((req.body as { email?: string }).email || '')
      : ''
    ).trim().toLowerCase();
    // Prefix so the email namespace can't collide with the IP-keyed
    // limiters sharing the same in-memory store.
    return email ? `account:${email}` : limiterClientKey(req);
  },
  message: {
    error: {
      message: 'Too many login attempts for this account. Wait 15 minutes or use password recovery.',
      code: 'ACCOUNT_RATE_LIMIT',
    },
  },
});

// Per-email forgot-password limiter. Pairs with the per-IP authLimiter
// to stop an attacker rotating residential proxies from triggering a
// mailbox full of reset links for a single victim. Cap is 5 requests
// per hour per email; the existing authLimiter (10/min/IP) catches the
// volumetric case, this one catches the per-victim case.
const forgotPasswordEmailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: getRateLimitStore('forgot-password-email'),
  keyGenerator: (req) => {
    const email = (req.body && typeof req.body === 'object' && 'email' in req.body
      ? String((req.body as { email?: string }).email || '')
      : ''
    ).trim().toLowerCase();
    return email ? `email:${email}` : limiterClientKey(req);
  },
  message: {
    error: {
      message: 'Too many password reset requests for this email. Try again later.',
      code: 'FORGOT_PASSWORD_RATE_LIMIT',
    },
  },
});

// Per-user change-password limiter. The endpoint requires the current
// password, so it is a password-guessing oracle for a logged-in session —
// wrong guesses are deliberately NOT counted toward the login lockout
// (which is admin-unlock-only), so this bound is what stops guessing.
// Runs after authenticate, so req.userId is set.
const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: getRateLimitStore('change-password'),
  keyGenerator: (req) => (req.userId ? `user:${req.userId}` : limiterClientKey(req)),
  message: {
    error: {
      message: 'Too many password change attempts. Try again in 15 minutes.',
      code: 'CHANGE_PASSWORD_RATE_LIMIT',
    },
  },
});

export const authRouter = Router();

// Guard public sign-up. When a super-admin has flipped the
// `registration_enabled` system setting to `'false'`, refuse the
// request before we hit Turnstile / schema validation / the auth
// service. Runs before requireTurnstile so disabled-mode doesn't burn
// a Turnstile token on a request we're going to refuse anyway. The
// LoginPage and RegisterPage SPAs hide the affordance, but the
// server-side check is the security boundary — any client (curl,
// scripted attacker, an older SPA build still rendering the link) is
// stopped here.
async function requireRegistrationEnabled(
  _req: import('express').Request,
  res: import('express').Response,
  next: import('express').NextFunction,
) {
  if (!(await isRegistrationEnabled())) {
    res.status(403).json({
      error: {
        message: 'Public sign-up is disabled. Contact your administrator to request an account.',
        code: 'REGISTRATION_DISABLED',
      },
    });
    return;
  }
  next();
}

authRouter.post('/register', notInDesktop('self-registration; the desktop app creates the owner at first run'), authLimiter, requireRegistrationEnabled, requireTurnstile(), validate(registerSchema), async (req, res) => {
  const result = await authService.register(req.body);
  setRefreshCookie(res, result.tokens.refreshToken);
  res.status(201).json({
    user: sanitizeUser(result.user),
    tokens: { accessToken: result.tokens.accessToken },
  });
});

authRouter.post('/login', authLimiter, loginAccountLimiter, requireTurnstile(), validate(loginSchema), async (req, res) => {
  const result = await authService.login(req.body);

  // Check if 2FA is required
  const tfaService = await import('../services/tfa.service.js');
  const tfaCheck = await tfaService.checkTfaRequired(result.user.id, req.body.deviceFingerprint);

  if (tfaCheck.required) {
    // Don't issue real tokens — return a short-lived tfa_token instead
    const tfaToken = tfaService.generateTfaToken(result.user.id);
    res.json({
      tfa_required: true,
      tfa_token: tfaToken,
      available_methods: tfaCheck.methods,
      preferred_method: tfaCheck.preferredMethod,
      phone_masked: tfaCheck.phoneMasked,
      email_masked: tfaCheck.emailMasked,
    });
    return;
  }

  setRefreshCookie(res, result.tokens.refreshToken);
  res.json({
    user: sanitizeUser(result.user),
    tokens: { accessToken: result.tokens.accessToken },
    accessibleTenants: result.accessibleTenants,
  });
});

// ─── 2FA Verification (during login) ────────────────────────────

authRouter.post('/tfa/verify', authLimiter, async (req, res) => {
  const tfaService = await import('../services/tfa.service.js');
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: { message: 'Missing TFA token' } }); return;
  }

  const payload = tfaService.verifyTfaToken(authHeader.slice(7));
  if (!payload) {
    res.status(401).json({ error: { message: 'Invalid or expired TFA token' } }); return;
  }

  const { code, method, trustDevice, deviceFingerprint } = req.body;

  await tfaService.assertLoginTfaMethodAllowed(payload.userId, String(method ?? ''), payload.origin);
  const result = await tfaService.verifyCode(payload.userId, code, method);
  if (!result.valid && result.secretUnreadable) {
    res.status(409).json({
      error: {
        code: 'TFA_SECRET_UNREADABLE',
        message:
          'Your authenticator secret cannot be read on this server (it was encrypted under a different key, ' +
          'typically after a restore onto a new server). Ask your administrator to run credential recovery with the ' +
          'installation recovery key (Admin → Installation Security), or use a different sign-in method.',
      },
    });
    return;
  }
  if (!result.valid) {
    res.status(400).json({
      error: {
        message: result.lockedUntil ? 'Account temporarily locked' : 'Invalid code',
        remaining_attempts: result.remainingAttempts,
        locked_until: result.lockedUntil,
      },
    });
    return;
  }

  // Trust device if requested
  if (trustDevice && deviceFingerprint) {
    await tfaService.trustDevice(payload.userId, deviceFingerprint, req.headers['user-agent'] || '', req.ip || '');
  }

  // Issue real tokens via the shared helper — this is what enforces
  // MAX_SESSIONS_PER_USER and reads JWT_ACCESS_EXPIRY from env. The
  // prior inline db.insert(sessions) path bypassed both.
  const user = await authService.getMe(payload.userId);
  const accessibleTenants = await authService.getAccessibleTenants(payload.userId);

  const { accessToken, refreshToken } = await authService.issueSession({
    userId: user.id,
    tenantId: user.tenantId,
    role: user.role,
    isSuperAdmin: user.isSuperAdmin || false,
  });

  setRefreshCookie(res, refreshToken);
  res.json({
    user: sanitizeUser(user),
    tokens: { accessToken },
    accessibleTenants,
  });
});

authRouter.post('/tfa/send-code', authLimiter, async (req, res) => {
  const tfaService = await import('../services/tfa.service.js');
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: { message: 'Missing TFA token' } }); return;
  }
  const payload = tfaService.verifyTfaToken(authHeader.slice(7));
  if (!payload) {
    res.status(401).json({ error: { message: 'Invalid or expired TFA token' } }); return;
  }

  await tfaService.assertLoginTfaMethodAllowed(payload.userId, String(req.body.method ?? ''), payload.origin);
  const result = await tfaService.generateAndSendCode(payload.userId, req.body.method);
  res.json({ sent: true, ...result });
});

authRouter.post('/tfa/verify-recovery', authLimiter, async (req, res) => {
  const tfaService = await import('../services/tfa.service.js');
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: { message: 'Missing TFA token' } }); return;
  }
  const payload = tfaService.verifyTfaToken(authHeader.slice(7));
  if (!payload) {
    res.status(401).json({ error: { message: 'Invalid or expired TFA token' } }); return;
  }

  const ok = await tfaService.verifyRecoveryCode(payload.userId, req.body.code);
  if (!ok) {
    res.status(400).json({ error: { message: 'Invalid recovery code' } }); return;
  }

  // Issue real tokens via the shared helper (same as tfa/verify success path).
  const user = await authService.getMe(payload.userId);
  const accessibleTenants = await authService.getAccessibleTenants(payload.userId);
  const { accessToken, refreshToken } = await authService.issueSession({
    userId: user.id,
    tenantId: user.tenantId,
    role: user.role,
    isSuperAdmin: user.isSuperAdmin || false,
  });

  setRefreshCookie(res, refreshToken);
  res.json({
    user: sanitizeUser(user),
    tokens: { accessToken },
    accessibleTenants,
  });
});

authRouter.post('/refresh', async (req, res) => {
  // Refresh token lives in an HttpOnly cookie so it's never exposed to page
  // scripts. We still accept body.refreshToken as a deprecated path for
  // older clients that predated the cookie; once the web bundle is updated
  // this branch goes unused and can be removed.
  const fromCookie = readRefreshCookie(req);
  const fromBody = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : undefined;
  const refreshToken = fromCookie || fromBody;
  if (!refreshToken) {
    res.status(401).json({ error: { message: 'Missing refresh token' } });
    return;
  }
  const tokens = await authService.refresh(refreshToken);
  setRefreshCookie(res, tokens.refreshToken);
  res.json({ tokens: { accessToken: tokens.accessToken } });
});

authRouter.post('/logout', async (req, res) => {
  const refreshToken = readRefreshCookie(req) || req.body?.refreshToken;
  if (refreshToken) {
    await authService.logout(refreshToken);
  }
  clearRefreshCookie(res);
  res.json({ message: 'Logged out' });
});

authRouter.post('/forgot-password', authLimiter, forgotPasswordEmailLimiter, requireTurnstile(), validate(forgotPasswordSchema), async (req, res) => {
  await authService.forgotPassword(req.body.email);
  res.json({ message: 'If an account exists with that email, a reset link has been sent' });
});

authRouter.post('/reset-password', authLimiter, validate(resetPasswordSchema), async (req, res) => {
  await authService.resetPassword(req.body.token, req.body.newPassword);
  res.json({ message: 'Password has been reset' });
});

authRouter.post('/change-password', authenticate, changePasswordLimiter, validate(changePasswordSchema), async (req, res) => {
  await authService.changePassword(req.userId, req.body, req.tenantId);
  // changePassword revoked every session (trust-boundary event). Keep THIS
  // device signed in by minting a fresh pair under the current operating
  // tenant/role — which also rotates this device's refresh token.
  const tokens = await authService.issueSession({
    userId: req.userId,
    tenantId: req.tenantId,
    role: req.userRole,
    isSuperAdmin: !!req.isSuperAdmin,
  });
  setRefreshCookie(res, tokens.refreshToken);
  res.json({ message: 'Password changed', tokens: { accessToken: tokens.accessToken } });
});

// Desktop recovery key (U-23, recovery-key-v1): a new key for the caller,
// returned once; the old one stops working. Owner or super admin, real
// session only. Desktop only (404 on the server). Not keyed: the reply
// holds a secret.
const rotateRecoveryKeyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: getRateLimitStore('recovery-key-rotate'),
  keyGenerator: (req) => `user:${req.userId}`,
  message: { error: { message: 'Too many recovery key changes. Try again in 15 minutes.', code: 'RATE_LIMIT' } },
});

authRouter.post('/recovery-key/rotate', desktopOnly(), authenticate, requireSessionAuth, rotateRecoveryKeyLimiter, async (req, res) => {
  if (!req.isSuperAdmin && req.userRole !== 'owner') {
    throw AppError.forbidden('Only an Admin can make a new recovery key', 'OWNER_REQUIRED');
  }
  const recoveryKey = await recoveryKeys.rotateRecoveryKey(req.tenantId, req.userId);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ recoveryKey });
});

authRouter.get('/me', authenticate, async (req, res) => {
  const user = await authService.getMe(req.userId);
  const companyService = await import('../services/company.service.js');
  const companiesList = await companyService.listCompanies(req.tenantId, req.userId);
  const accessibleTenants = await authService.getAccessibleTenants(req.userId);
  const adminService = await import('../services/admin.service.js');
  const branding = await adminService.getBranding();
  // Effective permission map so the UI gates identically to the server.
  // Resolved from role (+ template/overrides for bookkeepers).
  const permissionService = await import('../services/permission.service.js');
  const permissions = await permissionService.getEffectivePermissions(
    req.tenantId, req.userId, req.userRole, req.userType, !!req.isSuperAdmin, req.principalKind === 'agent',
  );
  // Firm member access rights: owner-parity elevations on the ACTIVE tenant
  // and delegated-admin capabilities across firms. Membership-derived only
  // (a super admin's map reflects their firm rows, not their super-admin
  // status — the web ORs isSuperAdmin in itself). Never ships the admin
  // scope's tenant list.
  const firmCapabilitiesService = await import('../services/firm-capabilities.service.js');
  const firmCapabilities = await firmCapabilitiesService.getForMe(req.userId, req.tenantId);
  res.json({
    user: sanitizeUser(user),
    companies: companiesList,
    accessibleTenants,
    activeTenantId: req.tenantId,
    branding,
    permissions,
    firmCapabilities,
  });
});

// Bank-feed backlog + Plaid freshness per client, for the Clients screen.
// Kept off /me on purpose: /me runs on every app boot and these are aggregate
// queries, so the Clients page fetches them on its own and merges by tenantId.
//
// requireSessionAuth, like /switch-tenant: this is the one route that reads
// ACROSS tenants, and `authenticate` also accepts API keys and ?_dl= download
// tokens. An API key is issued against a single tenant, so without this gate a
// key scoped to one client could read every client its issuer can reach.
authRouter.get('/accessible-tenants/banking', authenticate, requireSessionAuth, async (req, res) => {
  const clientBankingStatusService = await import('../services/client-banking-status.service.js');
  const data = await clientBankingStatusService.getForUser(req.userId);
  res.json({ data });
});

// Unread client submissions + overdue document requests per client, for the
// Clients screen's attention icons. Same cross-tenant contract and the same
// requireSessionAuth gate as /accessible-tenants/banking above.
authRouter.get('/accessible-tenants/portal-activity', authenticate, requireSessionAuth, async (req, res) => {
  const clientPortalActivityService = await import('../services/client-portal-activity.service.js');
  const data = await clientPortalActivityService.getForUser(req.userId);
  res.json({ data });
});

authRouter.post('/switch-tenant', authenticate, requireSessionAuth, async (req, res) => {
  // Pass the current refresh cookie so switchTenant can atomically revoke
  // the pre-switch session when it mints the new one. Stops a compromised
  // token under the old tenant context from staying valid post-switch.
  const prior = readRefreshCookie(req);
  const tokens = await authService.switchTenant(req.userId, req.body.tenantId, prior, req.authTime, req.sessionChainId);
  setRefreshCookie(res, tokens.refreshToken);
  res.json({ tokens: { accessToken: tokens.accessToken } });
});

// Self-service "New Business (separate books)". The service enforces the
// full policy (instance toggle, owner-role gate, per-user cap) — this
// route only authenticates and rate-limits. Distinct from /create-client,
// which is the practice flow (accountant access, appliance-firm join).
authRouter.post('/create-tenant', authLimiter, authenticate, async (req, res) => {
  const result = await authService.createOwnedTenant(req.userId, req.userRole, req.body);
  res.status(201).json(result);
});

authRouter.get('/create-tenant/eligibility', authenticate, async (req, res) => {
  res.json(await authService.getTenantCreationEligibility(req.userId, req.userRole));
});

authRouter.post('/create-client', notInDesktop('practice client companies; use /api/v1/auth/create-tenant'), authenticate, requireSessionAuth, validate(createClientSchema), async (req, res) => {
  // Only accountants, bookkeepers, and super admins can create client tenants
  if (req.userRole !== 'accountant' && req.userRole !== 'bookkeeper' && !req.isSuperAdmin) {
    res.status(403).json({ error: { message: 'Only accountants and super admins can create client companies' } });
    return;
  }
  // The new tenant is assigned to the CREATOR'S firm. "accountant" is
  // only a per-tenant role — any self-signup owner can invite a second
  // account as accountant — so the role alone must not be the ticket in.
  // Require the caller to already be practice staff (an active firm
  // membership) or a super admin, and never let external client-type
  // users through. resolveFirmForNewClient re-checks membership against
  // any explicit firmId.
  if (!req.isSuperAdmin) {
    if (req.userType === 'client') throw AppError.notFound('Not found');
    const firmsService = await import('../services/firms.service.js');
    const memberships = await firmsService.listForUser(req.userId);
    if (memberships.length === 0) {
      throw AppError.forbidden('Only practice staff can create client companies. Ask a firm administrator to add you to the firm first.', 'FIRM_MEMBERSHIP_REQUIRED');
    }
  }
  const result = await authService.createClientTenant(req.userId, req.body, { isSuperAdmin: !!req.isSuperAdmin });
  res.status(201).json(result);
});

authRouter.put('/me/preferences', authenticate, validate(updatePreferencesSchema), async (req, res) => {
  const user = await authService.getMe(req.userId);
  const currentPrefs = (user.displayPreferences as Record<string, unknown>) || { fontScale: 1, theme: 'system' };
  const merged = { ...currentPrefs, ...req.body };

  await db.update(users).set({ displayPreferences: merged }).where(eq(users.id, req.userId));
  res.json({ displayPreferences: merged });
});

function sanitizeUser(user: { id: string; tenantId: string; email: string; displayName: string | null; role: string; userType: string | null; isActive: boolean | null; isSuperAdmin: boolean | null; lastLoginAt: Date | null; displayPreferences: unknown; createdAt: Date | null; updatedAt: Date | null; passwordChangeRequired?: boolean | null }) {
  // Narrow user_type to the known enum. A column-level CHECK in
  // migration 0065 enforces this at the DB layer, but coercing at
  // the serialization boundary means a stale server that ran
  // before the migration still returns a valid default.
  const userType = user.userType === 'client' ? 'client' : 'staff';
  return {
    id: user.id,
    tenantId: user.tenantId,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    userType,
    isActive: user.isActive,
    isSuperAdmin: user.isSuperAdmin || false,
    lastLoginAt: user.lastLoginAt,
    displayPreferences: user.displayPreferences || { fontScale: 1, theme: 'system' },
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    // U-230: must choose a new password before anything else (desktop).
    passwordChangeRequired: user.passwordChangeRequired === true,
  };
}
