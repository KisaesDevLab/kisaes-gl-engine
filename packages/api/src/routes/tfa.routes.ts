// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router, type Request, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { users } from '../db/schema/index.js';
import { isDesktop } from '../desktop/profile.js';
import { authenticate, refuseActingAs, requireSessionAuth } from '../middleware/auth.js';
import * as tfaService from '../services/tfa.service.js';
import * as tfaEnrollment from '../services/tfa-enrollment.service.js';
import { assertCurrentPassword } from '../services/desktop-recovery-key.service.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { getRateLimitStore } from '../utils/rate-limit-store.js';
import { AppError } from '../utils/errors.js';

export const tfaRouter = Router();
tfaRouter.use(authenticate);
// Second-factor self-service (enable/disable, add/remove methods, recovery
// codes) is an interactive-session-only surface: an API key or download
// token must never be able to strip or re-enrol the owner's second factor.
tfaRouter.use(requireSessionAuth);
// Desktop: a person acting as somebody else sees it and changes nothing.
tfaRouter.use((req, res, next) => (req.method === 'GET' ? next() : refuseActingAs(req, res, next)));

// ─── The caller's password (desktop) ────────────────────────────

// Desktop (main-admin-list-v1): turning two-step sign-in on or off, adding,
// verifying or removing a method and making recovery codes take the caller's
// current password in the body. Wrong ones are audited and limited; right ones are
// not, since setting it up takes several requests. On the server none of this
// runs and the requests are as they were.
const WRONG_PASSWORD = 'twoStepWrongPassword';

const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: getRateLimitStore('two-step-password'),
  keyGenerator: (req) => `user:${req.userId}`,
  skip: () => !isDesktop(),
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.locals[WRONG_PASSWORD] !== true,
  message: { error: { message: 'Too many attempts. Try again in 15 minutes.', code: 'RATE_LIMIT' } },
});

const validatePassword = validate(z.object({ password: z.string().min(1).max(200) }).passthrough());
const passwordInBody: RequestHandler = (req, res, next) => (isDesktop() ? validatePassword(req, res, next) : next());

const checked = new WeakMap<Request, tfaEnrollment.CheckedUser>();
const checkPassword: RequestHandler = async (req, res, next) => {
  if (!isDesktop()) { next(); return; }
  const user = await db.query.users.findFirst({ where: eq(users.id, req.userId) });
  if (!user) throw AppError.notFound('User not found');
  try {
    await assertCurrentPassword(user, req.body.password, 'user_two_step_password_failed', req.tenantId);
  } catch (err) {
    res.locals[WRONG_PASSWORD] = true;
    throw err;
  }
  checked.set(req, { id: user.id, passwordHash: user.passwordHash });
  next();
};

const withPassword = [passwordInBody, passwordLimiter, checkPassword] as const;
const TAKES_PASSWORD = 'Desktop: `password` is the caller\'s current one (main-admin-list-v1): 400 INVALID_CURRENT_PASSWORD when wrong, '
  + '429 RATE_LIMIT after 5 wrong ones in 15 minutes.';

// ─── User TFA Status ────────────────────────────────────────────

tfaRouter.get('/status', async (req, res) => {
  const status = await tfaEnrollment.getTfaStatus(req.userId);
  res.json(status);
});

// ─── Enable/Disable 2FA ─────────────────────────────────────────

tfaRouter.post('/enable', ...withPassword, describe({ summary: 'Turn on two-step sign-in', description: TAKES_PASSWORD }), async (req, res) => {
  const recoveryCodes = await tfaEnrollment.enableTfa(req.userId, checked.get(req));
  res.json({ enabled: true, recoveryCodes });
});

tfaRouter.post('/disable', ...withPassword, describe({ summary: 'Turn off two-step sign-in', description: TAKES_PASSWORD }), async (req, res) => {
  await tfaEnrollment.disableTfa(req.userId, req.body.password, checked.get(req));
  res.json({ disabled: true });
});

// ─── Methods ────────────────────────────────────────────────────

tfaRouter.post('/methods/email', ...withPassword, describe({ summary: 'Add codes by email', description: TAKES_PASSWORD }), async (req, res) => {
  await tfaEnrollment.addEmailMethod(req.userId, checked.get(req));
  res.json({ method: 'email', added: true });
});

tfaRouter.delete('/methods/email', ...withPassword, describe({ summary: 'Remove codes by email', description: TAKES_PASSWORD }), async (req, res) => {
  await tfaEnrollment.removeMethodFromUser(req.userId, 'email', checked.get(req));
  res.json({ method: 'email', removed: true });
});

tfaRouter.post('/methods/sms', ...withPassword, describe({ summary: 'Set the phone for codes by text message', description: TAKES_PASSWORD }), async (req, res) => {
  await tfaEnrollment.addSmsMethod(req.userId, req.body.phoneNumber, checked.get(req));
  res.json({ message: 'Verification code sent' });
});

tfaRouter.post('/methods/sms/verify', ...withPassword, describe({ summary: 'Verify the phone', description: TAKES_PASSWORD }), async (req, res) => {
  const ok = await tfaEnrollment.verifySmsSetup(req.userId, req.body.code, checked.get(req));
  if (!ok) { res.status(400).json({ error: { message: 'Invalid verification code' } }); return; }
  res.json({ method: 'sms', verified: true });
});

tfaRouter.delete('/methods/sms', ...withPassword, describe({ summary: 'Remove the phone', description: TAKES_PASSWORD }), async (req, res) => {
  await tfaEnrollment.removeMethodFromUser(req.userId, 'sms', checked.get(req));
  res.json({ method: 'sms', removed: true });
});

tfaRouter.post('/methods/totp', ...withPassword, describe({ summary: 'Set up an authenticator app', description: TAKES_PASSWORD }), async (req, res) => {
  const { secret, qrUri } = await tfaEnrollment.addTotpMethod(req.userId, checked.get(req));
  res.json({ secret, qrUri });
});

tfaRouter.post('/methods/totp/verify', ...withPassword, describe({ summary: 'Verify the authenticator app', description: TAKES_PASSWORD }), async (req, res) => {
  const ok = await tfaEnrollment.verifyTotpSetup(req.userId, req.body.code, checked.get(req));
  if (!ok) { res.status(400).json({ error: { message: 'Invalid code. Make sure the time on your device is correct.' } }); return; }
  res.json({ method: 'totp', verified: true });
});

tfaRouter.delete('/methods/totp', ...withPassword, describe({ summary: 'Remove the authenticator app', description: TAKES_PASSWORD }), async (req, res) => {
  await tfaEnrollment.removeMethodFromUser(req.userId, 'totp', checked.get(req));
  res.json({ method: 'totp', removed: true });
});

// ─── Preferred Method ───────────────────────────────────────────

tfaRouter.put('/preferred-method', async (req, res) => {
  await tfaEnrollment.setPreferredMethod(req.userId, req.body.method);
  res.json({ preferredMethod: req.body.method });
});

// ─── Recovery Codes ─────────────────────────────────────────────

tfaRouter.post('/recovery-codes', ...withPassword, describe({ summary: 'Make new two-step recovery codes', description: TAKES_PASSWORD }), async (req, res) => {
  const codes = await tfaEnrollment.regenerateRecoveryCodes(req.userId, req.body.password, checked.get(req));
  res.json({ recoveryCodes: codes });
});

// ─── Trusted Devices ────────────────────────────────────────────

tfaRouter.get('/devices', async (req, res) => {
  const devices = await tfaService.listTrustedDevices(req.userId);
  res.json({ devices: devices.map((d) => ({
    id: d.id, deviceName: d.deviceName, ipAddress: d.ipAddress,
    trustedAt: d.trustedAt, lastUsedAt: d.lastUsedAt, expiresAt: d.expiresAt,
  }))});
});

tfaRouter.delete('/devices/:id', async (req, res) => {
  await tfaService.revokeDevice(req.userId, req.params['id']!);
  res.json({ revoked: true });
});

tfaRouter.delete('/devices', async (req, res) => {
  await tfaService.revokeAllDevices(req.userId);
  res.json({ revokedAll: true });
});
