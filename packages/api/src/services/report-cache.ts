// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Result cache for the slow whole-history reports (MyBooks scaling review).
 * Balance Sheet and Trial Balance re-add every journal line since the
 * company began on every view; on a company with 500,000 lines that is
 * 0.4-1 s each time. The TB workpaper already caches this way (ADR-TB-01).
 *
 * Invalidation is exact by construction: the entry stores the source state
 * it was computed from, and is used only when the current source state is
 * identical. The source state is:
 *
 * - gl_version_stamps: bumped by every journal line insert, update and
 *   delete, every transaction update, and every payment, bill payment and
 *   vendor credit application (migrations 0144, 0277). For a consolidated
 *   report, every company's stamp in the tenant.
 * - A hash of the tenant's accounts and companies rows (names, numbers,
 *   types, parents, fiscal year, accounting method...), and the count and
 *   latest change of its tags and projects. These change without moving
 *   the ledger stamp.
 *
 * The key is what the request asks for: the report name, tenant, company
 * scope, every query parameter but the output format, today's date
 * (defaults resolve to it) and the viewer's hidden accounts (U-33), which
 * the report leaves out. The source state is not in the key, so a posting
 * overwrites the entry instead of adding one: Redis runs with noeviction for
 * the job queue, and one entry per distinct request keeps the cache small.
 *
 * The TTL (15 minutes) is garbage collection, not correctness. Entries over
 * MAX_ENTRY_BYTES are not stored. Redis-optional: without Redis, or on any
 * Redis error, the report is computed as before.
 */

import crypto from 'node:crypto';
import type { Request } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { hiddenAccountIds } from './visibility.js';
import { tbCacheGet, tbCacheSet } from './tb/tb-redis.js';
import { incCounter } from '../utils/metrics.js';

/** Bump when a cached report's shape changes, so old entries are never read. */
const CACHE_VERSION = 1;
const TTL_SECONDS = 15 * 60;
export const MAX_ENTRY_BYTES = 256 * 1024;

/** Everything in the database a cached report depends on, as one string. */
async function sourceState(tenantId: string, companyId: string | null): Promise<string> {
  const stamp = companyId
    ? sql`(SELECT COALESCE(SUM(counter), 0) FROM gl_version_stamps
            WHERE tenant_id = ${tenantId} AND company_id IN (${companyId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid))`
    : sql`(SELECT COALESCE(SUM(counter), 0) FROM gl_version_stamps WHERE tenant_id = ${tenantId})`;
  const r = await db.execute(sql`
    SELECT ${stamp}::text AS stamp,
      md5(COALESCE((SELECT string_agg((to_jsonb(a) - 'balance')::text, '|' ORDER BY a.id)
                      FROM accounts a WHERE a.tenant_id = ${tenantId}), '')
       || COALESCE((SELECT string_agg(row_to_json(c)::text, '|' ORDER BY c.id) FROM companies c WHERE c.tenant_id = ${tenantId}), '')
       || (SELECT count(*)::text || ':' || COALESCE(max(updated_at)::text, '') FROM tags WHERE tenant_id = ${tenantId})
       || (SELECT count(*)::text || ':' || COALESCE(max(updated_at)::text, '') FROM projects WHERE tenant_id = ${tenantId})
      ) AS meta`);
  const row = (r.rows as Array<{ stamp: string; meta: string }>)[0];
  return `${row?.stamp ?? '0'}:${row?.meta ?? ''}`;
}

function queryKey(req: Request): string {
  const q = req.query as Record<string, unknown>;
  const entries = Object.keys(q)
    .filter((k) => k !== 'format')
    .sort()
    .map((k) => [k, q[k]]);
  return JSON.stringify(entries);
}

/**
 * The report `name` for this request, from the cache when the books and
 * everything else it reads are unchanged, else from `compute` (then stored).
 * `companyId` is the report's company scope (null = consolidated).
 */
export async function cachedReport<T>(
  req: Request,
  name: string,
  companyId: string | null,
  compute: () => Promise<T>,
): Promise<T> {
  let key: string | null = null;
  let state = '';
  try {
    const [current, hidden] = await Promise.all([sourceState(req.tenantId, companyId), hiddenAccountIds()]);
    state = current;
    const today = new Date().toISOString().slice(0, 10);
    const digest = crypto.createHash('sha256')
      .update([CACHE_VERSION, name, req.tenantId, companyId ?? 'all', today, queryKey(req), [...hidden].sort().join(',')].join('\n'))
      .digest('hex');
    key = `report:v${CACHE_VERSION}:${req.tenantId}:${name}:${digest}`;
    const hit = await tbCacheGet<CacheEntry<T>>(key);
    if (hit !== null && hit.state === state) {
      incCounter('report_cache_requests_total', 'Cached report requests', { report: name, cached: 'true' });
      return hit.value;
    }
  } catch {
    // The cache never decides the answer: on any error, compute it.
    key = null;
  }
  const value = await compute();
  incCounter('report_cache_requests_total', 'Cached report requests', { report: name, cached: 'false' });
  if (key) {
    try {
      const entry: CacheEntry<T> = { state, value };
      if (Buffer.byteLength(JSON.stringify(entry)) <= MAX_ENTRY_BYTES) await tbCacheSet(key, entry, TTL_SECONDS);
    } catch {
      // Not stored; the answer is already computed.
    }
  }
  return value;
}

interface CacheEntry<T> {
  /** sourceState() when `value` was computed. */
  state: string;
  value: T;
}
