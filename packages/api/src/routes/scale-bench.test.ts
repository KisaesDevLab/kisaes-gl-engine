// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Scale benchmark (MyBooks scaling review): one company with a large
// history, and the time the main read paths take on it through the full
// app (authentication, company context and every other middleware
// included). Gated by SCALE_BENCH=1; never part of the normal suite.
//
//   SCALE_BENCH=1 [SCALE_BENCH_TXNS=250000] [SCALE_BENCH_RUNS=3] \
//     npx vitest run src/routes/scale-bench.test.ts
//
// The history is written with SQL (seconds, not hours): SCALE_BENCH_TXNS
// posted transactions over five years, two lines each (bank and one of
// 12 income/expense accounts), so 2 x TXNS journal lines; bank lines up
// to the last year are reconciled, one reconciliation a month. Each path
// runs once to warm up, then SCALE_BENCH_RUNS times; the median and the
// slowest are printed as a table. It asserts only that every call
// answers 200, so it measures without becoming a flaky budget test.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts } from '../db/schema/index.js';
import { Harness, type Co } from './receivables.test-support.js';

const BENCH = process.env['SCALE_BENCH'] === '1';
const TXNS = Number(process.env['SCALE_BENCH_TXNS'] ?? 250_000);
const RUNS = Number(process.env['SCALE_BENCH_RUNS'] ?? 3);
const LAST = '2025-12-31';

const h = new Harness();
let c: Co;
let server: Server;
let port = 0;
let bank = '';
let expense = '';

function get(path: string): Promise<{ status: number; ms: number; bytes: number }> {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const req = http.request({
      hostname: '127.0.0.1', port, path, method: 'GET',
      headers: { Authorization: `Bearer ${c.token}`, 'X-Company-Id': c.companyId },
    }, (res) => {
      let bytes = 0;
      res.on('data', (ch: Buffer) => { bytes += ch.length; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, ms: Number(process.hrtime.bigint() - t0) / 1e6, bytes }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function seed(): Promise<void> {
  const tid = c.tenantId;
  const cid = c.companyId;
  bank = c.roles['checking']!;
  const pick = await db.select({ id: accounts.id, type: accounts.accountType }).from(accounts)
    .where(and(eq(accounts.tenantId, tid), sql`${accounts.accountType} IN ('revenue', 'expense')`, sql`${accounts.systemTag} IS NULL`))
    .limit(12);
  expense = pick.find((a) => a.type === 'expense')!.id;
  const ids = pick.map((a) => a.id);
  const types = pick.map((a) => a.type);
  const t0 = Date.now();
  // Transactions: deposits to revenue accounts, expenses from expense accounts.
  await db.execute(sql`
    INSERT INTO transactions (tenant_id, company_id, txn_type, txn_date, status, total, memo, txn_number)
    SELECT ${tid}::uuid, ${cid}::uuid,
           CASE WHEN (${sql.raw(`ARRAY[${types.map((t) => `'${t}'`).join(',')}]`)})[1 + (g % ${ids.length})] = 'revenue' THEN 'deposit' ELSE 'expense' END,
           DATE '2021-01-01' + (g % 1826),
           'posted', ((g % 997) + 1)::numeric(19,4), 'bench ' || g, 'B' || g
      FROM generate_series(1, ${TXNS}) g`);
  // Two lines each, in one statement (the GL stamp trigger is per statement).
  await db.execute(sql`
    WITH t AS (
      SELECT id, total, txn_type, row_number() OVER (ORDER BY txn_number) AS g
        FROM transactions WHERE tenant_id = ${tid} AND memo LIKE 'bench %')
    INSERT INTO journal_lines (tenant_id, company_id, transaction_id, account_id, debit, credit, line_order)
    SELECT ${tid}::uuid, ${cid}::uuid, t.id, ${bank}::uuid,
           CASE WHEN t.txn_type = 'deposit' THEN t.total ELSE 0 END,
           CASE WHEN t.txn_type = 'deposit' THEN 0 ELSE t.total END, 0 FROM t
    UNION ALL
    SELECT ${tid}::uuid, ${cid}::uuid, t.id, (${sql.raw(`ARRAY[${ids.map((i) => `'${i}'::uuid`).join(',')}]`)})[1 + (t.g % ${ids.length})],
           CASE WHEN t.txn_type = 'deposit' THEN 0 ELSE t.total END,
           CASE WHEN t.txn_type = 'deposit' THEN t.total ELSE 0 END, 1 FROM t`);
  // Monthly reconciliations of the bank account through the last year.
  await db.execute(sql`
    INSERT INTO reconciliations (tenant_id, company_id, account_id, statement_date, statement_ending_balance, beginning_balance, status)
    SELECT ${tid}::uuid, ${cid}::uuid, ${bank}::uuid, (d + interval '1 month - 1 day')::date, 0, 0, 'complete'
      FROM generate_series(DATE '2021-01-01', DATE '2024-12-01', interval '1 month') d`);
  await db.execute(sql`
    INSERT INTO reconciliation_lines (reconciliation_id, journal_line_id, is_cleared, cleared_at)
    SELECT r.id, jl.id, true, now()
      FROM journal_lines jl
      JOIN transactions t ON t.id = jl.transaction_id
      JOIN reconciliations r ON r.tenant_id = jl.tenant_id AND r.account_id = jl.account_id
           AND date_trunc('month', t.txn_date) = date_trunc('month', r.statement_date)
     WHERE jl.tenant_id = ${tid} AND jl.account_id = ${bank} AND t.txn_date <= DATE '2024-12-31'`);
  // VACUUM, not only ANALYZE: earlier runs leave dead rows that skew timings.
  await db.execute(sql`VACUUM ANALYZE transactions`);
  await db.execute(sql`VACUUM ANALYZE journal_lines`);
  await db.execute(sql`VACUUM ANALYZE reconciliation_lines`);
  process.stderr.write(`[scale-bench] seeded ${TXNS} transactions / ${TXNS * 2} lines in ${((Date.now() - t0) / 1000).toFixed(1)} s\n`);
}

async function cleanBench(tenantId: string): Promise<void> {
  await db.execute(sql`DELETE FROM reconciliation_lines WHERE reconciliation_id IN (SELECT id FROM reconciliations WHERE tenant_id = ${tenantId})`);
  await db.execute(sql`DELETE FROM reconciliations WHERE tenant_id = ${tenantId}`);
  // The harness collects transaction ids into one IN list, too long here.
  await db.execute(sql`DELETE FROM journal_lines WHERE tenant_id = ${tenantId}`);
  await db.execute(sql`DELETE FROM transactions WHERE tenant_id = ${tenantId}`);
}

beforeAll(async () => {
  if (!BENCH) return;
  h.extraCleanup = [cleanBench];
  c = await h.company();
  await seed();
  const { app } = await import('../app.js');
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
}, 30 * 60_000);

afterAll(async () => {
  if (!BENCH) return;
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await h.stop();
}, 10 * 60_000);

describe.skipIf(!BENCH)('scale benchmark', () => {
  it('times the main read paths on a large company', async () => {
    const paths: Array<[string, string]> = [
      ['Balance Sheet (as of last day)', `/api/v1/reports/balance-sheet?as_of_date=${LAST}`],
      ['Trial Balance (last year)', `/api/v1/reports/trial-balance?start_date=2025-01-01&end_date=${LAST}`],
      ['Profit & Loss (last year)', `/api/v1/reports/profit-loss?start_date=2025-01-01&end_date=${LAST}`],
      ['General Ledger (one month)', `/api/v1/reports/general-ledger?start_date=2025-12-01&end_date=${LAST}`],
      ['Bank register, last quarter, page 1', `/api/v1/accounts/${bank}/register?start_date=2025-10-01&end_date=${LAST}&per_page=50`],
      ['Bank register, all history, page 1', `/api/v1/accounts/${bank}/register?start_date=2021-01-01&end_date=${LAST}&per_page=50`],
      ['Expense register, last quarter, page 1', `/api/v1/accounts/${expense}/register?start_date=2025-10-01&end_date=${LAST}&per_page=50`],
      ['Transaction list, first page', '/api/v1/transactions?limit=50&offset=0'],
      ['Transaction list, page 100', '/api/v1/transactions?limit=50&offset=5000'],
      ['Ledger version stamp', '/api/v1/ledger-version'],
    ];
    const rows: string[] = [];
    for (const [label, path] of paths) {
      const warm = await get(path);
      expect(warm.status, `${label}: ${path}`).toBe(200);
      const times: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const r = await get(path);
        expect(r.status, label).toBe(200);
        times.push(r.ms);
      }
      times.sort((a, b) => a - b);
      const median = times[Math.floor(times.length / 2)]!;
      rows.push(`| ${label} | ${median.toFixed(0)} | ${times[times.length - 1]!.toFixed(0)} | ${(warm.bytes / 1024).toFixed(0)} |`);
    }
    process.stderr.write(['', `[scale-bench] ${TXNS * 2} journal lines, ${RUNS} runs after one warm-up`,
      '| Path | Median ms | Slowest ms | Response KB |', '| --- | --- | --- | --- |', ...rows].join('\n') + '\n');
  }, 60 * 60_000);
});
