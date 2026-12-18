// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'express-async-errors';
import express from 'express';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accountantCompanyExclusions, auditLog, companies, permissionTemplates, tenants, userPermissions, users } from '../db/schema/index.js';
import { authenticate } from '../middleware/auth.js';
import { companyContext } from '../middleware/company.js';
import { requireResource } from '../middleware/permission.js';
import { errorHandler } from '../middleware/error-handler.js';
import { cachedAccess, clearAccessCache } from './access-cache.js';
import * as permissionService from './permission.service.js';
import * as admin from './admin.service.js';

beforeEach(() => { process.env['ACCESS_CACHE_MS'] = '5000'; clearAccessCache(); });
afterEach(() => { vi.useRealTimers(); process.env['ACCESS_CACHE_MS'] = '0'; clearAccessCache(); });

describe('cachedAccess', () => {
  it('remembers a value for the time limit, then looks again', async () => {
    vi.useFakeTimers();
    let n = 0;
    const load = async () => ++n;
    expect(await cachedAccess('k', load)).toBe(1);
    vi.advanceTimersByTime(4_999);
    expect(await cachedAccess('k', load)).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await cachedAccess('k', load)).toBe(2);
  });

  it('shares one lookup between requests arriving together', async () => {
    let n = 0;
    const load = async () => { await new Promise((r) => setTimeout(r, 5)); return ++n; };
    expect(await Promise.all([cachedAccess('k', load), cachedAccess('k', load), cachedAccess('k', load)])).toEqual([1, 1, 1]);
  });

  it('never keeps an answer read before a change', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const old = cachedAccess('k', async () => { await gate; return 'old'; });
    clearAccessCache();
    expect(await cachedAccess('k', async () => 'new')).toBe('new');
    release();
    expect(await old).toBe('old');
    expect(await cachedAccess('k', async () => 'unused')).toBe('new');
  });

  it('does not remember errors, and 0 turns it off', async () => {
    await expect(cachedAccess('k', async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(await cachedAccess('k', async () => 1)).toBe(1);
    process.env['ACCESS_CACHE_MS'] = '0';
    expect(await cachedAccess('k', async () => 2)).toBe(2);
  });
});

describe('with the cache on, over HTTP', () => {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const companyId = crypto.randomUUID();
  let server: Server;
  let base = '';

  const get = async (path: string, headers: Record<string, string> = {}) => {
    const token = jwt.sign({ userId, tenantId, role: 'bookkeeper' }, process.env['JWT_SECRET']!, { expiresIn: '5m' });
    return (await fetch(base + path, { headers: { authorization: `Bearer ${token}`, ...headers } })).status;
  };

  beforeEach(async () => {
    await db.insert(tenants).values({ id: tenantId, name: 'Cache Co', slug: `cache-${tenantId.slice(0, 8)}` });
    await db.insert(users).values({ id: userId, tenantId, email: `cache-${userId}@example.com`, passwordHash: 'x', role: 'bookkeeper' });
    await db.insert(companies).values({ id: companyId, tenantId, businessName: 'Cache Co' });
    const app = express();
    app.get('/invoices', authenticate, requireResource('invoices'), (_req, res) => { res.json({}); });
    app.get('/company', authenticate, companyContext, (_req, res) => { res.json({}); });
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    await db.delete(accountantCompanyExclusions).where(eq(accountantCompanyExclusions.userId, userId));
    await db.delete(userPermissions).where(eq(userPermissions.tenantId, tenantId));
    await db.delete(permissionTemplates).where(eq(permissionTemplates.tenantId, tenantId));
    await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
    await db.delete(companies).where(eq(companies.tenantId, tenantId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it('a permission, template or exclusion changed in the app applies to the next request', async () => {
    expect(await get('/invoices')).toBe(200);
    const tpl = await permissionService.createTemplate(tenantId, { name: 'No invoices', permissions: { invoices: 'none' } });
    await permissionService.setUserPermissions(tenantId, userId, { templateId: tpl.id });
    expect(await get('/invoices')).toBe(403);
    await permissionService.updateTemplate(tenantId, tpl.id, { permissions: { invoices: 'view' } });
    expect(await get('/invoices')).toBe(200);

    expect(await get('/company', { 'x-company-id': companyId })).toBe(200);
    await admin.excludeCompanyFromAccountant(userId, companyId);
    expect(await get('/company', { 'x-company-id': companyId })).toBe(403);
    await admin.includeCompanyForAccountant(userId, companyId);
    expect(await get('/company', { 'x-company-id': companyId })).toBe(200);
  });

  it('a user turned off, even directly in the database, is refused on the next request', async () => {
    expect(await get('/invoices')).toBe(200);
    await db.update(users).set({ isActive: false }).where(eq(users.id, userId));
    expect(await get('/invoices')).toBe(401);
    await db.update(users).set({ isActive: true, passwordChangeRequired: true }).where(eq(users.id, userId));
    expect(await get('/invoices')).toBe(403);
  });

  it('never gives one user or company the answer of another', async () => {
    expect(await get('/company', { 'x-company-id': companyId })).toBe(200);
    expect(await get('/company', { 'x-company-id': crypto.randomUUID() })).toBe(403);
    expect(await get('/company')).toBe(200);
  });
});
