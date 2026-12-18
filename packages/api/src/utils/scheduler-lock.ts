// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import pg from 'pg';
import { env } from '../config/env.js';

// Postgres advisory-lock wrapper so only one process runs a given scheduled
// cycle at a time. Without this, horizontal scale (two api pods, the API's
// fallback schedulers beside the worker, two prod restarts overlapping)
// duplicates the work: both hit `processAllDue` at the same tick, and while
// correctness holds the DB does 2x the useless SELECT/UPDATE traffic.
//
// `pg_try_advisory_lock(bigint)` returns false immediately if another
// session holds the same key, so missing a cycle when another process has
// the lock is the intended failure mode.
//
// Session-level advisory locks belong to the connection that took them, so
// lock and unlock must run on the same connection. They used to be two
// separate calls on the shared request pool, which could hand the unlock to
// a different connection: the unlock then did nothing and the lock stayed
// held until that pooled connection closed, silently skipping every later
// cycle of that scheduler in every process. Every lock and unlock now goes
// through one dedicated connection (`lockPool`, max 1, never idled out), so
// they always meet. If that connection dies, Postgres releases its locks.
//
// Advisory locks stack within one session, so a second cycle of the same
// scheduler in this process (an interval tick while the last cycle still
// runs) would also get the lock. `heldHere` refuses it.
//
// Keys are derived via Postgres' `hashtext(name)` cast to bigint so each
// scheduler has a stable, collision-unlikely 64-bit identifier without a
// central registry.

let lockPool: pg.Pool | null = null;

function getLockPool(): pg.Pool {
  if (!lockPool) {
    lockPool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      max: 1,
      // Never close the idle connection: it holds the locks.
      idleTimeoutMillis: 0,
      // ...but never keep the process alive for it either.
      allowExitOnIdle: true,
    });
    lockPool.on('error', (err) => {
      // The connection died; Postgres has released its locks. The pool opens
      // a new one on the next call.
      console.error('[scheduler-lock] lock connection error:', err.message);
    });
  }
  return lockPool;
}

const heldHere = new Set<string>();

export async function withSchedulerLock<T>(
  name: string,
  fn: () => Promise<T>,
): Promise<T | null> {
  if (heldHere.has(name)) return null;
  heldHere.add(name);
  try {
    const acquired = await getLockPool().query<{ ok: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS ok',
      [name],
    );
    if (acquired.rows[0]?.ok !== true) return null;

    try {
      return await fn();
    } finally {
      try {
        await getLockPool().query('SELECT pg_advisory_unlock(hashtext($1)::bigint)', [name]);
      } catch {
        // best-effort: if the connection is gone, so is the lock
      }
    }
  } finally {
    heldHere.delete(name);
  }
}

/** Close the lock connection (shutdown and tests); releases every lock it holds. */
export async function closeSchedulerLockPool(): Promise<void> {
  const p = lockPool;
  lockPool = null;
  if (p) await p.end().catch(() => undefined);
}
