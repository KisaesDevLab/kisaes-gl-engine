// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { getRateLimitStore } from '../utils/rate-limit-store.js';
import * as magicLinkService from '../services/magic-link.service.js';
import * as tfaService from '../services/tfa.service.js';
import * as authService from '../services/auth.service.js';
import { setRefreshCookie } from '../utils/refresh-cookie.js';

const authLimiter = rateLimit({
  store: getRateLimitStore('magic-link:auth'),
  windowMs: 60 * 1000,
  max: 10,
  message: { error: { message: 'Too many requests, please try again later', code: 'RATE_LIMIT' } },
});

export const magicLinkRouter = Router();

// ─── Send Magic Link ───────────────────────────────────────────

magicLinkRouter.post('/send', authLimiter, async (req, res) => {
  const result = await magicLinkService.sendMagicLink(
    req.body.email,
    req.ip || '',
    req.headers['user-agent'] || '',
  );
  res.json(result);
});

// ─── Verify Magic Link Token ───────────────────────────────────

magicLinkRouter.get('/verify', authLimiter, async (req, res) => {
  const token = req.query['token'] as string;
  if (!token) { res.status(400).json({ error: { message: 'Token is required' } }); return; }

  const result = await magicLinkService.verifyMagicLink(token);

  // Account has no non-email second factor → the link logged them straight in.
  // Set the refresh cookie and return the same session shape as a password
  // login. Never leak the refresh token in the JSON body.
  if (result.loggedIn) {
    setRefreshCookie(res, result.refreshToken);
    const u = result.user;
    res.json({
      valid: true,
      loggedIn: true,
      user: {
        id: u.id, tenantId: u.tenantId, email: u.email, displayName: u.displayName,
        role: u.role, isActive: u.isActive, isSuperAdmin: u.isSuperAdmin || false,
        lastLoginAt: u.lastLoginAt, displayPreferences: u.displayPreferences,
        createdAt: u.createdAt, updatedAt: u.updatedAt,
      },
      tokens: { accessToken: result.accessToken },
      accessibleTenants: result.accessibleTenants,
    });
    return;
  }

  res.json(result);
});

// ─── Complete Login with 2FA after Magic Link ──────────────────

magicLinkRouter.post('/tfa/verify', authLimiter, async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: { message: 'Missing TFA token' } }); return;
  }

  const payload = tfaService.verifyTfaToken(authHeader.slice(7));
  if (!payload) {
    res.status(401).json({ error: { message: 'Invalid or expired token' } }); return;
  }

  const { code, method } = req.body;

  // Enforce non-email 2FA only (magic link already proves email) and only
  // methods the user has enrolled.
  await tfaService.assertLoginTfaMethodAllowed(payload.userId, String(method ?? ''), 'magic_link');

  const result = await tfaService.verifyCode(payload.userId, code, method);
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

  // Issue real tokens via the shared helper — enforces MAX_SESSIONS_PER_USER
  // and reads JWT_ACCESS_EXPIRY. The prior inline insert bypassed both.
  const user = await authService.getMe(payload.userId);
  const accessibleTenants = await authService.getAccessibleTenants(payload.userId);

  // The shared sign-in rule: refuses (403 NO_ACTIVE_ACCESS) a person whose
  // access was switched off instead of opening their home client.
  const signIn = await authService.requireSignInContext(user);
  const { accessToken, refreshToken } = await authService.issueSession({
    userId: user.id,
    tenantId: signIn.tenantId,
    role: signIn.role,
    isSuperAdmin: user.isSuperAdmin || false,
  });

  setRefreshCookie(res, refreshToken);
  res.json({
    user: {
      id: user.id, tenantId: user.tenantId, email: user.email,
      displayName: user.displayName, role: user.role, isActive: user.isActive,
      isSuperAdmin: user.isSuperAdmin || false, lastLoginAt: user.lastLoginAt,
      displayPreferences: user.displayPreferences,
      createdAt: user.createdAt, updatedAt: user.updatedAt,
    },
    tokens: { accessToken },
    accessibleTenants,
  });
});
