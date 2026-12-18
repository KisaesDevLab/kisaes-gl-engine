// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { env } from '../config/env.js';
import * as schema from './schema/index.js';
import { isDesktop } from '../desktop/profile.js';
import { resolveConnectTimeoutMs } from './pool-timeout.js';

/**
 * Desktop: a pool connection is closed after this many uses (P33 review M7).
 * The record-stamp triggers keep a transaction-local setting per record they
 * touch (0286, `mybooks.s_*`). Its value ends with the transaction, but
 * PostgreSQL keeps each setting's name for the life of the connection (about
 * 460 bytes each; RESET ALL and DISCARD ALL free nothing, measured on 16), so
 * a long-lived connection would grow without bound. Recycling bounds it; a
 * new local connection costs a few milliseconds per thousand uses.
 */
export const DESKTOP_POOL_MAX_USES = 1000;

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  // DB_POOL_MAX, default 20 (U-345: the desktop app sets a smaller cap).
  max: env.DB_POOL_MAX,
  // DB_CONNECT_TIMEOUT_MS (U-345b): with a small pool, a request that waits
  // for a connection gives up after this long (503 DB_BUSY) instead of
  // hanging. Unset: 30 s on desktop; 0 (no limit) on a server, as before.
  connectionTimeoutMillis: resolveConnectTimeoutMs(env.DB_CONNECT_TIMEOUT_MS, isDesktop()),
  // Desktop only (U-291, stale-all-v1): every connection starts with
  // mybooks.desktop = on, which turns on the record-stamp triggers (and,
  // from U-294, the change feed). The server appliance never sets it.
  ...(isDesktop() ? { options: '-c mybooks.desktop=on', maxUses: DESKTOP_POOL_MAX_USES } : {}),
});

// An idle connection that fails (the server restarted or ended it) is
// dropped by the pool; without a listener node-postgres re-throws the
// 'error' event and the process exits (an uncaught exception).
pool.on('error', (err) => {
  console.error('[db] idle connection error:', err.message);
});

/**
 * /health's own connection (ClientLedger P33 soak): its `SELECT 1` never
 * waits for a connection of the main pool, which requests waiting on row
 * locks can hold for seconds, so a busy engine still answers its
 * supervisor's health check at once. One connection, kept while probes
 * come; it never keeps the process alive. Takes no locks and sets nothing.
 */
const healthPool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 30_000,
  allowExitOnIdle: true,
});
healthPool.on('error', (err) => {
  console.error('[db] health connection error:', err.message);
});

export const db = drizzle(pool, { schema });
export { pool, healthPool };

// Drizzle's transaction handle (the parameter passed to db.transaction's
// callback) exposes the same query interface as `db`, but TypeScript treats
// the two as distinct types. Helpers that need to work both with the global
// pool and inside an active transaction take a `DbOrTx` parameter.
//
// The Parameters<Parameters<...>[0]>[0] trick extracts the type from the
// existing API surface so we don't have to import internal Drizzle types
// (which differ across drivers and Drizzle versions).
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type DbOrTx = typeof db | Tx;
