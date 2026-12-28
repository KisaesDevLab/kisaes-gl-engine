// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { getRateLimitStore } from '../utils/rate-limit-store.js';
import { authenticate, refuseActingAs, requireSessionAuth } from '../middleware/auth.js';
import * as passkeyService from '../services/passkey.service.js';
import { setRefreshCookie } from '../utils/refresh-cookie.js';
import { limiterDefaultKey } from '../desktop/lan-context.js';
import { notInDesktop } from '../desktop/features.js';
import { describe } from '../middleware/describe.js';

const authLimiter = rateLimit({
  store: getRateLimitStore('passkey:auth'),
  keyGenerator: limiterDefaultKey,
  windowMs: 60 * 1000,
  max: 10,
  message: { error: { message: 'Too many requests, please try again later', code: 'RATE_LIMIT' } },
});

export const passkeyRouter = Router();

// The desktop app offers no passkeys: no step of signing in with one or of
// adding one. One from before is still listed, renamed and removed.
const notOffered = notInDesktop('passkeys; sign in with the password');
const step = (summary: string) => describe({
  summary, description: 'Server only: the desktop app offers no passkeys (404 NOT_AVAILABLE_IN_DESKTOP, main-admin-account-v1).',
});

// ─── Public (login flow — no auth required) ────────────────────

passkeyRouter.post('/login/options', notOffered, step('Start a sign-in with a passkey'), authLimiter, async (req, res) => {
  const options = await passkeyService.getAuthenticationOptions(req.body.email);
  res.json(options);
});

passkeyRouter.post('/login/verify', notOffered, step('Finish a sign-in with a passkey'), authLimiter, async (req, res) => {
  const result = await passkeyService.verifyAuthentication(req.body);
  setRefreshCookie(res, result.tokens.refreshToken);
  res.json({
    user: result.user,
    tokens: { accessToken: result.tokens.accessToken },
    accessibleTenants: result.accessibleTenants,
  });
});

// ─── Protected (registration + management — auth required) ─────
// Session-only: registering a passkey plants a durable credential that
// later mints a full session (and skips TFA), so an API key or download
// token must not reach any of these.

passkeyRouter.use(authenticate, requireSessionAuth);

passkeyRouter.post('/register/options', notOffered, step('Start adding a passkey'), async (req, res) => {
  const options = await passkeyService.getRegistrationOptions(req.userId);
  res.json(options);
});

passkeyRouter.post('/register/verify', notOffered, step('Finish adding a passkey'), async (req, res) => {
  const { response, name } = req.body;
  const result = await passkeyService.verifyRegistration(req.userId, response, name);
  res.status(201).json(result);
});

passkeyRouter.get('/me', async (req, res) => {
  const list = await passkeyService.listPasskeys(req.userId);
  res.json({ passkeys: list });
});

passkeyRouter.put('/me/:id', refuseActingAs, async (req, res) => {
  const pk = await passkeyService.renamePasskey(req.userId, req.params['id']!, req.body.name);
  res.json(pk);
});

passkeyRouter.delete('/me/:id', refuseActingAs, async (req, res) => {
  await passkeyService.removePasskey(req.userId, req.params['id']!);
  res.json({ removed: true });
});
