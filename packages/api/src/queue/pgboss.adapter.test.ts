// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// pg-boss adapter specifics: the job-id mapping, the spec → pg-boss option
// mapping, and (against the test database, own schema) that a duplicate
// producer id is a no-op in the pinned pg-boss version. The cross-backend
// behavior is pinned by adapter-parity.test.ts.

import { describe, it, expect, afterAll } from 'vitest';
import pg from 'pg';
import { PgBossQueue, pgBossJobId, pgBossSendOptions, uuidV5 } from './pgboss.adapter.js';
import { JOB_SPECS, PGBOSS_KEEP_SECONDS } from './specs.js';
import type { JobSpecTable } from './job-queue.js';

const SCHEMA = 'pgboss_adapter_test';
const url = process.env['DATABASE_URL']!;

async function sql<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query<T>(text, params)).rows;
  } finally {
    await c.end();
  }
}

afterAll(async () => {
  await sql(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
});

describe('job id mapping', () => {
  it('uuidV5 matches the RFC 4122 reference vector', () => {
    // python: uuid.uuid5(uuid.NAMESPACE_DNS, 'www.example.com')
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
  });

  it('is deterministic, per queue, and a valid v5 UUID', () => {
    const a = pgBossJobId('statement-parse', 'stmt-1');
    expect(a).toBe(pgBossJobId('statement-parse', 'stmt-1'));
    expect(a).not.toBe(pgBossJobId('report-pack', 'stmt-1'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('spec → pg-boss options', () => {
  it('retrying jobs: attempts 3 → retryLimit 2, exponential 5 s', () => {
    expect(pgBossSendOptions(JOB_SPECS['doc-extract'])).toEqual({
      retryLimit: 2,
      retryDelay: 5,
      retryBackoff: true,
      expireInSeconds: JOB_SPECS['doc-extract'].activeTimeoutSeconds,
      deleteAfterSeconds: PGBOSS_KEEP_SECONDS,
    });
  });

  it('single-shot jobs never retry', () => {
    for (const name of ['statement-parse', 'bill-capture', 'report-pack', 'tax-param-ai-check'] as const) {
      expect(pgBossSendOptions(JOB_SPECS[name])).toMatchObject({ retryLimit: 0, retryDelay: 0, retryBackoff: false });
    }
  });
});

describe('PgBossQueue against Postgres', () => {
  const specs: JobSpecTable<{ dup: { v: number } }> = {
    dup: { attempts: 1, keepCompleted: 1, keepFailed: 1, activeTimeoutSeconds: 60, concurrency: () => 1, bullmqJobName: 'dup', logLabel: 'dup', logCompleted: false },
  };

  it('creates its schema and treats a duplicate producer id as a no-op', async () => {
    const q = new PgBossQueue(specs, { connectionString: url, schema: SCHEMA });
    try {
      await q.enqueue('dup', { v: 1 }, { jobId: 'dup-1' });
      await q.enqueue('dup', { v: 2 }, { jobId: 'dup-1' });
      const rows = await sql<{ id: string; data: { v: number } }>(`SELECT id, data FROM ${SCHEMA}.job WHERE name = 'dup'`);
      expect(rows).toEqual([{ id: pgBossJobId('dup', 'dup-1'), data: { v: 1 } }]);
      const h = await q.health({ name: 'dup' });
      expect(h).toMatchObject({ ok: true, consumers: 0 });
    } finally {
      await q.close();
    }
  });

  it('U-343: a job enqueued in this process starts at once even with a 15 s poll', async () => {
    const wakeSpecs: JobSpecTable<{ wake: { v: number } }> = {
      wake: { attempts: 1, keepCompleted: 1, keepFailed: 1, activeTimeoutSeconds: 60, concurrency: () => 2, bullmqJobName: 'wake', logLabel: 'wake', logCompleted: false },
    };
    const q = new PgBossQueue(wakeSpecs, { connectionString: url, schema: SCHEMA, pollingIntervalSeconds: 15 });
    try {
      const seen: Array<{ v: number; at: number }> = [];
      const h = await q.work('wake', async (data) => {
        seen.push({ v: data.v, at: Date.now() });
      });
      // Let the consumers make their first (empty) fetch and start the 15 s wait.
      await new Promise((r) => setTimeout(r, 1500));
      for (const v of [1, 2]) {
        const t0 = Date.now();
        await q.enqueue('wake', { v }, { jobId: `wake-${v}` });
        while (!seen.some((s) => s.v === v) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 25));
        const got = seen.find((s) => s.v === v);
        expect(got, `job ${v} ran`).toBeDefined();
        expect(got!.at - t0).toBeLessThan(1000);
      }
      // A busy consumer does not hold the next job back: with one consumer
      // stuck in a long job, a new job starts on the other one at once.
      let release!: () => void;
      const blocked = new Promise<void>((r) => { release = r; });
      const h2 = await q.work('wake', async (data) => {
        if (data.v === 3) await blocked;
        seen.push({ v: data.v, at: Date.now() });
      });
      await h.close();
      await new Promise((r) => setTimeout(r, 1500));
      await q.enqueue('wake', { v: 3 }, { jobId: 'wake-3' });
      await new Promise((r) => setTimeout(r, 300));
      const t4 = Date.now();
      await q.enqueue('wake', { v: 4 }, { jobId: 'wake-4' });
      while (!seen.some((s) => s.v === 4) && Date.now() - t4 < 5000) await new Promise((r) => setTimeout(r, 25));
      const got4 = seen.find((s) => s.v === 4);
      expect(got4, 'job 4 ran while job 3 was busy').toBeDefined();
      expect(got4!.at - t4).toBeLessThan(1000);
      release();
      await h2.close();
    } finally {
      await q.close();
    }
  }, 30_000);

  it('refuses to work after close()', async () => {
    const q = new PgBossQueue(specs, { connectionString: url, schema: SCHEMA });
    await q.close();
    await expect(q.enqueue('dup', { v: 3 }, { jobId: 'dup-2' })).rejects.toMatchObject({ code: 'QUEUE_UNAVAILABLE' });
  });
});
