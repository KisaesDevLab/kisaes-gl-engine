// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// portal-reset-v1 in the engine as shipped: no trusted key yet, so the
// feature is off everywhere, and a workstation never gets even that far. In
// server mode the routes do not exist. (With a key: desktop.portal-reset.routes.test.ts.)
// When the first production key is added, the "no trusted key" cases move behind a mock of an empty list.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { startLanEngine, DEVICE_A, type LanEngine } from '../desktop/lan.test-support.js';
import { lanClassOf } from '../desktop/route-classes.js';

const LINK = { firmId: 'firm_01JABCDEFGHJKMNPQRSTVWXYZ0', firmName: 'Example CPA', password: 'x' };
const ROUTES: Array<[string, string, unknown]> = [
  ['GET', '/api/v1/auth/portal-reset', undefined],
  ['PUT', '/api/v1/auth/portal-reset', LINK],
  ['DELETE', '/api/v1/auth/portal-reset', undefined],
  ['POST', '/api/v1/desktop/portal-reset/request', {}],
  ['POST', '/api/v1/desktop/portal-reset/complete', { resetCode: 'VMFC1.k.x', newPassword: 'a-brand-new-password-1' }],
];

let e: LanEngine;
beforeAll(async () => { e = await startLanEngine(); }, 300_000);
afterAll(async () => { await e?.close(); });

describe('portal reset with no trusted key', () => {
  it('is not advertised, and every route is 409 PORTAL_RESET_UNAVAILABLE', async () => {
    const { PORTAL_RESET_KEYS } = await import('../desktop/portal-reset-keys.js');
    expect(PORTAL_RESET_KEYS).toEqual([]);
    const info = await e.call('host', '/api/v1/desktop/info');
    expect(info.json.capabilities).toEqual(expect.arrayContaining(['recovery-key-v1', 'recovery-key-password-v1']));
    expect(info.json.capabilities).not.toContain('portal-reset-v1');
    const jwt = (await e.login('host')).accessToken;
    for (const [method, path, body] of ROUTES) {
      const r = await e.call('host', path, { method, body, jwt });
      expect([r.status, r.json.error?.code], `${method} ${path}`).toEqual([409, 'PORTAL_RESET_UNAVAILABLE']);
    }
  });

  it('a workstation is refused on every route (HOST_ONLY), signed in or not', async () => {
    const ws = { device: DEVICE_A };
    const jwt = (await e.login(ws)).accessToken;
    for (const [method, path, body] of ROUTES) {
      expect(lanClassOf(method, path), `${method} ${path}`).toBe('host');
      for (const init of [{ method, body }, { method, body, jwt }]) {
        const r = await e.call(ws, path, init);
        expect([r.status, r.json.error?.code], `${method} ${path}`).toEqual([403, 'HOST_ONLY']);
      }
    }
  });

  it('the server has none of the routes', async () => {
    vi.resetModules();
    const profile = await import('../desktop/profile.js');
    profile.loadDesktopProfile({});
    const { app } = await import('../app.js');
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const [method, path, body] of ROUTES) {
        const r = await fetch(base + path, {
          method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect(r.status, `${method} ${path}`).toBe(404);
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      const { pool, healthPool } = await import('../db/index.js');
      await pool.end();
      await healthPool.end();
    }
  });
});
