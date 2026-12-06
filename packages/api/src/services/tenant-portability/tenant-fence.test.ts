// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The tenant fence of the safe delete (U-05 E5b, MT29): requests on a fenced
// company are refused, the fence waits for requests in flight, sign-in routes
// pass, a deleted company stays refused, and background jobs skip it.

import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  _inFlightFor, _resetTenantFenceForTests, assertTenantNotFenced, isDeletedTenant, isTenantFenced, liftFence,
  markTenantDeleted, raiseFence, tenantFenceGate, tenantFenceLimits,
} from './tenant-fence.js';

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
});
