// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Background work on a client, as seen by every process (server only).
 *
 * The tenant fence lives in one process, but on a server the document,
 * statement, bill and report jobs and the bank sync run in the worker
 * container too. Such work holds the client's advisory lock *shared* while it
 * runs; "Delete client completely" takes the same lock exclusively, so it is
 * refused while work runs, and work that starts during a delete is refused
 * (and retried by its backend). PostgreSQL drops the lock when the process
 * dies, so nothing stays locked after a crash.
 *
 * The locks have their own small pool: a job can run for minutes and needs
 * main-pool connections meanwhile, so holding one of those per job could
 * leave none. Whoever waits here for a connection holds nothing.
 */

import pg from 'pg';
import { env } from '../../config/env.js';
import { TENANT_LOCK_NAMESPACE } from './session.js';
import { tenantBusy } from './tenant-fence.js';

const lockPool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10, idleTimeoutMillis: 30_000, allowExitOnIdle: true, keepAlive: true });
lockPool.on('error', (err) => {
  console.error('[tenant-work-lock] idle connection error:', err.message);
});

/**
 * Runs `fn` with the shared lock of every client in `tenantIds`, passing the
 * ids that still exist; `undefined` without running it when none does (the
 * client was deleted). 409 TENANT_BUSY when one of them is being deleted.
 * Read what the work depends on inside `fn`, after the lock.
 */
export async function withTenantWorkLock<T>(tenantIds: readonly string[], fn: (live: ReadonlySet<string>) => Promise<T>): Promise<T | undefined> {
  const ids = [...new Set(tenantIds.map((t) => t.toLowerCase()))].sort();
  const client = await lockPool.connect();
  const onError = (err: Error) => console.error('[tenant-work-lock] connection lost while work was running:', err.message);
  client.on('error', onError);
  let clean = false;
  try {
    for (const id of ids) {
      const r = await client.query('SELECT pg_try_advisory_lock_shared($1, hashtext($2::text)) AS ok', [TENANT_LOCK_NAMESPACE, id]);
      if (!(r.rows[0] as { ok: boolean }).ok) throw tenantBusy();
    }
    const rows = (await client.query('SELECT id::text AS id FROM tenants WHERE id::text = ANY($1::text[])', [ids])).rows as Array<{ id: string }>;
    const live = new Set(rows.map((x) => x.id));
    return live.size > 0 ? await fn(live) : undefined;
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock_all()');
      clean = true;
    } catch { /* the connection is closed below, which releases the locks */ }
    client.off('error', onError);
    client.release(!clean);
  }
}
