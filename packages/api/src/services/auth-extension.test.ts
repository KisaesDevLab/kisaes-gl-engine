// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A host product's sign-in extension (auth-extension.ts):
//   - authenticate() refuses a session token the extension says was signed
//     out, accepts it when the check throws (the other sign-in methods must
//     keep working), and is unchanged when nothing is registered;
//   - app.ts mounts the extension's routes in server mode only, behind the
//     staff IP allowlist except on the paths it names.

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import 'express-async-errors';
import express, { type Express } from 'express';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, sessions, companies, accounts } from '../db/schema/index.js';
import { authenticate } from '../middleware/auth.js';
import * as authService from './auth.service.js';
import { clearAuthExtension, registerAuthExtension, type AuthExtension } from './auth-extension.js';

const EMAIL = 'auth-extension-owner@example.com';

async function cleanDb() {
  const owned = await db.select({ id: users.tenantId }).from(users).where(inArray(users.email, [EMAIL]));
  const tenantIds = [...new Set(owned.map((r) => r.id))];
  if (tenantIds.length === 0) return;
  await db.delete(accounts).where(inArray(accounts.tenantId, tenantIds));
  await db.delete(companies).where(inArray(companies.tenantId, tenantIds));
  await db.delete(sessions).where(
    inArray(sessions.userId, db.select({ id: users.id }).from(users).where(inArray(users.tenantId, tenantIds))),
  );
  await db.delete(users).where(inArray(users.tenantId, tenantIds));
  await db.delete(tenants).where(inArray(tenants.id, tenantIds));
}

async function withServer<T>(app: Express, fn: (port: number) => Promise<T>): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function get(port: number, p: string, token?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: p, method: 'GET', headers: token ? { Authorization: `Bearer ${token}` } : {} },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => { body += c.toString(); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function probeApp(): Express {
  const app = express();
  app.get('/probe', authenticate, (req, res) => { res.json({ userId: req.userId }); });
  app.use((err: Error & { statusCode?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.statusCode ?? 500).json({ error: { message: err.message, code: err.code } });
  });
  return app;
}

function testSsoHandler(_req: express.Request, res: express.Response): void {
  res.json({ ok: 'extension' });
}

function extension(overrides: Partial<AuthExtension> = {}): AuthExtension {
  return { name: 'test-sso', mountPath: '/auth', handler: testSsoHandler, ...overrides };
}

describe('authenticate() with a sign-in extension', () => {
  beforeEach(cleanDb);
  afterEach(async () => {
    clearAuthExtension();
    await cleanDb();
  });

  it('refuses a token the extension revoked, accepts it when the check fails, and is unchanged with none registered', async () => {
    const reg = await authService.register({
      email: EMAIL, password: 'password123', displayName: 'Ext Owner', companyName: 'Ext Co',
    });
    const token = reg.tokens.accessToken;
    const seen: Array<{ userId: string; sid?: string; issuedAtMs: number }> = [];

    await withServer(probeApp(), async (port) => {
      // Nothing registered: as before.
      expect((await get(port, '/probe', token)).status).toBe(200);

      registerAuthExtension(extension({
        isSessionRevoked: async (s, issuedAtMs) => { seen.push({ userId: s.userId, sid: s.sid, issuedAtMs }); return true; },
      }));
      const revoked = await get(port, '/probe', token);
      expect(revoked.status).toBe(401);
      expect(JSON.parse(revoked.body).error.code).toBe('SESSION_REVOKED');
      expect(seen[0]!.userId).toBe(reg.user.id);
      expect(typeof seen[0]!.sid).toBe('string');
      expect(seen[0]!.issuedAtMs % 1000).toBe(0);

      registerAuthExtension(extension({ isSessionRevoked: async () => false }));
      expect((await get(port, '/probe', token)).status).toBe(200);

      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      registerAuthExtension(extension({ isSessionRevoked: async () => { throw new Error('store down'); } }));
      expect((await get(port, '/probe', token)).status).toBe(200);
      expect(errors).toHaveBeenCalled();
      errors.mockRestore();
    });
  }, 120_000);

  it('refuses a mount path under /api/', () => {
    expect(() => registerAuthExtension(extension({ mountPath: '/api/v1/sso' }))).toThrow(/must not be under \/api\//);
    expect(() => registerAuthExtension(extension({ mountPath: 'auth' }))).toThrow(/must start with/);
  });
});

describe('app.ts mounts the extension', () => {
  async function loadApp(mode: 'desktop' | 'server', allowlistDeniesAll = false): Promise<Express> {
    vi.resetModules();
    vi.doUnmock('./staff-ip-allowlist.service.js');
    if (allowlistDeniesAll) {
      vi.doMock('./staff-ip-allowlist.service.js', async (orig) => ({
        ...(await orig<typeof import('./staff-ip-allowlist.service.js')>()),
        isIpAllowed: async () => false,
      }));
    }
    const profile = await import('../desktop/profile.js');
    if (mode === 'desktop') {
      profile.loadDesktopProfile({
        CL_MODE: 'desktop',
        CL_TOKEN: 'extgate_' + 'y'.repeat(40),
        CL_BIND: '127.0.0.1:0',
        CL_DATA_DIR: path.join(os.tmpdir(), 'cl-auth-ext-test'),
      });
    } else {
      profile.loadDesktopProfile({});
    }
    // The fresh module graph has its own registry: register in it.
    const ext = await import('./auth-extension.js');
    ext.registerAuthExtension(extension({ allowlistExemptPaths: ['/oidc/backchannel'] }));
    const { app } = await import('../app.js');
    return app;
  }

  let savedEnforced: string | undefined;
  beforeEach(() => { savedEnforced = process.env['STAFF_IP_ALLOWLIST_ENFORCED']; });
  afterEach(async () => {
    if (savedEnforced === undefined) delete process.env['STAFF_IP_ALLOWLIST_ENFORCED'];
    else process.env['STAFF_IP_ALLOWLIST_ENFORCED'] = savedEnforced;
    vi.doUnmock('./staff-ip-allowlist.service.js');
    (await import('./auth-extension.js')).clearAuthExtension();
    (await import('../desktop/profile.js'))._resetDesktopProfileForTests();
  });

  it('server mode: the routes answer; the allowlist covers them except the exempt path', async () => {
    const app = await loadApp('server');
    await withServer(app, async (port) => {
      const r = await get(port, '/auth/oidc/start');
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toEqual({ ok: 'extension' });
    });

    // With the allowlist enforced and no address allowed, the browser
    // routes are refused and the back-channel path still answers.
    process.env['STAFF_IP_ALLOWLIST_ENFORCED'] = '1';
    const gated = await loadApp('server', true);
    await withServer(gated, async (port) => {
      expect((await get(port, '/auth/oidc/start')).status).toBe(403);
      expect((await get(port, '/auth/oidc/backchannel')).status).toBe(200);
    });
  }, 120_000);

  it('desktop mode: nothing is mounted', async () => {
    const app = await loadApp('desktop');
    const stack = (app as unknown as { _router: { stack: Array<{ name: string }> } })._router.stack;
    expect(stack.some((l) => l.name === 'testSsoHandler')).toBe(false);
    // ...while server mode does mount it (the check above can fail).
    const server = (await loadApp('server') as unknown as { _router: { stack: Array<{ name: string }> } })._router.stack;
    expect(server.some((l) => l.name === 'testSsoHandler')).toBe(true);
  }, 120_000);
});
