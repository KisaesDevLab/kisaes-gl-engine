// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Report result cache (services/report-cache.ts) on Balance Sheet and Trial
// Balance: a repeat request is served from the cache and is identical to the
// fresh one; posting, voiding, renaming an account and a different query each
// give a fresh result that matches a direct, uncached computation to the cent.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import { and, eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { db } from '../db/index.js';
import { accounts } from '../db/schema/index.js';
import * as ledger from '../services/ledger.service.js';
import * as reportService from '../services/report.service.js';
import { renderMetrics } from '../utils/metrics.js';
import { reportsRouter } from './reports.routes.js';
import { Harness, type Co } from './receivables.test-support.js';

const h = new Harness();
let c: Co;

beforeEach(async () => {
  await h.start([['/api/v1/reports', reportsRouter]]);
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

const get = (p: string) => h.request('GET', `/api/v1/reports${p}`, c.token);

async function cacheHits(report: string): Promise<number> {
  const text = await renderMetrics();
  const line = text.split('\n').find((l) => l.startsWith('report_cache_requests_total')
    && l.includes(`report="${report}"`) && l.includes('cached="true"'));
  return line ? Number(line.trim().split(/\s+/).pop()) : 0;
}

async function deposit(date: string, amount: string): Promise<string> {
  const t = await ledger.postTransaction(c.tenantId, {
    txnType: 'deposit', txnDate: date,
    lines: [
      { accountId: c.roles['checking']!, debit: amount, credit: '0' },
      { accountId: c.roles['income']!, debit: '0', credit: amount },
    ],
  } as never, c.userId, c.companyId);
  return (t as { id: string }).id;
}

describe('report cache', () => {
  it('serves a repeat Balance Sheet from the cache, and posting, voiding or renaming gives the fresh answer', async () => {
    await deposit('2026-01-10', '125.50');
    const path = '/balance-sheet?as_of_date=2026-06-30';
    const first = await get(path);
    expect(first.status).toBe(200);
    const hits0 = await cacheHits('balance-sheet');
    const second = await get(path);
    expect(second.json).toEqual(first.json);
    expect(await cacheHits('balance-sheet')).toBe(hits0 + 1);

    // A posting moves the ledger stamp: a new total, equal to an uncached build.
    const id = await deposit('2026-02-10', '74.50');
    const afterPost = await get(path);
    expect(afterPost.json).not.toEqual(first.json);
    const fresh = JSON.parse(JSON.stringify(
      await reportService.buildBalanceSheet(c.tenantId, '2026-06-30', 'accrual', c.companyId, null, null),
    )) as Record<string, unknown>;
    for (const [k, v] of Object.entries(fresh)) expect(afterPost.json[k], k).toEqual(v);
    expect(JSON.stringify(fresh)).toContain('200');

    // The posting replaced the entry rather than adding a second one.
    const redis = new Redis(process.env['REDIS_URL'] ?? 'redis://localhost:6379', { lazyConnect: true });
    try {
      await redis.connect();
      const keys = await redis.keys(`*report:v*:${c.tenantId}:balance-sheet:*`);
      expect(keys).toHaveLength(1);
    } finally {
      redis.disconnect();
    }

    // Voiding is a transaction update: the stamp moves again.
    await ledger.voidTransaction(c.tenantId, id, 'test', c.userId);
    const afterVoid = await get(path);
    expect(afterVoid.json).toEqual(first.json);

    // An account rename does not move the ledger stamp; the account hash does.
    await db.update(accounts).set({ name: 'Renamed Checking XYZ' })
      .where(and(eq(accounts.tenantId, c.tenantId), eq(accounts.id, c.roles['checking']!)));
    const afterRename = await get(path);
    expect(JSON.stringify(afterRename.json)).toContain('Renamed Checking XYZ');
  });

  it('keys on every query parameter and matches an uncached Trial Balance to the cent', async () => {
    await deposit('2026-03-01', '10.01');
    await deposit('2026-04-01', '20.02');
    const a = await get('/trial-balance?start_date=2026-01-01&end_date=2026-03-31');
    const b = await get('/trial-balance?start_date=2026-01-01&end_date=2026-04-30');
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.json).not.toEqual(b.json);
    const hits0 = await cacheHits('trial-balance');
    const again = await get('/trial-balance?end_date=2026-04-30&start_date=2026-01-01');
    expect(await cacheHits('trial-balance')).toBe(hits0 + 1);
    expect(again.json).toEqual(b.json);
    const fresh = JSON.parse(JSON.stringify(
      await reportService.buildTrialBalance(c.tenantId, '2026-01-01', '2026-04-30', c.companyId, null, 'accrual'),
    )) as Record<string, unknown>;
    for (const [k, v] of Object.entries(fresh)) expect(again.json[k], k).toEqual(v);
  });

  it('caches per company scope (consolidated is its own entry)', async () => {
    await deposit('2026-05-01', '5.00');
    const one = await get('/balance-sheet?as_of_date=2026-06-30');
    const all = await get('/balance-sheet?as_of_date=2026-06-30&scope=consolidated');
    expect(one.status).toBe(200);
    expect(all.status).toBe(200);
    const hits0 = await cacheHits('balance-sheet');
    await get('/balance-sheet?as_of_date=2026-06-30&scope=consolidated');
    expect(await cacheHits('balance-sheet')).toBe(hits0 + 1);
  });
});
