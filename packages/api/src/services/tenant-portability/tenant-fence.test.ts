// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The tenant fence of the safe delete (U-05 E5b, MT29): requests on a fenced
// company are refused, the fence waits for requests in flight, sign-in routes
// pass, a deleted company stays refused, and background jobs skip it.

import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _inFlightFor, _resetTenantFenceForTests, _simulateRestartForTests, assertTenantNotFenced, isDeletedTenant, isTenantFenced,
  jobsInFlightFor, liftFence, markTenantDeleted, pruneDeletedTenants, raiseFence, releaseLiveStream, runTenantJob, tenantFenceGate, tenantFenceLimits,
} from './tenant-fence.js';

// The company here is made up; the database lock has its own test (client-purge.test.ts).
vi.mock('./tenant-work-lock.js', () => ({ withTenantWorkLock: (_ids: string[], fn: () => unknown) => fn() }));

const T = '11111111-2222-4333-8444-555555555555';

function fakeReq(url: string, tenantId = T): Request {
  return { tenantId, originalUrl: url, url } as unknown as Request;
}
function fakeRes(): Response & EventEmitter {
  return new EventEmitter() as Response & EventEmitter;
}
function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
}

afterEach(() => _resetTenantFenceForTests());

describe('tenant fence (tenant-delete-v1)', () => {
  it('counts requests in flight and waits for them before fencing', async () => {
    const res = fakeRes();
    tenantFenceGate(fakeReq('/api/v1/accounts'), res);
    expect(_inFlightFor(T)).toBe(1);
    const raised = raiseFence(T);
    // While it waits, new requests are refused already.
    expect(codeOf(() => tenantFenceGate(fakeReq('/api/v1/accounts'), fakeRes()))).toBe('TENANT_BUSY');
    setTimeout(() => res.emit('finish'), 50);
    await raised;
    expect(_inFlightFor(T)).toBe(0);
    expect(isTenantFenced(T)).toBe(true);
    expect(codeOf(() => assertTenantNotFenced(T))).toBe('TENANT_BUSY');
    // A second delete of the same company is refused.
    await expect(raiseFence(T)).rejects.toMatchObject({ code: 'TENANT_BUSY' });
    liftFence(T);
    expect(isTenantFenced(T)).toBe(false);
  });

  it('gives up (and lifts the fence) when requests do not finish in time', async () => {
    tenantFenceLimits.drainMs = 60;
    const res = fakeRes();
    tenantFenceGate(fakeReq('/api/v1/accounts'), res);
    await expect(raiseFence(T)).rejects.toMatchObject({ code: 'TENANT_BUSY' });
    expect(isTenantFenced(T)).toBe(false);
    res.emit('close');
    res.emit('finish'); // counted once
    expect(_inFlightFor(T)).toBe(0);
  });

  it('does not wait for a live event stream', async () => {
    tenantFenceLimits.drainMs = 60;
    const res = fakeRes();
    tenantFenceGate(fakeReq('/api/v1/tb/stream'), res);
    expect(_inFlightFor(T)).toBe(1);
    releaseLiveStream(res);
    await raiseFence(T);
    expect(isTenantFenced(T)).toBe(true);
    res.emit('close'); // not counted down twice
    expect(_inFlightFor(T)).toBe(0);
  });

  it('lets sign-in routes through and refuses a deleted company for good', async () => {
    await raiseFence(T);
    expect(() => tenantFenceGate(fakeReq('/api/v1/auth/switch-tenant'), fakeRes())).not.toThrow();
    markTenantDeleted(T);
    expect(isDeletedTenant(T)).toBe(true);
    expect(codeOf(() => tenantFenceGate(fakeReq('/api/v1/accounts?x=1'), fakeRes()))).toBe('TENANT_DELETED');
    expect(codeOf(() => assertTenantNotFenced(T.toUpperCase()))).toBe('TENANT_DELETED');
    expect(() => tenantFenceGate(fakeReq('/api/v1/auth/logout'), fakeRes())).not.toThrow();
    await expect(raiseFence(T)).rejects.toMatchObject({ code: 'TENANT_DELETED' });
    // Other companies are untouched.
    expect(() => tenantFenceGate(fakeReq('/api/v1/accounts', '99999999-2222-4333-8444-555555555555'), fakeRes())).not.toThrow();
  });

  it('background jobs of a fenced company retry and of a deleted company do nothing', async () => {
    const { JOB_HANDLERS } = await import('../../queue/handlers.js');
    await raiseFence(T);
    await expect(JOB_HANDLERS['bill-capture']({ tenantId: T, captureId: T } as never, {} as never)).rejects.toMatchObject({ code: 'TENANT_BUSY' });
    markTenantDeleted(T);
    await expect(JOB_HANDLERS['bill-capture']({ tenantId: T, captureId: T } as never, {} as never)).resolves.toBeUndefined();
  });

  it('M2: a running background job is counted, drained by the fence, and blocks when it does not finish', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const job = runTenantJob(T, () => gate.then(() => 'done'));
    expect(jobsInFlightFor(T)).toBe(1);
    const raised = raiseFence(T);
    // While the fence waits, a new job of the company is refused (the backend retries it).
    await expect(runTenantJob(T, async () => 'x')).rejects.toMatchObject({ code: 'TENANT_BUSY' });
    setTimeout(release, 50);
    await raised;
    await expect(job).resolves.toBe('done');
    expect(jobsInFlightFor(T)).toBe(0);
    liftFence(T);

    // A job that outlasts the drain window: TENANT_BUSY {reason: 'jobs-running'}, fence lifted.
    tenantFenceLimits.drainMs = 60;
    let release2!: () => void;
    const stuck = runTenantJob(T, () => new Promise<void>((r) => { release2 = r; }));
    await expect(raiseFence(T)).rejects.toMatchObject({ code: 'TENANT_BUSY', details: { reason: 'jobs-running' } });
    expect(isTenantFenced(T)).toBe(false);
    release2();
    await stuck;
    // A deleted company's job does nothing.
    markTenantDeleted(T);
    let ran = false;
    await expect(runTenantJob(T, async () => { ran = true; })).resolves.toBeUndefined();
    expect(ran).toBe(false);
  });

  it('M2: report-pack runs through the fence (tenant looked up from the run)', async () => {
    const { JOB_HANDLERS } = await import('../../queue/handlers.js');
    // No such run: nothing to look up, and the service skips it.
    await expect(JOB_HANDLERS['report-pack']({ runId: T } as never, {} as never)).resolves.toBeUndefined();
  });

  it('L5: the deleted set survives a restart and is pruned when the company is back', async () => {
    markTenantDeleted(T);
    _simulateRestartForTests();
    expect(isDeletedTenant(T)).toBe(true);
    expect(codeOf(() => tenantFenceGate(fakeReq('/api/v1/accounts'), fakeRes()))).toBe('TENANT_DELETED');
    expect(await pruneDeletedTenants(async () => false)).toBe(0);
    expect(isDeletedTenant(T)).toBe(true);
    // A whole-database restore brought the row back: the id is dropped, on disk too.
    expect(await pruneDeletedTenants(async (id) => id === T)).toBe(1);
    _simulateRestartForTests();
    expect(isDeletedTenant(T)).toBe(false);
  });
});