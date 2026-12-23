// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// U-344 (simple-mode-policy-v1): every write in the spec goes through a
// Simple Mode door or a neutral prefix, every door and neutral entry is
// used, and every MCP company write tool is classified. Runs without a
// database (like openapi.test.ts).

import { describe, it, expect, beforeAll, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { MYBOOKS_SIMPLE_MODE_POLICY, SIMPLE_MODE_KINDS } from '@kis-books/shared';
import { loadEngineSpec } from '../../openapi/engine-spec.js';
import { isNeutralWrite, simpleModeDoorFor, simpleModeDoorsFor, SIMPLE_MODE_DOORS, SIMPLE_MODE_NEUTRAL } from './routes.js';
import { MCP_SIMPLE_MODE } from './mcp.js';
import { reportOfPath } from './guard.js';
import { listTools, type CompanyTool } from '../../mcp/registry.js';
import '../../mcp/tools.js';

const WRITES = new Set(['post', 'put', 'patch', 'delete']);
let writes: Array<{ method: string; path: string }> = [];

beforeAll(async () => {
  const spec = await loadEngineSpec();
  const paths = spec.doc['paths'] as Record<string, Record<string, unknown>>;
  writes = Object.entries(paths).flatMap(([p, byMethod]) =>
    Object.keys(byMethod).filter((m) => WRITES.has(m)).map((m) => ({ method: m.toUpperCase(), path: p })));
  // Desktop mode mounts more routes (the spec is built in server mode).
  const seen = new Set(writes.map((w) => `${w.method} ${w.path}`));
  for (const r of await desktopRoutes()) {
    const m = r.method.toUpperCase();
    if (!WRITES.has(m.toLowerCase()) || seen.has(`${m} ${r.path}`)) continue;
    seen.add(`${m} ${r.path}`);
    writes.push({ method: m, path: r.path });
  }
}, 240_000);

/** The routes app.ts mounts in desktop mode (as route-classes.test.ts records them). */
async function desktopRoutes(): Promise<Array<{ method: string; path: string }>> {
  vi.resetModules();
  const profile = await import('../../desktop/profile.js');
  profile.loadDesktopProfile({
    CL_MODE: 'desktop',
    CL_TOKEN: 'simplemode_' + 'x'.repeat(40),
    CL_BIND: '127.0.0.1:0',
    CL_DATA_DIR: path.join(os.tmpdir(), 'cl-simple-mode-test'),
  });
  const { installRecorder } = await import('../../openapi/recorder.js');
  const recorder = installRecorder();
  try {
    const { app } = await import('../../app.js');
    return recorder.collect(app).routes.map((r) => ({ method: r.method, path: r.path }));
  } finally {
    recorder.uninstall();
    profile._resetDesktopProfileForTests();
  }
}

describe('door table', () => {
  it('every write is a door or neutral (fail closed: a new route must be listed on purpose)', () => {
    expect(writes.length).toBeGreaterThan(900);
    const missing = writes.filter((w) => !simpleModeDoorFor(w.method, w.path) && !isNeutralWrite(w.path))
      .map((w) => `${w.method} ${w.path}`);
    expect(missing).toEqual([]);
  });

  it('every door and neutral entry matches a route of the spec', () => {
    const unusedDoors = SIMPLE_MODE_DOORS.filter((d) => !writes.some((w) => simpleModeDoorsFor(w.method, w.path).includes(d)))
      .map((d) => d[0]);
    expect(unusedDoors).toEqual([]);
    const unusedNeutral = SIMPLE_MODE_NEUTRAL.filter((n) => !writes.some((w) => isNeutralWrite(w.path) && isNeutralWriteOf(n, w.path)));
    expect(unusedNeutral).toEqual([]);
  });

  it('kinds are known; the most specific door wins', () => {
    for (const d of SIMPLE_MODE_DOORS) {
      if (!d[2].includes('-') && d[2] !== 'template') expect(SIMPLE_MODE_KINDS as readonly string[], d[0]).toContain(d[2]);
    }
    const id = '0b6c2a4e-6f6e-4c1d-8a37-6c1f4d8e9a01';
    expect(simpleModeDoorFor('POST', '/api/v1/transactions/bulk-update')![2]).toBe('txn-bulk');
    expect(simpleModeDoorFor('POST', `/api/v1/transactions/${id}/void`)![2]).toBe('txn-stored');
    expect(simpleModeDoorFor('POST', `/api/v1/invoices/${id}/payment`)![2]).toBe('customer_payment');
    expect(simpleModeDoorFor('POST', `/api/v1/document-drafts/${id}/convert`)![2]).toBe('draft-convert');
    expect(simpleModeDoorFor('POST', '/api/v1/document-drafts')![2]).toBe('bill_capture');
    expect(simpleModeDoorFor('POST', '/api/v1/invoices/preview')).toBeNull();
    expect(simpleModeDoorFor('POST', '/api/v1/transactions?x=1')![2]).toBe('txn-body');
    expect(simpleModeDoorFor('GET', '/api/v1/invoices')).toBeNull();
    expect(simpleModeDoorFor('POST', '/api/v1/expenses')).toBeNull();
  });

  it('MyBooks blocks every kind and keeps seven reports', () => {
    expect([...MYBOOKS_SIMPLE_MODE_POLICY.blocked].sort()).toEqual([...SIMPLE_MODE_KINDS].sort());
    expect(MYBOOKS_SIMPLE_MODE_POLICY.edits).toBe('block');
    expect(MYBOOKS_SIMPLE_MODE_POLICY.exempt).toEqual(['firm_staff', 'super_admin', 'api_key']);
  });
});

describe('reports', () => {
  it('reads the slug, the emailed report key, the builder and budgets vs. actual; packs are not limited', () => {
    expect(reportOfPath('GET', '/api/v1/reports/profit-loss?start=1')).toBe('profit-loss');
    expect(reportOfPath('GET', '/api/v2/reports/ar-aging-summary')).toBe('ar-aging-summary');
    expect(reportOfPath('POST', '/api/v1/reports/general-ledger')).toBe('general-ledger');
    expect(reportOfPath('POST', '/api/v1/reports/email', { reportKey: 'Balance-Sheet' })).toBe('balance-sheet');
    expect(reportOfPath('POST', '/api/v1/report-builder/run')).toBe('report-builder');
    expect(reportOfPath('GET', '/api/v1/budgets/0b6c2a4e-6f6e-4c1d-8a37-6c1f4d8e9a01/vs-actual')).toBe('budget-vs-actual');
    expect(reportOfPath('GET', '/api/v1/reports/packs')).toBeNull();
    expect(reportOfPath('GET', '/api/v1/transactions/report-plan')).toBeNull();
  });
});

describe('MCP tools', () => {
  it('every company write tool is classified, and only real tools are', () => {
    const companyTools = listTools().filter((t): t is CompanyTool => t.kind === 'company');
    const companyWrites = companyTools.filter((t) => t.access.action !== 'read').map((t) => t.name).sort();
    // In the table or on the tool itself, never both (a duplicate would fail here).
    const declared = companyTools.filter((t) => t.simpleMode !== undefined).map((t) => t.name);
    expect([...Object.keys(MCP_SIMPLE_MODE), ...declared].sort()).toEqual(companyWrites);
  });
});

function isNeutralWriteOf(entry: string, path: string): boolean {
  const a = entry.split('/').filter(Boolean);
  const b = path.split('/').filter(Boolean);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === '**') return b.length >= i;
    if (i >= b.length) return false;
    if (a[i] === '{*}') continue;
    if (a[i] !== b[i]!.toLowerCase()) return false;
  }
  return a.length === b.length;
}
