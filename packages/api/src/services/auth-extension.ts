// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { RequestHandler } from 'express';
import { isDesktop } from '../desktop/profile.js';

/**
 * A sign-in extension a host product plugs into the server (MyBooks's Vibe
 * Auth single sign-on). The engine knows nothing about the extension's
 * protocol and never imports its packages: the host registers one before
 * the app module loads, and app.ts / authenticate() call the hooks below.
 * Server mode only; app.ts mounts nothing in desktop mode.
 *
 * With nothing registered every hook is skipped, so the engine behaves
 * exactly as it does without this file.
 */
export interface AuthExtension {
  /** A short name for logs. */
  name: string;
  /** Path the routes are mounted under, e.g. '/auth'. Not under /api/. */
  mountPath: string;
  /** The routes. Mounted after the body parsers, behind the staff IP allowlist. */
  handler: RequestHandler;
  /**
   * Sub-paths of mountPath (as `req.path` sees them, e.g. '/oidc/backchannel')
   * that skip the staff IP allowlist: server-to-server calls from the
   * identity provider, which never come from a staff address.
   */
  allowlistExemptPaths?: readonly string[];
  /**
   * Whether a session access token must be refused although it verifies:
   * the user was signed out at the identity provider after `issuedAtMs`.
   * Called on every session-token request. An error is logged and the token
   * accepted: the other sign-in methods must keep working when the
   * extension's store is unavailable, and the refresh rows the extension
   * deletes on sign-out still end the session within one access-token life.
   */
  isSessionRevoked?(session: { userId: string; tenantId: string; sid?: string }, issuedAtMs: number): Promise<boolean>;
  /**
   * Whether this session chain (the verified access token's `sid`) was
   * started by the extension's own sign-in (single sign-on) for this user.
   * Only the extension's server-side records may answer; never anything the
   * browser sends. Asked where the engine would otherwise make the user type
   * their sign-in password again (the owner reset of a forgotten closing date
   * password). Unlike isSessionRevoked an error here means "no": the
   * password stays required.
   */
  isExtensionSession?(session: { userId: string; sid: string }): Promise<boolean>;
  /**
   * Runs once after the app module has loaded, before the server listens.
   * An error is logged and the server starts anyway (the extension must not
   * keep the other sign-in methods from starting).
   */
  start?(): Promise<void>;
}

let registered: AuthExtension | null = null;

/** Register the host's extension. Call before the app module is imported. */
export function registerAuthExtension(ext: AuthExtension): void {
  if (!ext.mountPath.startsWith('/') || ext.mountPath.startsWith('/api/') || ext.mountPath === '/api') {
    throw new Error(`auth extension "${ext.name}": mountPath must start with "/" and must not be under /api/`);
  }
  registered = ext;
}

export function getAuthExtension(): AuthExtension | null {
  return registered;
}

/** Test seam. */
export function clearAuthExtension(): void {
  registered = null;
}

/** authenticate()'s check: false when nothing is registered, or on any error (see isSessionRevoked). */
export async function sessionRevokedByExtension(
  session: { userId: string; tenantId: string; sid?: string },
  issuedAtSec: number | undefined,
): Promise<boolean> {
  const check = registered?.isSessionRevoked;
  if (!check || typeof issuedAtSec !== 'number') return false;
  try {
    return await check(session, issuedAtSec * 1000);
  } catch (err) {
    console.error(`[auth-extension] ${registered?.name ?? '?'}: revocation check failed; token accepted`, err);
    return false;
  }
}

/**
 * Whether the session came from the registered extension's sign-in (single
 * sign-on). Fails closed: false with nothing registered, in desktop mode,
 * without a session chain (an API key, an AI connection), or on any error.
 */
export async function sessionSignedInByExtension(session: { userId?: string; sid?: string }): Promise<boolean> {
  const check = registered?.isExtensionSession;
  if (!check || isDesktop() || !session.userId || !session.sid) return false;
  try {
    return (await check({ userId: session.userId, sid: session.sid })) === true;
  } catch (err) {
    console.error(`[auth-extension] ${registered?.name ?? '?'}: sign-in method check failed; treated as not single sign-on`, err);
    return false;
  }
}

/** Runs the extension's start(); never throws. */
export async function startAuthExtension(): Promise<void> {
  if (!registered?.start) return;
  try {
    await registered.start();
  } catch (err) {
    console.error(`[auth-extension] ${registered.name}: start failed; the other sign-in methods are unaffected`, err);
  }
}
