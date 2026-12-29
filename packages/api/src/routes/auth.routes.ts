// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { loginSchema, registerSchema, forgotPasswordSchema, resetPasswordSchema, changePasswordSchema, updatePreferencesSchema, createClientSchema } from '@kis-books/shared';
import { validate } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { authenticate, refuseActingAs, requireSessionAuth } from '../middleware/auth.js';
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
import * as mainAdmins from '../services/main-admins.service.js';
import * as portalReset from '../services/desktop-portal-reset.service.js';
import { FIRM_ID_PATTERN } from '../desktop/portal-reset-code.js';
import { describe } from '../middleware/describe.js';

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
//
// Prefixed so the email namespace can't collide with the IP-keyed limiters
// sharing the same in-memory store.
const loginAccountKey = (email: string) => `account:${email.trim().toLowerCase()}`;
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
    ).trim();
    return email ? loginAccountKey(email) : limiterClientKey(req);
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

/**
 * Starts an account's sign-in limit again: for a recovery (recovery key, reset
 * code) that succeeded, so the new password signs in at once.
 */
export function clearLoginAccountLimit(email: string): void {
  loginAccountLimiter.resetKey(loginAccountKey(email));
}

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
  const tfaCheck = await tfaService.checkTfaRequired(result.user.id);

  if (tfaCheck.required) {
    // Don't issue real tokens — return a short-lived tfa_token instead
    const tfaToken = tfaService.generateTfaToken(result.user.id, 'password', result.user.passwordHash);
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

  const payload = await tfaService.verifySignInTfaToken(authHeader.slice(7));
  if (!payload) {
    res.status(401).json({ error: { message: 'Invalid or expired TFA token' } }); return;
  }

  // `trustDevice` and `deviceFingerprint` from older clients are accepted and
  // ignored: trusted devices were removed (0.9.247), nothing is stored.
  const { code, method } = req.body;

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

  // Issue real tokens via the shared helper — this is what enforces
  // MAX_SESSIONS_PER_USER and reads JWT_ACCESS_EXPIRY from env. The
  // prior inline db.insert(sessions) path bypassed both.
  const user = await authService.getMe(payload.userId);
  const accessibleTenants = await authService.getAccessibleTenants(payload.userId);

  // The shared sign-in rule: refuses (403 NO_ACTIVE_ACCESS) a person whose
  // access was switched off instead of opening their home client.
  const signIn = await authService.requireSignInContext(user);
  const tokens = await authService.issueSignInSession({
    userId: user.id,
    tenantId: signIn.tenantId,
    role: signIn.role,
    isSuperAdmin: user.isSuperAdmin || false,
  }, payload.pwf);
  if (!tokens) {
    res.status(401).json({ error: { message: 'Invalid or expired TFA token' } }); return;
  }

  setRefreshCookie(res, tokens.refreshToken);
  res.json({
    user: sanitizeUser(user),
    tokens: { accessToken: tokens.accessToken },
    accessibleTenants,
  });
});

authRouter.post('/tfa/send-code', authLimiter, async (req, res) => {
  const tfaService = await import('../services/tfa.service.js');
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: { message: 'Missing TFA token' } }); return;
  }
  const payload = await tfaService.verifySignInTfaToken(authHeader.slice(7));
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
  const payload = await tfaService.verifySignInTfaToken(authHeader.slice(7));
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
  // The shared sign-in rule: refuses (403 NO_ACTIVE_ACCESS) a person whose
  // access was switched off instead of opening their home client.
  const signIn = await authService.requireSignInContext(user);
  const tokens = await authService.issueSignInSession({
    userId: user.id,
    tenantId: signIn.tenantId,
    role: signIn.role,
    isSuperAdmin: user.isSuperAdmin || false,
  }, payload.pwf);
  if (!tokens) {
    res.status(401).json({ error: { message: 'Invalid or expired TFA token' } }); return;
  }

  setRefreshCookie(res, tokens.refreshToken);
  res.json({
    user: sanitizeUser(user),
    tokens: { accessToken: tokens.accessToken },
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

authRouter.post('/forgot-password', authLimiter, forgotPasswordEmailLimiter, requireTurnstile(), validate(forgotPasswordSchema), describe({
  summary: 'Email a password reset link',
  description: 'The same answer whether or not the address has an account. Desktop: no link is sent to a main Admin (main-admin-account-v1).',
}), async (req, res) => {
  await authService.forgotPassword(req.body.email);
  res.json({ message: 'If an account exists with that email, a reset link has been sent' });
});

authRouter.post('/reset-password', authLimiter, validate(resetPasswordSchema), describe({
  summary: 'Set a new password with an emailed reset link',
  description: '400 for an unknown, used or expired token. Desktop: a main Admin\'s token is an unknown one (main-admin-account-v1).',
}), async (req, res) => {
  await authService.resetPassword(req.body.token, req.body.newPassword);
  res.json({ message: 'Password has been reset' });
});

authRouter.post('/change-password', authenticate, refuseActingAs, changePasswordLimiter, validate(changePasswordSchema), async (req, res) => {
  const session = { userId: req.userId, tenantId: req.tenantId, role: req.userRole, isSuperAdmin: !!req.isSuperAdmin };
  // changePassword revoked every session (trust-boundary event). Keep THIS
  // device signed in by minting a fresh pair under the current operating
  // tenant/role — which also rotates this device's refresh token. Desktop:
  // the change itself stored it.
  const tokens = await authService.changePassword(req.userId, req.body, req.tenantId, session, req.sessionChainId)
    ?? await authService.issueSession(session);
  setRefreshCookie(res, tokens.refreshToken);
  res.json({ message: 'Password changed', tokens: { accessToken: tokens.accessToken } });
});

// Desktop recovery key (U-23, recovery-key-v1): a new key for the caller,
// returned once; the old one stops working. Owner or super admin, real
// session only, and their current password (recovery-key-password-v1): the
// key can set a new password, so making one takes the current password.
// Desktop only (404 on the server). Not keyed: the reply holds a secret.
const rotateRecoveryKeySchema = z.object({ password: z.string().min(1).max(200) }).strict();

const rotateRecoveryKeyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: getRateLimitStore('recovery-key-rotate'),
  keyGenerator: (req) => `user:${req.userId}`,
  message: { error: { message: 'Too many attempts. Try again in 15 minutes.', code: 'RATE_LIMIT' } },
});

const requireRecoveryKeyOwner: RequestHandler = (req, res, next) => {
  if (!req.isSuperAdmin && req.userRole !== 'owner') {
    throw AppError.forbidden('Only an Admin can make a new recovery key', 'OWNER_REQUIRED');
  }
  res.setHeader('Cache-Control', 'no-store');
  next();
};

authRouter.post('/recovery-key/rotate', desktopOnly(), authenticate, requireSessionAuth, refuseActingAs, requireRecoveryKeyOwner, rotateRecoveryKeyLimiter,
  validate(rotateRecoveryKeySchema), describe({
    summary: 'Make a new recovery key (recovery-key-v1, recovery-key-password-v1, desktop)',
    description: 'Owner or super admin (else 403 OWNER_REQUIRED). `password` is the caller\'s current one: 400 INVALID_CURRENT_PASSWORD when '
      + 'wrong, 429 RATE_LIMIT after 5 tries in 15 minutes. The old key stops working only when this succeeds. The new key is shown once. Audited.',
    response: z.object({ recoveryKey: z.string() }),
  }), async (req, res) => {
    const { password } = req.body as z.infer<typeof rotateRecoveryKeySchema>;
    res.json({ recoveryKey: await recoveryKeys.rotateRecoveryKey(req.tenantId, req.userId, password) });
  });

// Reset through the firm's page (portal-reset-v1): the main Admin links this
// install to a firm ahead of time. Desktop only, host only, real session
// only. Turning it on opens a way in, so it needs the password; turning it
// off only closes one (the recovery key stays), so it does not.
const portalResetLinkSchema = z.object({
  firmId: z.string().regex(FIRM_ID_PATTERN, 'not a firm id'),
  // No control characters: it is shown on the Forgot password screen.
  firmName: z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]*$/u, 'must not contain control characters'),
  password: z.string().min(1).max(200),
}).strict();

const portalResetLinkReply = z.object({
  linked: z.boolean(), firmId: z.string().nullable(), firmName: z.string().nullable(), linkedAt: z.string().nullable(),
});

const portalResetLinkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: getRateLimitStore('portal-reset-link'),
  keyGenerator: (req) => `user:${req.userId}`,
  message: { error: { message: 'Too many attempts. Try again in 15 minutes.', code: 'RATE_LIMIT' } },
});

const requirePortalResetAdmin: RequestHandler = async (req, res, next) => {
  portalReset.assertPortalResetAvailable();
  if (!req.isSuperAdmin && req.userRole !== 'owner') {
    throw AppError.forbidden('Only an Admin can change this', 'OWNER_REQUIRED');
  }
  // A company's owner is not enough: the reset is for the main Admin's account.
  await portalReset.assertMainAdmin(req.userId);
  res.setHeader('Cache-Control', 'no-store');
  next();
};

const portalResetGuard = [desktopOnly(), authenticate, requireSessionAuth, requirePortalResetAdmin] as const;

authRouter.get('/portal-reset', ...portalResetGuard, describe({
  summary: 'Whether a password reset through the firm\'s page is on (portal-reset-v1, desktop)',
  description: 'Main Admin only. Everything but `linked` is null when it is off.',
  response: portalResetLinkReply,
}), async (_req, res) => {
  res.json(await portalReset.getLink());
});

authRouter.put('/portal-reset', ...portalResetGuard, portalResetLinkLimiter, validate(portalResetLinkSchema), describe({
  summary: 'Turn on password reset through the firm\'s page (portal-reset-v1, desktop)',
  description: 'Main Admin only (403 OWNER_REQUIRED, MAIN_ADMIN_REQUIRED). `password` is the caller\'s current one: 400 INVALID_CURRENT_PASSWORD '
    + 'when wrong, 429 RATE_LIMIT after 5 tries in 15 minutes. Replaces an earlier link and cancels an open request. Audited.',
  response: portalResetLinkReply,
}), async (req, res) => {
  const body = req.body as z.infer<typeof portalResetLinkSchema>;
  res.json(await portalReset.linkFirm(body, { userId: req.userId, tenantId: req.tenantId }));
});

authRouter.delete('/portal-reset', ...portalResetGuard, describe({
  summary: 'Turn off password reset through the firm\'s page (portal-reset-v1, desktop)',
  description: 'Main Admin only; no password. Cancels an open request. Safe to repeat. Audited.',
  response: portalResetLinkReply,
}), async (req, res) => {
  res.json(await portalReset.unlinkFirm({ userId: req.userId, tenantId: req.tenantId }));
});

// Who the main Admins are, and taking the right away (main-admin-list-v1,
// desktop). Both for a signed-in main Admin; removing takes the first one's password.
const mainAdminsReply = z.object({
  mainAdmins: z.array(z.object({
    id: z.string().uuid(), email: z.string(), displayName: z.string().nullable(), isActive: z.boolean(), createdAt: z.string(),
    isFirst: z.boolean().describe('The main Admin made at first run: they alone can remove another, and cannot be removed or deactivated.'),
    companies: z.array(z.object({ id: z.string().uuid(), name: z.string(), role: z.string() }))
      .describe('The companies they belong to, by name, with their role there: what they keep without the right.'),
  })).describe('Inactive ones too; the first one first.'),
  canRemove: z.boolean().describe('Whether the caller is the first main Admin.'),
});

const removeMainAdminSchema = z.object({ password: z.string().min(1).max(200) }).strict();

const removeMainAdminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: getRateLimitStore('main-admin-remove'),
  keyGenerator: (req) => `user:${req.userId}`,
  message: { error: { message: 'Too many attempts. Try again in 15 minutes.', code: 'RATE_LIMIT' } },
});

const requireMainAdmin: RequestHandler = async (req, res, next) => {
  await portalReset.assertMainAdmin(req.userId);
  res.setHeader('Cache-Control', 'no-store');
  next();
};

const mainAdminGuard = [desktopOnly(), authenticate, requireSessionAuth, requireMainAdmin] as const;

authRouter.get('/main-admins', ...mainAdminGuard, describe({
  summary: 'The main Admins of this install (main-admin-list-v1, desktop)',
  description: 'Main Admin only (403 MAIN_ADMIN_REQUIRED).',
  response: mainAdminsReply,
}), async (req, res) => {
  res.json(await mainAdmins.listMainAdmins(req.userId));
});

authRouter.post('/main-admins/:userId/remove', ...mainAdminGuard, removeMainAdminLimiter, validate(removeMainAdminSchema), describe({
  summary: 'Take the main Admin right from another person (main-admin-list-v1, desktop)',
  description: 'The first main Admin only: 403 MAIN_ADMIN_REQUIRED, FIRST_MAIN_ADMIN_REQUIRED. 404 for an unknown user, 409 FIRST_MAIN_ADMIN for the '
    + 'caller\'s own id, 409 NOT_MAIN_ADMIN for somebody who is none. `password` is the caller\'s current one: 400 INVALID_CURRENT_PASSWORD when wrong, '
    + '429 RATE_LIMIT after 5 tries in 15 minutes. Ends the person\'s sign-ins, API keys, the AI connections they made and their link to a firm; they keep the companies they belong to '
    + 'and may be inactive. Audited. Replies with the list after it.',
  params: z.object({ userId: z.string().uuid() }),
  response: mainAdminsReply,
}), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params['userId']);
  if (!id.success) throw AppError.notFound('User not found');
  const { password } = req.body as z.infer<typeof removeMainAdminSchema>;
  res.json(await mainAdmins.removeMainAdmin(id.data.toLowerCase(), password, { userId: req.userId, tenantId: req.tenantId }));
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

authRouter.post('/switch-tenant', authenticate, requireSessionAuth, describe({
  summary: 'Open another company',
  description: 'Desktop: 401 SESSION_REVOKED when the sign-in of the access token has ended (main-admin-account-v1). Acting as another person: '
    + 'the reply is an acting-as token for the company, with no refresh token (main-admin-list-v1).',
}), async (req, res) => {
  if (req.acting) {
    res.json({ tokens: await authService.switchActingAs(req.userId, req.body.tenantId, req.acting) });
    return;
  }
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
  // The new tenant is assigned to the CREATOR'S firm; the caller must
  // already be practice staff (see the service function).
  const { assertPracticeStaffForNewClient } = await import('../services/firm-provisioning.service.js');
  await assertPracticeStaffForNewClient({ userId: req.userId, userType: req.userType, isSuperAdmin: !!req.isSuperAdmin });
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
