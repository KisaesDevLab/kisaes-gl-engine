// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// withSchedulerLock against the test database: the lock is released after
// every cycle (the unlock runs on the connection that locked), a second
// cycle of the same scheduler in this process is refused, and another
// session cannot take the lock while a cycle runs.

import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { closeSchedulerLockPool, withSchedulerLock } from './scheduler-lock.js';

const other = new pg.Pool({ connectionString: process.env['DATABASE_URL'], max: 1 });

async function heldAnywhere(name: string): Promise<boolean> {
  const r = await other.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM pg_locks
      WHERE locktype = 'advisory' AND granted
        AND ((classid::bigint << 32) | objid::bigint) = (hashtext($1)::bigint & x'FFFFFFFFFFFFFFFF'::bigint)`,
    [name],
  );
  return r.rows[0]?.n !== '0';
}

async function otherSessionCanLock(name: string): Promise<boolean> {
  const client = await other.connect();
  try {
    const r = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS ok', [name]);
    if (r.rows[0]?.ok) await client.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)', [name]);
    return r.rows[0]?.ok === true;
  } finally {
    client.release();
  }
}

afterAll(async () => {
  await closeSchedulerLockPool();
  await other.end();
});

describe('withSchedulerLock', () => {
  it('releases the lock after many cycles, so other sessions can take it', async () => {
    const name = `test-lock-release-${Date.now()}`;
    for (let i = 0; i < 25; i++) {
      expect(await withSchedulerLock(name, async () => i)).toBe(i);
    }
    expect(await heldAnywhere(name)).toBe(false);
    expect(await otherSessionCanLock(name)).toBe(true);
  });

  it('releases the lock when the cycle throws', async () => {
    const name = `test-lock-throw-${Date.now()}`;
    await expect(withSchedulerLock(name, async () => { throw new Error('cycle failed'); })).rejects.toThrow('cycle failed');
    expect(await otherSessionCanLock(name)).toBe(true);
  });

  it('refuses a second cycle in this process and holds the lock against other sessions while running', async () => {
    const name = `test-lock-overlap-${Date.now()}`;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const first = withSchedulerLock(name, async () => { await gate; return 'first'; });
    await new Promise((r) => setTimeout(r, 50));
    expect(await withSchedulerLock(name, async () => 'second')).toBeNull();
    expect(await otherSessionCanLock(name)).toBe(false);
    release();
    expect(await first).toBe('first');
    expect(await otherSessionCanLock(name)).toBe(true);
  });

  it('skips the cycle when another session holds the lock', async () => {
    const name = `test-lock-busy-${Date.now()}`;
    const client = await other.connect();
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1)::bigint)', [name]);
      let ran = false;
      expect(await withSchedulerLock(name, async () => { ran = true; })).toBeNull();
      expect(ran).toBe(false);
      await client.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)', [name]);
    } finally {
      client.release();
    }
  });
});
