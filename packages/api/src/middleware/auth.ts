// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import type { JwtPayload } from '@kis-books/shared';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { db } from '../db/index.js';
import { users } from '../db/schema/index.js';
import { apiKeyAuth, isLiveApiKeyId } from './api-key-auth.js';
import { consumeDownloadToken } from '../utils/download-token.js';
import { isDesktop } from '../desktop/profile.js';
import { actingAdminSession, assertLiveSession, userWithSession, type ActingSession, type LiveSession } from '../desktop/live-session.js';
import { workspaceFence } from '../desktop/workspace.js';
import { tenantFenceGate } from '../services/tenant-portability/tenant-fence.js';
import { hiddenAccountIdsFor, refuseHiddenIds, refuseUnconvertedReport, runAsViewer } from '../services/visibility.js';
import { refuseReportOutsideArea } from '../services/report-areas.js';
import { refuseSimpleModeReport, refuseSimpleModeWrite } from '../services/simple-mode/guard.js';
import { assertUserUsable } from './principal-check.js';
import { runAsPrincipal } from '../services/principal-context.js';
import { sessionRevokedByExtension } from '../services/auth-extension.js';

declare global {
  namespace Express {
    interface Request {
      userId: string;
      tenantId: string;
      userRole: string;
      /** 'staff' (firm employee) or 'client' (read-only contact in /portal).
       *  Practice routes server-side gate on this so a client user with a
       *  bookkeeper role can't reach /api/v1/practice/* by skipping the UI. */
      userType: 'staff' | 'client';
      isSuperAdmin: boolean;
      impersonating?: string;
      /** Desktop, with `impersonating`: the acting main Admin's own sign-in. */
      acting?: ActingSession;
      /** The API key of the request (authKind 'api_key'). */
      apiKeyId?: string;
      /** JWT `iat` claim in seconds. Set by authenticate() — used by
       *  requireSuperAdmin to enforce the admin idle-timeout bound. */
      tokenIssuedAt?: number;
      /** JWT `auth_time` claim in seconds — when the session chain was
       *  originally authenticated (survives refresh/switch). */
      authTime?: number;
      /** How this request authenticated. 'session' = Bearer JWT (default);
       *  'api_key' = x-api-key; 'download_token' = ?_dl= ~60s download token.
       *  Routes that mint sessions (switch-tenant) or credentials must
       *  refuse anything but a real session — a scoped/expiring API key
       *  must never be upgradable into a full JWT+refresh pair. */
      authKind?: 'session' | 'api_key' | 'download_token';
      /** JWT `sid` claim: the session chain (U-290). */
      sessionChainId?: string;
      /** Set when authenticate() has run all its checks for this request. */
      authenticated?: true;
    }
  }
}

function parseExpiryToSeconds(expiry: string): number {
  const match = expiry.match(/^(\d+)(s|m|h|d)$/);
  if (!match) return 1800;
  const value = parseInt(match[1]!, 10);
  const unit = match[2]!;
  switch (unit) {
    case 's': return value;
    case 'm': return value * 60;
    case 'h': return value * 3600;
    case 'd': return value * 86400;
    default: return 1800;
  }
}

/**
 * Authenticates the request (session JWT, API key or download token). On
 * success the rest of the request runs with this principal as the viewer
 * for sensitive accounts (U-33, services/visibility.ts), and an unconverted
 * reporting route is refused (403 SENSITIVE_HIDDEN) when the viewer has
 * hidden accounts. A report route outside the viewer's report areas is
 * refused with 403 PERMISSION_DENIED (U-227, services/report-areas.ts). On a
 * Simple Mode company a restricted caller's blocked write or report is 403
 * SIMPLE_MODE_RESTRICTED (U-344, services/simple-mode/guard.ts).
 * Mounting it twice is harmless.
 */
export async function authenticate(req: Request, res: Response, next: NextFunction) {
  // Once per request. Several routers share a mount (five on
  // /api/v1/reports) and each runs authenticate, which repeated every
  // lookup below for one request. Every check here reads the request's full
  // URL (originalUrl), never the mount-relative path, so a second run would
  // decide the same way; the async-local viewer and principal set by the
  // first run stay in effect for the rest of the request.
  if (req.authenticated === true) {
    next();
    return;
  }
  return authenticatePrincipal(req, res, (err?: unknown) => {
    if (err) {
      next(err);
      return;
    }
    // U-05 E5b (tenant-delete-v1): a company being deleted (or deleted) refuses its sessions.
    Promise.resolve()
      .then(() => tenantFenceGate(req, res))
      .then(() => refuseUnconvertedReport(req))
      .then(() => refuseReportOutsideArea(req))
      // U-344 (simple-mode-policy-v1): the host's Simple Mode policy for a restricted caller.
      .then(() => refuseSimpleModeReport(req))
      .then(() => refuseSimpleModeWrite(req))
      .then(() => refuseHiddenIds(req))
      // Resolve the hidden set now, on the pool, so no service ever needs a
      // second pool connection for it while holding a transaction open.
      .then(() => hiddenAccountIdsFor(req))
      // A11 review: a stamp-less request shaped like a compensation passes LAN 428 only when bound as one
      // (the agent gate bound it during authentication).
      .then(() => (req.clStaleDeferred !== undefined
        ? import('./stale-required.js').then((m) => m.enforceDeferredStaleRequired(req)) : undefined))
      // U-302 (mcp-undo-v1): a person's X-CL-Action only undoes an `undoing` change (409 MCP_ACTION_MISMATCH otherwise).
      .then(() => (req.headers['x-cl-action'] !== undefined && req.principalKind !== 'agent'
        ? import('../services/mcp-undo.js').then((m) => m.bindHumanReversal(req)) : undefined))
      // An agent principal (U-297) also runs in its own store (audit origin).
      .then(() => {
        req.authenticated = true;
        return runAsViewer(req, () => runAsPrincipal(req, () => next()));
      }, next);
  });
}

async function authenticatePrincipal(req: Request, res: Response, next: NextFunction) {
  const hasApiKey = !!req.headers['x-api-key'];
  const hasJwt = !!req.headers.authorization?.startsWith('Bearer ');

  if (hasApiKey && hasJwt) {
    throw AppError.unauthorized('Cannot use both API key and JWT authentication simultaneously');
  }

  if (hasApiKey) {
    if (!isDesktop()) return apiKeyAuth(req, res, next);
    // LAN (U-290): a workstation signs in; an API key is bound to no device.
    if (req.lanClass === 'workstation') {
      throw AppError.unauthorized('API keys are not accepted from other computers. Sign in instead.', 'API_KEY_NOT_ON_LAN');
    }
    // Desktop: the workspace fence runs once the key's tenant is known.
    return apiKeyAuth(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      workspaceFence(req).then(() => next(), next);
    });
  }

  // Preferred URL-auth path for direct-navigation exports (open PDF in new
  // tab): ~60s signed download tokens issued by /api/v1/downloads/token
  // (stateless, so replayable within the TTL; utils/download-token.ts).
  // The token carries the session context forward without exposing the JWT
  // in URLs, history, or proxy logs.
  const dlTokenRaw = req.query['_dl'];
  const dlToken = typeof dlTokenRaw === 'string' ? dlTokenRaw : undefined;
  if (dlToken) {
    // Download tokens exist ONLY for "open export in a new tab" — i.e.
    // idempotent GET/HEAD. They are stateless and replayable within their
    // TTL and travel in URLs (referer/proxy logs), so they must never be
    // able to drive a mutation on any route.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw AppError.unauthorized('Download tokens are valid for GET requests only');
    }
    const payload = consumeDownloadToken(dlToken);
    if (!payload) throw AppError.unauthorized('Invalid or expired download token');
    // Security review S3: a token minted before its user was turned off or given a temporary password stops
    // working at once, as the session it came from does.
    // Desktop: the same goes for the sign-in or the API key it was made with.
    const { user: dlUser, session: dlSession } = isDesktop()
      ? await userWithSession(payload.userId, payload.sid)
      : { user: await db.query.users.findFirst({ where: eq(users.id, payload.userId) }), session: null };
    assertUserUsable(req, dlUser);
    if (isDesktop()) {
      if (payload.impersonating && !(await actingAdminSession(payload.impersonating, payload.acting_sid))) assertLiveSession(null, undefined);
      if (payload.sid && !dlSession) assertLiveSession(null, undefined);
      if (payload.key_id && !(await isLiveApiKeyId(payload.key_id))) throw AppError.unauthorized('API key has been revoked');
    }
    // U-297: an agent user never holds a session, so no download token either.
    if (dlUser?.userType === 'agent') throw AppError.unauthorized('Invalid or expired download token');
    req.userId = payload.userId;
    req.tenantId = payload.tenantId;
    req.userRole = payload.userRole;
    // Download tokens are issued only to staff sessions; clients have no
    // PDF-export surface in /portal. Default 'staff' is safe.
    req.userType = 'staff';
    req.isSuperAdmin = payload.isSuperAdmin && (!isDesktop() || dlUser?.isSuperAdmin === true);
    req.authKind = 'download_token';
    // U-90 review L1: a token issued for a company works in that company
    // only; an X-Company-Id header or ?_company= on the URL is ignored.
    if (payload.companyId) {
      req.headers['x-company-id'] = payload.companyId;
      delete (req.query as Record<string, unknown>)['_company'];
    }
    if (isDesktop()) await workspaceFence(req);
    next();
    return;
  }

  // URL-auth happens ONLY via the ~60s ?_dl= tokens above. The
  // legacy ?_token= path (full session JWT in the query string) is gone:
  // URLs land in browser history, proxy/analytics logs, and Referer
  // headers, so a leaked link stayed replayable until token expiry. No
  // first-party caller used it — exports mint ?_dl= tokens.
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    throw AppError.unauthorized('Missing or invalid authorization header');
  }

  const token = authHeader.slice(7);
  let session: LiveSession | null = null;
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as JwtPayload & {
      iat?: number; exp?: number; typ?: string; tfa_pending?: boolean; checks_stepup?: boolean; acting_sid?: string;
    };

    // Session-SHAPE validation. Several special-purpose token families are
    // (or historically were) signed with JWT_SECRET — download tokens
    // (typ:'dl'), tfa-pending handoffs, check-signature step-up proofs,
    // portal preview tokens. None of them is a session, and accepting any
    // of them here would let a narrow-purpose token authenticate API calls
    // (e.g. a ?_dl= token bypassing its GET-only, short-TTL path by riding
    // the Authorization header). Require the full session claim set and
    // reject explicit non-session markers.
    if (!payload.userId || !payload.tenantId || !payload.role
      || payload.typ !== undefined || payload.tfa_pending !== undefined || payload.checks_stepup !== undefined) {
      throw AppError.unauthorized('Invalid or expired token');
    }

    const sid = typeof payload.sid === 'string' ? payload.sid : undefined;

    // Verify user is still active. Desktop: and look up the sign-in behind the
    // token (lan-sessions-v1), the acting person's own for acting as another.
    let user: typeof users.$inferSelect | undefined;
    if (isDesktop()) {
      ({ user, session } = await userWithSession(payload.userId, sid));
      if (payload.impersonating !== undefined) {
        session = await actingAdminSession(payload.impersonating, payload.acting_sid);
        req.acting = { adminId: payload.impersonating, chainId: payload.acting_sid ?? '', expiresAt: payload.exp ?? 0 };
      }
    } else {
      user = await db.query.users.findFirst({ where: eq(users.id, payload.userId) });
    }
    // U-230: after a temporary password (desktop only) the session may only
    // change the password, read /auth/me and sign out until it does.
    assertUserUsable(req, user);
    if (!user) throw AppError.unauthorized('Account is deactivated');
    // U-297: an agent user (an AI connection) authenticates with its API key
    // only; a session token naming one is refused whatever minted it.
    if (user.userType === 'agent') throw AppError.unauthorized('Invalid or expired token');

    req.userId = payload.userId;
    req.tenantId = payload.tenantId;
    req.userRole = payload.role;
    // user.userType is constrained at the DB layer (CHECK IN ('staff','client','agent'); agents refused above)
    // but defaults to 'staff' for any column null/legacy edge.
    req.userType = user.userType === 'client' ? 'client' : 'staff';
    req.isSuperAdmin = !!user.isSuperAdmin;
    req.impersonating = payload.impersonating;
    req.tokenIssuedAt = typeof payload.iat === 'number' ? payload.iat : undefined;
    req.authTime = typeof payload.auth_time === 'number' ? payload.auth_time : undefined;
    req.authKind = 'session';
    req.sessionChainId = sid;
    // A host sign-in extension (single sign-on) may have signed this user
    // out at its identity provider after the token was issued.
    if (!isDesktop() && await sessionRevokedByExtension({ userId: payload.userId, tenantId: payload.tenantId, sid }, payload.iat)) {
      throw AppError.unauthorized('You were signed out. Sign in again.', 'SESSION_REVOKED');
    }
    if (!isDesktop()) next();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw AppError.unauthorized('Invalid or expired token');
  }
  // Desktop: the workspace fence runs outside the token try/catch so a
  // database error is not reported as an invalid token.
  if (isDesktop()) {
    assertLiveSession(session, req.lanDevice);
    await workspaceFence(req);
    next();
  }
}

/**
 * Middleware that requires super admin role.
 * Must be used AFTER authenticate.
 *
 * Also enforces the admin idle-timeout bound (CLOUDFLARE_TUNNEL_PLAN
 * Phase 3). Tokens older than JWT_ADMIN_MAX_AGE are rejected with
 * `ADMIN_SESSION_EXPIRED` so the frontend can force a re-login on
 * admin routes without affecting the normal staff session. Skipped
 * for API-key callers (req.tokenIssuedAt is undefined) because API
 * keys have their own rotation policy.
 */
export function requireSuperAdmin(req: Request, _res: Response, next: NextFunction) {
  if (!req.isSuperAdmin) {
    throw AppError.forbidden('Super admin access required');
  }
  assertAdminSessionFresh(req);
  next();
}

/**
 * Admin session freshness — the idle (JWT_ADMIN_MAX_AGE) and absolute
 * (JWT_ADMIN_ABSOLUTE_MAX_AGE) bounds shared by every principal that uses
 * the /admin surfaces: super admins (requireSuperAdmin) AND firm members
 * with delegated admin capabilities (middleware/firm-capabilities.ts).
 * Skipped for API-key callers (req.tokenIssuedAt is undefined) because
 * API keys have their own rotation policy.
 */
export function assertAdminSessionFresh(req: Request): void {
  if (req.tokenIssuedAt) {
    const maxAgeSec = parseExpiryToSeconds(env.JWT_ADMIN_MAX_AGE);
    const ageSec = Math.floor(Date.now() / 1000) - req.tokenIssuedAt;
    if (ageSec > maxAgeSec) {
      throw AppError.unauthorized(
        `Admin session idle timeout exceeded (${Math.floor(maxAgeSec / 60)} minutes). Please sign in again.`,
        'ADMIN_SESSION_EXPIRED',
      );
    }
  }
  // Absolute bound: the SPA refreshes tokens on a timer, so a fresh `iat`
  // every 15 minutes is not evidence of a human at the keyboard. auth_time
  // is the original sign-in and survives refresh + tenant switch.
  if (req.authTime) {
    const absMaxSec = parseExpiryToSeconds(env.JWT_ADMIN_ABSOLUTE_MAX_AGE);
    const sinceAuthSec = Math.floor(Date.now() / 1000) - req.authTime;
    if (sinceAuthSec > absMaxSec) {
      throw AppError.unauthorized(
        `Admin sessions must be re-authenticated every ${Math.floor(absMaxSec / 3600)} hours. Please sign in again.`,
        'ADMIN_SESSION_EXPIRED',
      );
    }
  }
}

/**
 * Refuse non-session principals. API keys and short-lived download tokens
 * are deliberately narrow (tenant-bound, scoped, expiring/revocable);
 * letting them reach endpoints that mint a full JWT + refresh session
 * (switch-tenant) or plant durable credentials (API keys, passkeys) would
 * turn a leaked read-only key into a persistent full-role session that
 * outlives key revocation. Mount after authenticate().
 */
export function requireSessionAuth(req: Request, _res: Response, next: NextFunction) {
  if (req.authKind && req.authKind !== 'session') {
    throw AppError.forbidden('This action requires an interactive session (not an API key or download token)', 'SESSION_AUTH_REQUIRED');
  }
  next();
}

/**
 * Refuse a person acting as somebody else where the change would outlast it:
 * the account's password or sign-in settings, a key, an AI connection. Desktop
 * only; the server is unchanged. Mount after authenticate().
 */
export function refuseActingAs(req: Request, _res: Response, next: NextFunction) {
  if (isDesktop() && req.impersonating) {
    throw AppError.forbidden('Sign in as yourself to do this', 'IMPERSONATING');
  }
  next();
}
