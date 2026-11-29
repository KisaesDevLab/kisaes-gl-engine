// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Request-scoped actor context for the closed-period rule (TB module
// ADR-TB-04). checkLockDate sits at the bottom of ~20 posting services;
// threading { userType, overrideConfirmed } through every signature
// would smear a transport concern across the domain layer. Instead the
// transactions router runs its handlers inside this AsyncLocalStorage
// and the choke point reads it. Paths that never enter the store
// (importers, schedulers, api-v2, MCP) present no actor → hard 423,
// which is exactly the "jobs fail items gracefully, never bypass"
// behavior 10.6 requires.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request, Response, NextFunction } from 'express';
import type { LockDateContext } from './ledger.service.js';
import { isAgentPrincipal } from './principal-context.js';

const storage = new AsyncLocalStorage<LockDateContext>();

export function getLockContext(): LockDateContext | undefined {
  return storage.getStore();
}

/**
 * Takes `closingPassword` (U-15) out of a JSON body: returns it when it is a
 * string and deletes the key either way, so the password never reaches a
 * schema, a service input, an audit row or a log. Anything that is not a
 * non-empty string counts as absent.
 */
export function takeClosingPassword(req: Request): string | undefined {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || !('closingPassword' in body)) return undefined;
  const value = body['closingPassword'];
  delete body['closingPassword'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Forgets the request's closing-date password and override confirmation.
 * Called when the response is done: AsyncLocalStorage hands the same store
 * to anything the handler started without awaiting (timers, queued work),
 * which must not be able to open the closed period after the request.
 */
export function clearLockContextSecrets(ctx: LockDateContext): void {
  delete ctx.closingPassword;
  delete ctx.verifiedClosingPasswordHashes;
  ctx.overrideConfirmed = false;
}

// Express middleware: carries the caller's identity, the request's
// overrideConfirmed flag and its closing-date password into everything the
// handler awaits. They are not cleared after the first checkLockDate: one
// request may check several dates (an update checks the old and the new
// one, a payment may post more than one transaction). They are cleared
// once the response has finished or the connection closed.
/**
 * Runs `fn` with a closed-period context that can never open a closed
 * period: no closing-date password and no staff override (the recurring
 * catch-up run, U-63). Anything `fn` posts into a closed period gets the
 * hard 423, whatever the surrounding request carried.
 */
export function runWithoutOverride<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run({ userType: 'client', overrideConfirmed: false }, fn);
}

/**
 * Runs `fn` with an explicit closed-period context, for background work a
 * request started (a Bulk Import batch job, U-262). The request's own store
 * is wiped when its response finishes, so the job gets its own copy, made
 * before the answer, and clears it when done (clearLockContextSecrets).
 */
export function runWithLockContext<T>(ctx: LockDateContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

export function lockContextMiddleware(req: Request, res: Response, next: NextFunction) {
  // Taken out of the body for everyone, so it never reaches a schema or a log.
  const taken = takeClosingPassword(req);
  // U-298 (agent-no-override-v1, Q-332): an AI connection never opens a
  // closed period, so neither its closing-date password nor its override
  // confirmation enters the context (checkLockDate refuses it as well).
  const agent = isAgentPrincipal(req);
  const closingPassword = agent ? undefined : taken;
  const ctx: LockDateContext = {
    userType: req.userType === 'client' ? 'client' : 'staff',
    overrideConfirmed: !agent && (req.body as { overrideConfirmed?: unknown } | undefined)?.overrideConfirmed === true,
    userId: req.userId,
    ...(closingPassword !== undefined ? { closingPassword } : {}),
  };
  const clear = () => clearLockContextSecrets(ctx);
  res.once('finish', clear);
  res.once('close', clear);
  storage.run(ctx, next);
}
