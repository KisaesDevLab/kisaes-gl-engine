// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// PUT /api-keys/:id (rename, revoke) and DELETE /api-keys/:id (revoke):
//   - allowed for the client's owner, a super admin, or the key's creator
//   - any other staff session is refused -> 403 (it used to be allowed)
//   - a revoked key can never be switched back on -> 400
//   - the body is validated -> 400
// POST /api-keys (create): the client's owner or a super admin only -> 403
//   API_KEY_OWNER_ONLY for anyone else (it used to be any staff session)

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, sessions, companies, accounts, auditLog, apiKeys } from '../db/schema/index.js';
import { apiKeysRouter } from './api-keys.routes.js';
import * as authService from '../services/auth.service.js';

// Each test registers and signs in several people (bcrypt cost 12 each);
// on a busy machine that alone can pass the 30 s default.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let server: Server | null = null;
let port = 0;

const OWNER_EMAIL = 'api-keys-route-owner@example.com';

async function cleanDb() {
  const owned = await db.select({ id: users.tenantId }).from(users).where(inArray(users.email, [OWNER_EMAIL]));
  const tenantIds = [...new Set(owned.map((r) => r.id))];
  if (tenantIds.length === 0) return;
  await db.delete(auditLog).where(inArray(auditLog.tenantId, tenantIds));
  await db.delete(apiKeys).where(inArray(apiKeys.tenantId, tenantIds));
  await db.delete(accounts).where(inArray(accounts.tenantId, tenantIds));
  await db.delete(companies).where(inArray(companies.tenantId, tenantIds));
  await db.delete(sessions).where(
    inArray(sessions.userId, db.select({ id: users.id }).from(users).where(inArray(users.tenantId, tenantIds))),
  );
  await db.delete(users).where(inArray(users.tenantId, tenantIds));
  await db.delete(tenants).where(inArray(tenants.id, tenantIds));
}

async function startApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/api-keys', apiKeysRouter);
  app.use((err: Error & { statusCode?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    // Mirror the real error-handler's ZodError mapping so validate()
    // failures come back as 400s here too.
    const status = err.name === 'ZodError' ? 400 : (err.statusCode ?? 500);
    res.status(status).json({ error: { message: err.message, code: err.code } });
  });
  return new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server!.address() as AddressInfo).port;
      resolve();
    });
  });
}

function request(method: string, pathname: string, body?: unknown, token?: string): Promise<{ status: number; json: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1', port, path: pathname, method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(data ? { 'Content-Length': String(data.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : {} }); }
          catch { resolve({ status: res.statusCode ?? 0, json: { raw } }); }
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

beforeEach(async () => {
  await cleanDb();
  await startApp();
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  await cleanDb();
});

const ACCOUNTANT_EMAIL = 'api-keys-route-accountant@example.com';
const READONLY_EMAIL = 'api-keys-route-readonly@example.com';

async function setup() {
  const reg = await authService.register({
    email: OWNER_EMAIL, password: 'password123', displayName: 'Owner', companyName: 'API Keys Route Co',
  });
  const member = async (email: string, role: string) => {
    const invited = await authService.inviteUser(reg.user.tenantId, { email, displayName: role, role }, reg.user.id);
    const login = await authService.login({ email, password: invited.temporaryPassword! });
    return { id: invited.user.id, token: login.tokens.accessToken, password: invited.temporaryPassword! };
  };
  return {
    tenantId: reg.user.tenantId,
    owner: { id: reg.user.id, token: reg.tokens.accessToken },
    accountant: await member(ACCOUNTANT_EMAIL, 'accountant'),
    readonly: await member(READONLY_EMAIL, 'readonly'),
  };
}

async function createKey(token: string, name: string): Promise<string> {
  const res = await request('POST', '/api/api-keys', { name }, token);
  expect(res.status).toBe(201);
  return res.json['key'].id as string;
}

/**
 * A key that belongs to someone who is not the owner (made before creation
 * became owner-only, or by a person who was the owner then). Written to the
 * table directly: the route no longer lets them make one.
 */
async function seedKey(tenantId: string, userId: string, name: string, role = 'accountant'): Promise<string> {
  const raw = 'sk_live_' + crypto.randomBytes(32).toString('hex');
  const [row] = await db.insert(apiKeys).values({
    tenantId, userId, name, keyPrefix: raw.slice(0, 12),
    keyHash: crypto.createHash('sha256').update(raw).digest('hex'), role, scopes: 'read',
  }).returning();
  return row!.id;
}

const isActive = async (id: string) => (await db.query.apiKeys.findFirst({ where: eq(apiKeys.id, id) }))!.isActive;

describe('API key rename / revoke: owner, super admin or the creator only', () => {
  it('refuses another staff member (read-only and accountant) on PUT and DELETE', async () => {
    const { tenantId, owner, accountant, readonly } = await setup();
    const ownerKey = await createKey(owner.token, 'owner key');
    const accountantKey = await seedKey(tenantId, accountant.id, 'accountant key');

    for (const [token, keyId] of [[readonly.token, ownerKey], [readonly.token, accountantKey], [accountant.token, ownerKey]] as const) {
      const rename = await request('PUT', `/api/api-keys/${keyId}`, { name: 'hijacked' }, token);
      expect(rename.status).toBe(403);
      expect(rename.json['error']?.code).toBe('API_KEY_NOT_YOURS');
      const off = await request('PUT', `/api/api-keys/${keyId}`, { isActive: false }, token);
      expect(off.status).toBe(403);
      const del = await request('DELETE', `/api/api-keys/${keyId}`, undefined, token);
      expect(del.status).toBe(403);
    }
    expect(await isActive(ownerKey)).toBe(true);
    expect(await isActive(accountantKey)).toBe(true);
    expect((await db.query.apiKeys.findFirst({ where: eq(apiKeys.id, ownerKey) }))!.name).toBe('owner key');
  });

  it('lets the creator rename and revoke their own key', async () => {
    const { tenantId, accountant } = await setup();
    const keyId = await seedKey(tenantId, accountant.id, 'mine');
    const rename = await request('PUT', `/api/api-keys/${keyId}`, { name: 'mine, renamed' }, accountant.token);
    expect(rename.status).toBe(200);
    expect(rename.json['key']?.name).toBe('mine, renamed');
    const del = await request('DELETE', `/api/api-keys/${keyId}`, undefined, accountant.token);
    expect(del.status).toBe(200);
    expect(await isActive(keyId)).toBe(false);
  });

  it('lets the owner revoke a key someone else made, and writes the audit row', async () => {
    const { tenantId, owner, accountant } = await setup();
    const keyId = await seedKey(tenantId, accountant.id, 'accountant key');
    const del = await request('DELETE', `/api/api-keys/${keyId}`, undefined, owner.token);
    expect(del.status).toBe(200);
    expect(await isActive(keyId)).toBe(false);
    const rows = await db.select().from(auditLog).where(inArray(auditLog.tenantId, [tenantId]));
    expect(rows.some((r) => r.entityType === 'api_key' && r.entityId === keyId && r.action === 'update' && r.userId === owner.id)).toBe(true);
  });

  it('never switches a revoked key back on, not even for the owner', async () => {
    const { owner } = await setup();
    const keyId = await createKey(owner.token, 'to revoke');
    expect((await request('PUT', `/api/api-keys/${keyId}`, { isActive: false }, owner.token)).status).toBe(200);
    expect(await isActive(keyId)).toBe(false);

    const back = await request('PUT', `/api/api-keys/${keyId}`, { isActive: true }, owner.token);
    expect(back.status).toBe(400);
    expect(back.json['error']?.code).toBe('API_KEY_REVOKED');
    // A rename of a revoked key does not revive it either.
    expect((await request('PUT', `/api/api-keys/${keyId}`, { name: 'still off', isActive: true }, owner.token)).status).toBe(400);
    expect(await isActive(keyId)).toBe(false);
  });

  it('validates the body and answers 404 for an unknown key', async () => {
    const { owner } = await setup();
    const keyId = await createKey(owner.token, 'k');
    expect((await request('PUT', `/api/api-keys/${keyId}`, { name: '' }, owner.token)).status).toBe(400);
    expect((await request('PUT', `/api/api-keys/${keyId}`, { isActive: 'yes' }, owner.token)).status).toBe(400);
    expect((await request('PUT', '/api/api-keys/00000000-0000-4000-8000-000000000000', { name: 'x' }, owner.token)).status).toBe(404);
  });
});

describe('API key creation: owner or super admin only', () => {
  it('refuses an accountant and a read-only member, at any role, and stores nothing', async () => {
    const { tenantId, accountant, readonly } = await setup();
    for (const [token, body] of [
      [accountant.token, { name: 'mine' }],
      [accountant.token, { name: 'mine', role: 'accountant' }],
      [accountant.token, { name: 'mine', role: 'readonly' }],
      [readonly.token, { name: 'mine' }],
      [readonly.token, { name: 'mine', role: 'readonly', scopes: ['read'] }],
    ] as const) {
      const res = await request('POST', '/api/api-keys', body, token);
      expect(res.status).toBe(403);
      expect(res.json['error']?.code).toBe('API_KEY_OWNER_ONLY');
      expect(res.json['apiKey']).toBeUndefined();
    }
    expect(await db.select().from(apiKeys).where(eq(apiKeys.tenantId, tenantId))).toHaveLength(0);
  });

  it('lets the owner create a key, at their own or a lower role', async () => {
    const { tenantId, owner } = await setup();
    const full = await request('POST', '/api/api-keys', { name: 'owner key' }, owner.token);
    expect(full.status).toBe(201);
    expect(full.json['key']?.role).toBe('owner');
    expect(String(full.json['apiKey'])).toMatch(/^sk_live_/);
    const lower = await request('POST', '/api/api-keys', { name: 'read key', role: 'readonly' }, owner.token);
    expect(lower.status).toBe(201);
    expect(lower.json['key']?.role).toBe('readonly');
    expect(await db.select().from(apiKeys).where(eq(apiKeys.tenantId, tenantId))).toHaveLength(2);
  });

  it('gives Practice scopes to an accountant key, never to a read-only one', async () => {
    const { tenantId, owner } = await setup();
    const scopesOf = async (name: string) => (await db.select().from(apiKeys).where(eq(apiKeys.tenantId, tenantId))).find((k) => k.name === name)?.scopes;
    expect((await request('POST', '/api/api-keys', { name: 'a', role: 'accountant', scopes: 'practice_read,practice' }, owner.token)).status).toBe(201);
    expect(await scopesOf('a')).toBe('practice_read,practice');
    expect((await request('POST', '/api/api-keys', { name: 'r', role: 'readonly', scopes: 'read,practice_read,practice' }, owner.token)).status).toBe(201);
    expect(await scopesOf('r')).toBe('read');
    expect((await request('POST', '/api/api-keys', { name: 'o' }, owner.token)).status).toBe(201);
    expect(await scopesOf('o')).toBe('all');
  });

  it('lets the owner limit a key to narrower scopes; none named is still full access', async () => {
    const { tenantId, owner } = await setup();
    const stored = async (body: Record<string, unknown>) => {
      const res = await request('POST', '/api/api-keys', body, owner.token);
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      const [row] = await db.select().from(apiKeys).where(and(eq(apiKeys.tenantId, tenantId), eq(apiKeys.name, body['name'] as string)));
      return row!.scopes;
    };
    expect(await stored({ name: 'narrow', scopes: 'read,reports' })).toBe('read,reports');
    expect(await stored({ name: 'partly unknown', scopes: ['banking', 'nonsense'] })).toBe('banking');
    expect(await stored({ name: 'full' })).toBe('all');
    // A lower role still cannot be given more than its own set.
    expect(await stored({ name: 'reader', role: 'readonly', scopes: 'read,write,all' })).toBe('read');
    const none = await request('POST', '/api/api-keys', { name: 'none', scopes: 'nonsense' }, owner.token);
    expect(none.status).toBe(400);
    expect(await stored({ name: 'practice', scopes: 'practice_read' })).toBe('practice_read');
  });

  it('lets a super admin create a key in a client where they are not the owner', async () => {
    const { tenantId, accountant } = await setup();
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, accountant.id));
    // The flag travels in the access token: sign in again to carry it.
    const login = await authService.login({ email: ACCOUNTANT_EMAIL, password: accountant.password });
    const res = await request('POST', '/api/api-keys', { name: 'admin key' }, login.tokens.accessToken);
    expect(res.status).toBe(201);
    expect(await db.select().from(apiKeys).where(eq(apiKeys.tenantId, tenantId))).toHaveLength(1);
  });
});
