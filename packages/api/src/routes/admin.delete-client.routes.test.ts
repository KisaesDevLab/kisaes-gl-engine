// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Routes of "Delete client completely": GET /admin/tenants/:id/deletion-preview
// and DELETE /admin/tenants/:id. The delete itself is covered by
// services/tenant-portability/client-purge.test.ts.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, userTenantAccess, auditLog } from '../db/schema/index.js';
import { adminRouter } from './admin.routes.js';
import { errorHandler } from '../middleware/error-handler.js';

let server: Server | null = null;
let port = 0;
const sfx = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
let tenantId = '', doomedId = '', staffToken = '', saToken = '';
let uploadDir = '';
const oldUploadDir = process.env['UPLOAD_DIR'];

async function startApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin', adminRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); }); });
}
function request(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path, method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Length': String(data.length) } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8'); try { resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null }); } catch { resolve({ status: res.statusCode ?? 0, json: raw }); } });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
async function seedUser(role: string, isSuperAdmin: boolean) {
  const [u] = await db.insert(users).values({ tenantId, email: `dc-${sfx()}@example.com`, passwordHash: 'x'.repeat(60), role, displayName: role, isSuperAdmin }).returning();
  await db.insert(userTenantAccess).values({ userId: u!.id, tenantId, role });
  return jwt.sign({ userId: u!.id, tenantId, role, isSuperAdmin, auth_time: Math.floor(Date.now() / 1000) }, process.env['JWT_SECRET']!, { expiresIn: '5m' });
}

beforeEach(async () => {
  uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delete-client-'));
  process.env['UPLOAD_DIR'] = uploadDir;
  const [home] = await db.insert(tenants).values({ name: 'DC Home', slug: `dc-${sfx()}` }).returning();
  tenantId = home!.id;
  const [doomed] = await db.insert(tenants).values({ name: 'DC Doomed', slug: `dc-${sfx()}` }).returning();
  doomedId = doomed!.id;
  staffToken = await seedUser('accountant', false);
  saToken = await seedUser('owner', true);
  await startApp();
});
afterEach(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  for (const id of [doomedId, tenantId]) await db.delete(tenants).where(eq(tenants.id, id));
  if (oldUploadDir === undefined) delete process.env['UPLOAD_DIR']; else process.env['UPLOAD_DIR'] = oldUploadDir;
  fs.rmSync(uploadDir, { recursive: true, force: true });
});

const exists = async () => (await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, doomedId))).length === 1;

describe('delete client completely: routes', () => {
  it('is for super admins only', async () => {
    expect((await request('GET', `/api/v1/admin/tenants/${doomedId}/deletion-preview`, undefined, staffToken)).status).toBe(403);
    expect((await request('DELETE', `/api/v1/admin/tenants/${doomedId}`, { confirmName: 'DC Doomed' }, staffToken)).status).toBe(403);
    expect((await request('DELETE', `/api/v1/admin/tenants/${doomedId}`, { confirmName: 'DC Doomed' })).status).toBe(401);
    expect(await exists()).toBe(true);
  });

  it('needs the client name, previews without changing anything, then deletes', async () => {
    expect((await request('DELETE', `/api/v1/admin/tenants/${doomedId}`, undefined, saToken)).status).toBe(400);
    expect((await request('DELETE', `/api/v1/admin/tenants/${doomedId}`, { confirmName: ' ' }, saToken)).status).toBe(400);
    const wrong = await request('DELETE', `/api/v1/admin/tenants/${doomedId}`, { confirmName: 'DC Home' }, saToken);
    expect([wrong.status, wrong.json.error.code]).toEqual([422, 'CONFIRM_NAME_MISMATCH']);
    const preview = await request('GET', `/api/v1/admin/tenants/${doomedId}/deletion-preview`, undefined, saToken);
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ tenantName: 'DC Doomed', blockers: [], loginsDeleted: [], bankLoginsKept: [] });
    expect(await exists()).toBe(true);

    const done = await request('DELETE', `/api/v1/admin/tenants/${doomedId}`, { confirmName: 'DC Doomed' }, saToken);
    expect(done.status).toBe(200);
    expect(done.json).toMatchObject({ tenantId: doomedId, tenantName: 'DC Doomed', filesPending: 0 });
    expect(await exists()).toBe(false);
    expect((await request('GET', `/api/v1/admin/tenants/${doomedId}/deletion-preview`, undefined, saToken)).status).toBe(404);
  });

  it('refuses the client the caller has open', async () => {
    const own = await request('DELETE', `/api/v1/admin/tenants/${tenantId}`, { confirmName: 'DC Home' }, saToken);
    expect([own.status, own.json.error.code]).toEqual([409, 'SWITCH_TENANT_FIRST']);
  });
});
