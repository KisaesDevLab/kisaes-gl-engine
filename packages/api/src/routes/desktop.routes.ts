// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Desktop-only routes (CL_MODE=desktop), mounted at /api/v1/desktop. Every
 * request has already passed the launch-token gate; there is no user yet
 * when /initialize runs, so these routes do not use authenticate().
 *
 *   POST /initialize  first-run: create the hidden workspace tenant, the
 *                     owner account (super admin, homed in the workspace)
 *                     and, optionally, the first company. Replaces the
 *                     appliance's /api/setup/initialize, which writes a .env
 *                     with secrets and an installation sentinel and joins
 *                     the appliance firm — the desktop app keeps secrets in
 *                     the OS keychain, owns install identity and has no
 *                     firms, so this writes none of them. 409 once any user
 *                     exists.
 *   GET  /info        mode, queue backend, data dir, DB role, initialized,
 *                     workspaceTenantId, capabilities.
 *   PUT/GET/DELETE /session-secrets
 *                     per-session AI keys, Ollama endpoint and SMTP password
 *                     (desktop/session-secrets.ts). These DO authenticate:
 *                     the launch token plus a signed-in super admin (the
 *                     owner). Values are held in memory only and never
 *                     returned; GET shows presence and a fingerprint.
 */

import { Router, type RequestHandler } from 'express';
import fs from 'node:fs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { getRateLimitStore } from '../utils/rate-limit-store.js';
import { PASSWORD_MIN_LENGTH, PASSWORD_MIN_MESSAGE } from '@kis-books/shared';
import { validate } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { desktopProfile } from '../desktop/profile.js';
import { readDbRole } from '../startup/db-role.js';
import * as setupService from '../services/setup.service.js';
import * as authService from '../services/auth.service.js';
import * as accountsService from '../services/accounts.service.js';
import { createWorkspaceWithOwner, getWorkspaceTenantId } from '../desktop/workspace.js';
import { advertisedCapabilities } from '../desktop/capabilities.js';
import { desktopWarning } from '../desktop/fatal.js';
import { env } from '../config/env.js';
import { getCurrentVersion } from '../services/updates.service.js';
import { authenticate, requireSuperAdmin } from '../middleware/auth.js';
import { describe } from '../middleware/describe.js';
import * as sessionSecrets from '../desktop/session-secrets.js';
import { clearLoginAccountLimit } from './auth.routes.js';
import * as recoveryKeys from '../services/desktop-recovery-key.service.js';
import * as portalReset from '../services/desktop-portal-reset.service.js';
import * as desktopSessions from '../services/desktop-sessions.service.js';
import * as maintenance from '../desktop/maintenance.js';

export const desktopRouter = Router();

export const desktopInitializeSchema = z.object({
  admin: z.object({
    email: z.string().trim().email('A valid email is required').max(320),
    displayName: z.string().trim().min(1, 'Name is required').max(255),
    // Platform-wide minimum (shared password policy). bcrypt only uses the
    // first 72 bytes, so longer passwords would silently be truncated.
    password: z.string()
      .min(PASSWORD_MIN_LENGTH, PASSWORD_MIN_MESSAGE)
      .refine((p) => Buffer.byteLength(p, 'utf8') <= 72, 'Password must be at most 72 bytes (UTF-8)'),
  }),
  // Optional first company. Zero companies is a valid state: the caller can
  // create one later with POST /api/v1/auth/create-tenant.
  company: z.object({
    name: z.string().trim().min(1, 'Company name is required').max(255),
    businessType: z.string().trim().max(120).optional(),
    entityType: z.string().trim().max(60).optional(),
    industry: z.string().trim().max(120).optional(),
  }).optional(),
});

type DesktopInitializeInput = z.infer<typeof desktopInitializeSchema>;

export interface DesktopInitializeResult {
  workspaceTenantId: string;
  userId: string;
  companyTenantId: string | null;
  warnings: string[];
  /** The owner's recovery key (U-23, recovery-key-v1), shown once; only its hash is kept. */
  recoveryKey: string;
}

desktopRouter.post('/initialize', validate(desktopInitializeSchema), async (req, res) => {
  const input = req.body as DesktopInitializeInput;
  // An unknown chart-of-accounts template is a bad request: refuse before
  // anything is written.
  if (input.company) {
    await accountsService.assertTemplateExists(input.company.businessType || 'default');
  }
  let created: DesktopInitializeResult;
  try {
    created = await setupService.withSetupLock(async () => {
      const counts = await setupService.countTenantsAndUsers();
      if (counts.users > 0) {
        throw AppError.conflict('This company file is already set up.', 'ALREADY_INITIALIZED');
      }
      if (counts.tenants > 0) {
        throw AppError.conflict(
          'The database holds company data without any user account.',
          'TENANTS_WITHOUT_USERS',
        );
      }
      const owner = await createWorkspaceWithOwner(input.admin);
      // The owner's recovery key (U-23), returned once in this reply.
      const recoveryKey = await recoveryKeys.issueRecoveryKey(owner.userId);
      // Non-secret marker under CONFIG_DIR (= CL_DATA_DIR/config) so
      // /api/setup/status reports the install as set up.
      setupService.markInitialized({ via: 'desktop/initialize', workspaceTenantId: owner.workspaceTenantId });

      const result: DesktopInitializeResult = { ...owner, companyTenantId: null, warnings: [], recoveryKey };
      if (input.company) {
        try {
          const company = await authService.createDesktopCompany(owner.userId, {
            companyName: input.company.name,
            businessType: input.company.businessType,
            entityType: input.company.entityType,
            industry: input.company.industry,
          });
          result.companyTenantId = company.tenantId;
        } catch (err) {
          // The workspace and the owner stay: zero companies is valid, and
          // the caller retries with POST /api/v1/auth/create-tenant.
          const code = err instanceof AppError ? err.code : (err as { code?: string } | null)?.code;
          desktopWarning('COMPANY_NOT_CREATED', `first company could not be created (${code ?? 'error'})`);
          result.warnings.push('COMPANY_NOT_CREATED');
        }
      }
      return result;
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('already in progress')) {
      throw AppError.conflict('Setup is already running. Try again in a moment.', 'SETUP_BUSY');
    }
    throw err;
  }
  res.status(201).json(created);
});

desktopRouter.get('/info', async (_req, res) => {
  const p = desktopProfile();
  let dbSuperuser: boolean | null = null;
  let dbRole: { dangerous: string[]; warnings: string[] } | null = null;
  let initialized: boolean | null = null;
  let workspaceTenantId: string | null = null;
  try {
    const role = await readDbRole();
    dbSuperuser = role.superuser;
    dbRole = { dangerous: role.dangerous, warnings: role.warnings };
    initialized = (await setupService.countTenantsAndUsers()).users > 0;
    workspaceTenantId = await getWorkspaceTenantId();
  } catch {
    /* database unavailable: report unknown */
  }
  res.json({
    mode: p.mode,
    version: getCurrentVersion(),
    engineCommit: env.ENGINE_COMMIT ?? null,
    queueBackend: p.queueBackend,
    offline: p.offline,
    lan: p.lan,
    dataDirExists: p.dataDir ? fs.existsSync(p.dataDir) : false,
    dbSuperuser,
    dbRole,
    initialized,
    workspaceTenantId,
    capabilities: advertisedCapabilities(),
  });
});

// ─── Password recovery with the recovery key (U-23) ─────────────

export const recoverPasswordSchema = z.object({
  email: z.string().trim().min(1).max(320),
  recoveryKey: z.string().min(1).max(200),
  newPassword: z.string()
    .min(PASSWORD_MIN_LENGTH, PASSWORD_MIN_MESSAGE)
    .refine((p) => Buffer.byteLength(p, 'utf8') <= 72, 'Password must be at most 72 bytes (UTF-8)'),
}).strict();

const recoverReply = z.object({ recovered: z.literal(true), recoveryKey: z.string() });

// Per email and overall: the desktop gate exempts the app from the global
// limiter, so these bound guessing. Wrong keys are audited (never the key).
const recoverEmailLimiter = rateLimit({
  store: getRateLimitStore('desktop:recover-email'),
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return `recover:${email}`;
  },
  message: { error: { message: 'Too many recovery attempts. Wait 15 minutes and try again.', code: 'RATE_LIMIT' } },
});
const recoverAllLimiter = rateLimit({
  store: getRateLimitStore('desktop:recover-all'),
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: () => 'recover:all',
  message: { error: { message: 'Too many recovery attempts. Wait 15 minutes and try again.', code: 'RATE_LIMIT' } },
});

desktopRouter.post(
  '/recover-password',
  recoverAllLimiter,
  recoverEmailLimiter,
  validate(recoverPasswordSchema),
  describe({
    summary: 'Reset a password with the recovery key (recovery-key-v1)',
    description: 'Launch-token gated, no session. Body {email, recoveryKey (any case; spaces and hyphens ignored), newPassword}. '
      + 'On success: the new password is set, the lockout and must-change flag are cleared, every session of the user ends, '
      + 'the key stops working and a fresh one is returned once as recoveryKey, and a password reset through the firm\'s page '
      + 'set up for the user and two-step sign-in are turned off. 401 INVALID_CREDENTIALS for a wrong key, an '
      + 'unknown email or a user without a key (one audit row per wrong try, without the key); 429 RATE_LIMIT after 5 tries '
      + 'per email or 20 in all per 15 minutes. Never retried; not keyed (the reply holds a secret).',
    body: recoverPasswordSchema,
    response: recoverReply,
  }),
  async (req, res) => {
    const body = req.body as z.infer<typeof recoverPasswordSchema>;
    const { recoveryKey } = await recoveryKeys.recoverPassword(body);
    clearLoginAccountLimit(body.email);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ recovered: true, recoveryKey });
  },
);

// ─── Password reset through the firm's page (portal-reset-v1) ───
//
// The main Admin linked the install to a firm beforehand (PUT
// /auth/portal-reset). No session here, as for the recovery key above.

const portalResetLimiter = (name: string, max: number) => rateLimit({
  store: getRateLimitStore(`desktop:portal-reset-${name}`),
  windowMs: 15 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: () => `portal-reset:${name}`,
  message: { error: { message: 'Too many attempts. Wait 15 minutes and try again.', code: 'RATE_LIMIT' } },
});

const portalResetAvailable: RequestHandler = (_req, res, next) => {
  portalReset.assertPortalResetAvailable();
  res.setHeader('Cache-Control', 'no-store');
  next();
};

const portalResetRequestSchema = z.object({}).strict();

desktopRouter.post(
  '/portal-reset/request',
  portalResetAvailable,
  portalResetLimiter('request', 10),
  validate(portalResetRequestSchema),
  describe({
    summary: 'Make a request code for the firm\'s page (portal-reset-v1)',
    description: 'Launch-token gated, no session. Strict empty body. The code is good for 60 minutes and replaces an earlier one. '
      + '409 PORTAL_RESET_OFF when nothing is linked, 409 PORTAL_RESET_UNAVAILABLE when this engine has no trusted key, 429 RATE_LIMIT '
      + 'after 10 in 15 minutes. An engine restart ends an open request.',
    response: z.object({ requestCode: z.string(), expiresInMinutes: z.number().int(), firmName: z.string() }),
  }),
  async (_req, res) => {
    res.json(await portalReset.openRequest());
  },
);

const portalResetCompleteSchema = z.object({
  resetCode: z.string().min(1).max(500),
  newPassword: recoverPasswordSchema.shape.newPassword,
}).strict();

desktopRouter.post(
  '/portal-reset/complete',
  portalResetAvailable,
  // One account can be reset, so the recovery key's limit per email is the whole limit.
  portalResetLimiter('complete', 5),
  validate(portalResetCompleteSchema),
  describe({
    summary: 'Reset the main Admin\'s password with a code from the firm\'s page (portal-reset-v1)',
    description: 'Launch-token gated, no session. On success the same as /recover-password: the new password is set, the lockout and '
      + 'must-change flag are cleared, every session and API key of the user ends, two-step sign-in is turned off, and a fresh recovery key is '
      + 'returned once. 401 '
      + 'RESET_CODE_INVALID when the code is not right for the open request; 409 RESET_REQUEST_EXPIRED when no request is open, whatever '
      + 'the code; 429 RATE_LIMIT after 5 tries in 15 minutes. Never retried; not keyed (the reply holds a secret).',
    response: z.object({ recovered: z.literal(true), email: z.string(), recoveryKey: z.string() }),
  }),
  async (req, res) => {
    const done = await portalReset.completeReset(req.body as z.infer<typeof portalResetCompleteSchema>);
    clearLoginAccountLimit(done.email);
    res.json({ recovered: true, ...done });
  },
);

// ─── Session secrets (E6) ───────────────────────────────────────
//
// Lengths are capped so an oversize body is a 400 before anything is
// stored. The schemas are strict: an unknown key is a validation error
// that names the key, never its value (the error handler echoes Zod
// issue paths and messages only).

const apiKeySchema = z.object({
  apiKey: z.string().min(8, 'API key is too short').max(512),
}).strict();

export const sessionSecretsPutSchema = z.object({
  ai: z.object({
    anthropic: apiKeySchema.optional(),
    openai: apiKeySchema.optional(),
    ollama: z.object({
      baseUrl: z.string().trim().min(1).max(512),
      model: z.string().trim().max(200).optional(),
    }).strict().optional(),
  }).strict().optional(),
  // The SMTP password for the session and, with it, the mail server the
  // owner wants to reach (validated, mail ports only; omitted = a relay on
  // this machine or a host in CL_EGRESS_ALLOW).
  // `security`: `tls` (TLS from the first byte, port 465), `starttls`
  // (STARTTLS required) or `none` (clear text; this machine or the owner's
  // own network only). Default: `tls` on port 465, else `starttls`.
  smtp: z.object({
    password: z.string().min(1).max(512).optional(),
    host: z.string().trim().min(1).max(255).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    security: z.enum(['tls', 'starttls', 'none']).optional(),
  }).strict().refine((v) => v.password !== undefined || v.host !== undefined, {
    message: 'password or host is required',
  }).optional(),
}).strict();

type SessionSecretsPutInput = z.infer<typeof sessionSecretsPutSchema>;

const sessionSecretsResponse = z.record(
  z.enum(sessionSecrets.SESSION_SECRET_NAMES),
  z.object({ present: z.boolean(), fingerprint: z.string().optional() }),
);

// The desktop gate exempts the app from the global limiter; this one keeps
// a looping client from re-registering secrets (and DNS checks) all day.
const sessionSecretsLimiter = rateLimit({
  store: getRateLimitStore('desktop:sessionSecrets'),
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip || 'desktop',
  message: { error: { message: 'Too many session-secret changes; wait a moment.', code: 'TOO_MANY_REQUESTS' } },
});

const requireOwner = [authenticate, requireSuperAdmin, sessionSecretsLimiter] as const;

desktopRouter.get(
  '/session-secrets',
  ...requireOwner,
  describe({ summary: 'Presence and fingerprint of each session secret (never the value)', response: sessionSecretsResponse }),
  (_req, res) => {
    res.json(sessionSecrets.sessionSecretStatus());
  },
);

desktopRouter.put(
  '/session-secrets',
  ...requireOwner,
  validate(sessionSecretsPutSchema),
  describe({ summary: 'Set per-session AI keys, Ollama endpoint and SMTP password (memory only)', response: sessionSecretsResponse }),
  async (req, res) => {
    const input = req.body as SessionSecretsPutInput;
    // Validate everything before storing anything, so a bad Ollama URL or
    // SMTP host does not leave half the body applied.
    const ollamaBaseUrl = input.ai?.ollama ? await sessionSecrets.validateOllamaBaseUrl(input.ai.ollama.baseUrl) : null;
    if (input.smtp?.host) {
      await sessionSecrets.allowSmtpEgress({ host: input.smtp.host, port: input.smtp.port ?? 587, security: input.smtp.security });
    }
    if (input.ai?.anthropic) sessionSecrets.setAnthropicKey(input.ai.anthropic.apiKey);
    if (input.ai?.openai) sessionSecrets.setOpenaiKey(input.ai.openai.apiKey);
    if (ollamaBaseUrl !== null) await sessionSecrets.setOllamaBaseUrl(ollamaBaseUrl, input.ai?.ollama?.model);
    if (input.smtp?.password !== undefined) sessionSecrets.setSmtpPassword(input.smtp.password);
    res.json(sessionSecrets.sessionSecretStatus());
  },
);

desktopRouter.delete(
  '/session-secrets/:name',
  ...requireOwner,
  describe({
    summary: 'Forget one session secret and its egress allowance',
    params: z.object({ name: z.enum(sessionSecrets.SESSION_SECRET_NAMES) }),
    response: sessionSecretsResponse,
  }),
  (req, res) => {
    const name = String(req.params['name']);
    if (!sessionSecrets.isSessionSecretName(name)) {
      throw AppError.notFound('Unknown session secret name');
    }
    sessionSecrets.deleteSessionSecret(name);
    res.json(sessionSecrets.sessionSecretStatus());
  },
);


// ─── Sessions and LAN events (U-290, lan-sessions-v1) ───────────
//
// Host-only (route-classes.ts: no /desktop route but /info and the
// session-secrets read is open to workstations). Super admin.

const deviceIdSchema = z.string().regex(/^[0-9a-fA-F]{64}$/, 'a 64-character hex fingerprint').transform((s) => s.toLowerCase());

const sessionShape = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  email: z.string(),
  displayName: z.string().nullable(),
  deviceId: z.string().nullable(),
  signedInAt: z.string(),
  lastRefreshAt: z.string(),
  expiresAt: z.string(),
  current: z.boolean(),
});

desktopRouter.get(
  '/sessions',
  authenticate,
  requireSuperAdmin,
  describe({
    summary: 'Every live sign-in of this install (lan-sessions-v1)',
    description: 'Response `{sessions: [{id (the session chain, the access token sid), userId, email, displayName, deviceId '
      + '(LAN device fingerprint; null for the host app), signedInAt, lastRefreshAt, expiresAt, current}]}`, newest first. Super admin.',
    response: z.object({ sessions: z.array(sessionShape) }),
  }),
  async (req, res) => {
    res.json({ sessions: await desktopSessions.listSessions(req.sessionChainId) });
  },
);

const revokeQuery = z.object({ device: deviceIdSchema });

desktopRouter.delete(
  '/sessions',
  authenticate,
  requireSuperAdmin,
  describe({
    summary: 'End every sign-in of one LAN device (lan-sessions-v1)',
    description: 'Query `device` (64 hex). Response `{revoked}` (rows ended; 0 is fine). Audited. In LAN mode the access tokens of '
      + 'those sessions stop working at their next request.',
    query: revokeQuery,
    response: z.object({ revoked: z.number().int() }),
  }),
  async (req, res) => {
    const q = revokeQuery.parse(req.query);
    const revoked = await desktopSessions.revokeDeviceSessions(q.device, { tenantId: req.tenantId, userId: req.userId });
    res.json({ revoked });
  },
);

desktopRouter.delete(
  '/sessions/:id',
  authenticate,
  requireSuperAdmin,
  describe({
    summary: 'End one sign-in (lan-sessions-v1)',
    description: 'Response `{revoked}`; 404 when the session is not live. Audited. In LAN mode its access tokens stop working at '
      + 'their next request. Ending your own session signs you out.',
    params: z.object({ id: z.string().uuid() }),
    response: z.object({ revoked: z.number().int() }),
  }),
  async (req, res) => {
    const id = z.string().uuid().safeParse(req.params['id']);
    if (!id.success) throw AppError.notFound('Session not found');
    const revoked = await desktopSessions.revokeSession(id.data, { tenantId: req.tenantId, userId: req.userId });
    res.json({ revoked });
  },
);

const lanEventSchema = z.object({
  event: z.enum(desktopSessions.LAN_AUDIT_EVENTS),
  deviceId: deviceIdSchema.optional(),
  label: z.string().trim().min(1).max(100).optional(),
}).strict();

desktopRouter.post(
  '/audit-events',
  validate(lanEventSchema),
  describe({
    summary: 'Record a LAN event of the host app in the audit trail (lan-sessions-v1)',
    description: 'Launch token only (the host app; workstations get 403 HOST_ONLY). Body `{event: lan_device_paired | '
      + 'lan_device_removed | lan_host_key_regenerated | lan_host_mode_on | lan_host_mode_off, deviceId? (64 hex), label? (at most '
      + '100 characters; no names of people)}`. One audit row in the workspace (entity_type lan_event). Response 201 '
      + '`{recorded: true}`; 409 NOT_INITIALIZED before first run.',
    body: lanEventSchema,
    response: z.object({ recorded: z.literal(true) }),
  }),
  async (req, res) => {
    await desktopSessions.recordLanEvent(req.body as z.infer<typeof lanEventSchema>);
    res.status(201).json({ recorded: true });
  },
);

// ─── Maintenance mode (U-293, maintenance-v1) ───────────────────
//
// Host-only (route-classes.ts). Start and end: a super admin's session (the
// holder). Reset: the launch token only (cl-host after a file-level restore).

// keepSessions (maintenance-sessions-v1): a routine hold leaves the other sessions signed in.
const maintenanceStartSchema = z.object({ keepSessions: z.boolean().optional() });
const holdShape = z.object({ active: z.boolean(), holderSession: z.string().nullable(), holderUser: z.string().nullable(), startedAt: z.string().nullable() });
const holdView = (h: Awaited<ReturnType<typeof maintenance.currentHold>>) => ({
  active: !!h, holderSession: h?.holderSession ?? null, holderUser: h?.holderUser ?? null, startedAt: h?.startedAt ?? null,
});

desktopRouter.get('/maintenance', describe({
  summary: 'Maintenance mode state (maintenance-v1)',
  response: holdShape,
}), async (_req, res) => {
  res.json(holdView(await maintenance.currentHold()));
});

desktopRouter.post('/maintenance', authenticate, requireSuperAdmin, describe({
  summary: 'Start maintenance mode for this session (maintenance-v1)',
  description: 'Super admin. Writes the hold, waits up to 30 s for other writes in flight (else the hold is dropped: 409 '
    + 'MAINTENANCE_BUSY), then ends every other session, unless the body has keepSessions: true (a routine hold; '
    + 'maintenance-sessions-v1): then the other sessions stay, and the end leaves them too. While on, every other request '
    + 'is 503 MAINTENANCE; only this user signs in and only this session refreshes. 409 MAINTENANCE_HELD when another '
    + 'session holds it. Audited.',
  body: maintenanceStartSchema,
  response: holdShape,
}), async (req, res) => {
  const body = maintenanceStartSchema.safeParse(req.body ?? {});
  const keepSessions = body.success && body.data.keepSessions === true;
  res.json(holdView(await maintenance.startMaintenance({ sessionChainId: req.sessionChainId, userId: req.userId }, { keepSessions })));
});

desktopRouter.delete('/maintenance', authenticate, describe({
  summary: 'End maintenance mode (the holder only; maintenance-v1)',
  description: 'Ends every other session and removes the hold in one transaction. 403 NOT_MAINTENANCE_HOLDER for another session. Audited.',
  response: holdShape,
}), async (req, res) => {
  await maintenance.endMaintenance({ sessionChainId: req.sessionChainId, userId: req.userId });
  res.json(holdView(null));
});

desktopRouter.post('/maintenance/reset', describe({
  summary: 'Clear maintenance mode after a file-level restore (launch token; maintenance-v1)',
  response: z.object({ cleared: z.boolean() }),
}), async (_req, res) => {
  res.json({ cleared: await maintenance.resetMaintenance() });
});