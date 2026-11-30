// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A11 security review 2 (M7): a job queued inside an agent request runs as
// that agent (audit origin, agent checks); a person's job data is unchanged.
// Guard: every producer gets its queue from getJobQueue() (the one place the
// principal wrapper is applied), so a new enqueue path cannot skip it.

import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JobHandler, JobQueue, JobData, WorkerHandle } from './job-queue.js';
import { _setJobQueueForTests, getJobQueue } from './index.js';
import { PRINCIPAL_KEY } from './principal.js';
import { auditPrincipalColumns, currentPrincipal, isAgentPrincipal, runWithPrincipal } from '../services/principal-context.js';
import { queueBackend } from '../desktop/profile.js';

/** An in-memory queue: work() registers, a later run() hands each stored job to its handler. */
class MemoryQueue implements JobQueue {
  readonly backend = queueBackend();
  jobs: Array<{ name: string; data: unknown }> = [];
  handlers = new Map<string, JobHandler<unknown>>();
  async enqueue<N extends keyof JobData & string>(name: N, data: JobData[N]): Promise<void> {
    // As a real backend: the data crosses a process boundary as JSON.
    this.jobs.push({ name, data: JSON.parse(JSON.stringify(data)) });
  }
  async work<N extends keyof JobData & string>(name: N, handler: JobHandler<JobData[N]>): Promise<WorkerHandle> {
    this.handlers.set(name, handler as JobHandler<unknown>);
    return { close: async () => undefined };
  }
  async run(): Promise<void> {
    // Outside any request context, like a worker.
    for (const j of this.jobs.splice(0)) await this.handlers.get(j.name)!(j.data, { jobId: 'j', attempt: 1, isFinalAttempt: true });
  }
  async health() { return { ok: true, consumers: 1, latencyMs: 0 }; }
  async close() { /* nothing */ }
}

afterEach(() => _setJobQueueForTests(null, queueBackend()));

describe('the principal travels with a queued job (M7)', () => {
  it('a job queued in an agent request runs as that agent; a person\'s job carries nothing', async () => {
    const mem = new MemoryQueue();
    _setJobQueueForTests(mem, mem.backend);
    const q = await getJobQueue();
    const seen: Array<{ agent: boolean; userId: string | null; audit: { origin: string | null; actionId: string | null } }> = [];
    await q.work('report-pack', async () => {
      seen.push({ agent: isAgentPrincipal(), userId: currentPrincipal()?.userId ?? null, audit: auditPrincipalColumns() });
    });
    const agentId = '11111111-1111-4111-8111-111111111111';
    const actionId = '22222222-2222-4222-8222-222222222222';
    await runWithPrincipal({ kind: 'agent', userId: agentId, origin: `mcp:${agentId}`, actionId, step: null }, async () => {
      await (await getJobQueue()).enqueue('report-pack', { runId: 'r1', tenantId: 't1' }, { jobId: 'report-pack-r1' });
    });
    await q.enqueue('report-pack', { runId: 'r2', tenantId: 't1' }, { jobId: 'report-pack-r2' });
    expect(mem.jobs[0]!.data).toMatchObject({ runId: 'r1', [PRINCIPAL_KEY]: { kind: 'agent', userId: agentId, origin: `mcp:${agentId}`, actionId } });
    // The request's step bookkeeping never goes into the job.
    expect(Object.keys((mem.jobs[0]!.data as Record<string, Record<string, unknown>>)[PRINCIPAL_KEY]!).sort()).toEqual(['actionId', 'kind', 'origin', 'userId']);
    expect(mem.jobs[1]!.data).toEqual({ runId: 'r2', tenantId: 't1' });
    await mem.run();
    expect(seen).toEqual([
      { agent: true, userId: agentId, audit: { origin: `mcp:${agentId}`, actionId } },
      { agent: false, userId: null, audit: { origin: null, actionId: null } },
    ]);
  });

  it('guard: no producer builds a queue backend itself (getJobQueue applies the wrapper)', () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = path.join(dir, f);
        if (statSync(p).isDirectory()) { walk(p); continue; }
        if (!p.endsWith('.ts') || p.endsWith('.test.ts') || p.endsWith('test-support.ts')) continue;
        const rel = path.relative(src, p).replace(/\\/g, '/');
        if (rel === 'queue/index.ts') continue;
        if (/new (BullMqQueue|PgBossQueue|NoneQueue)\b|from 'bullmq'|from 'pg-boss'/.test(readFileSync(p, 'utf8')) && !rel.startsWith('queue/')) offenders.push(rel);
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});
