// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Main-pool connection timeout (U-345b, ClientLedger resource review S1).
 *
 * With a small DB_POOL_MAX (the desktop app passes 10), a pool with no
 * connectionTimeoutMillis lets a request wait for a connection forever: a
 * burst of requests that each hold one connection and ask for a second (an
 * audit row written on its own connection, a tenant export's archive
 * connection plus its queries) can take every connection and wait on each
 * other, and /health (its own pool) still answers. With a timeout the wait
 * ends in 503 DB_BUSY through the global error handler and the waiter's
 * held connection is released.
 *
 * Pure: no env or db import, so the error handler and tests can load it.
 */

import { AppError } from '../utils/errors.js';

/** Desktop default when DB_CONNECT_TIMEOUT_MS is unset. */
export const DESKTOP_CONNECT_TIMEOUT_MS = 30_000;

/**
 * The main pool's connectionTimeoutMillis. An explicit DB_CONNECT_TIMEOUT_MS
 * wins (0 = no limit); unset, desktop waits at most 30 s and a server keeps
 * node-postgres's default, no limit (unchanged).
 */
export function resolveConnectTimeoutMs(configured: number | undefined, desktop: boolean): number {
  if (configured !== undefined) return configured;
  return desktop ? DESKTOP_CONNECT_TIMEOUT_MS : 0;
}

/**
 * The two errors node-postgres raises when connectionTimeoutMillis runs out:
 * waiting for a free pool slot (pg-pool), or opening a new connection that
 * the server did not accept in time. Neither has a code, so the message is
 * matched (pool-timeout.test.ts produces both from a real pool, so a pg
 * upgrade that changes them fails there).
 */
const POOL_TIMEOUT_MESSAGES = [
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
];

/** True for a pool connect timeout, also when wrapped (drizzle's DrizzleQueryError keeps it as `cause`). */
export function isPoolTimeout(e: unknown): boolean {
  let err = e as { message?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; err && depth < 5; depth++) {
    if (typeof err.message === 'string' && POOL_TIMEOUT_MESSAGES.includes(err.message)) return true;
    err = err.cause as typeof err;
  }
  return false;
}

/**
 * 503 DB_BUSY. Like RETRY from the global handler, it does not promise that
 * nothing was saved (a request that commits in steps may have saved one);
 * a resend under the same Idempotency-Key replays a stored result.
 */
export function dbBusyError(): AppError {
  return new AppError(503, 'The books are busy and no database connection came free in time. Try again in a moment.', 'DB_BUSY');
}

/** Seconds a client should wait before resending after DB_BUSY. */
export const DB_BUSY_RETRY_AFTER_SECONDS = 5;
