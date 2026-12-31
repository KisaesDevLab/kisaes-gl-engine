// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// GET /api/v1/coa-templates/:slug (coa-template-read-v1): any signed-in user
// reads a visible template's accounts; unknown and hidden slugs are 404; no
// token is 401; the public /coa-templates/options stays public.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'express-async-errors';
import express from 'express';
import type { Express } from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import bcrypt from 'bcrypt';
import { desktopToken, endTestSessions } from '../desktop/session.test-support.js';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, companies, coaTemplatesTable } from '../db/schema/index.js';
import { coaTemplatesRouter } from './coa-templates.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { BUSINESS_TEMPLATES } from '@kis-books/shared';

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const VISIBLE = `cl_read_visible_${suffix}`;
const HIDDEN = `cl_read_hidden_${suffix}`;

const ACCOUNTS = [
  { accountNumber: '10100', name: 'Cash', accountType: 'asset', detailType: 'bank', isSystem: true, systemTag: 'cash' },
  { accountNumber: '61000', name: 'Feed', accountType: 'expense', detailType: 'supplies', isSystem: false, systemTag: null },
] as const;

let tenantId = '';
let token = '';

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

function routerApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/coa-templates', coaTemplatesRouter);
  app.use(errorHandler);
  return app;
}

beforeEach(async () => {
  const [t] = await db.insert(tenants).values({ name: 'CoA Read', slug: 'coa-read-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) }).returning();
  tenantId = t!.id;
  const [u] = await db.insert(users).values({
    tenantId,
    email: `coa-read-${Date.now()}-${Math.random()}@example.com`,
    passwordHash: await bcrypt.hash('secret-123-456', 4),
    role: 'readonly',
    displayName: 'Viewer',
  }).returning();
  token = await desktopToken({ userId: u!.id, tenantId, role: 'readonly', isSuperAdmin: false });
  await db.insert(coaTemplatesTable).values([
    { slug: VISIBLE, label: 'CL Read Visible', accounts: ACCOUNTS as unknown as never, isBuiltin: false, isHidden: false },
    { slug: HIDDEN, label: 'CL Read Hidden', accounts: ACCOUNTS as unknown as never, isBuiltin: false, isHidden: true },
  ]);
});

afterEach(async () => {
  await db.delete(coaTemplatesTable).where(inArray(coaTemplatesTable.slug, [VISIBLE, HIDDEN]));
  await endTestSessions([tenantId]);
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

describe('GET /api/v1/coa-templates/:slug', () => {
  it('returns slug, label and the six account fields for any signed-in user', async () => {
    await withServer(routerApp(), async (port) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/v1/coa-templates/${VISIBLE}`, { headers: { Authorization: `Bearer ${token}` } });
      expect(r.status).toBe(200);
      const body = (await r.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['accounts', 'label', 'slug']);
      expect(body).toEqual({ slug: VISIBLE, label: 'CL Read Visible', accounts: ACCOUNTS });
      const first = (body['accounts'] as Array<Record<string, unknown>>)[0]!;
      expect(Object.keys(first).sort()).toEqual(['accountNumber', 'accountType', 'detailType', 'isSystem', 'name', 'systemTag']);
    });
  });

  it('works for a signed-in user whose tenant has no company yet (New Company interview)', async () => {
    const owned = await db.select({ id: companies.id }).from(companies).where(eq(companies.tenantId, tenantId));
    expect(owned).toEqual([]);
    await withServer(routerApp(), async (port) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/v1/coa-templates/${VISIBLE}`, { headers: { Authorization: `Bearer ${token}` } });
      expect(r.status).toBe(200);
      expect(((await r.json()) as { accounts: unknown[] }).accounts).toHaveLength(ACCOUNTS.length);
    });
  });

  it('is 404 for an unknown slug and for a hidden template', async () => {
    await withServer(routerApp(), async (port) => {
      for (const slug of ['no_such_template_x', HIDDEN]) {
        const r = await fetch(`http://127.0.0.1:${port}/api/v1/coa-templates/${slug}`, { headers: { Authorization: `Bearer ${token}` } });
        expect(r.status, slug).toBe(404);
      }
    });
  });

  it('is 401 without a token', async () => {
    await withServer(routerApp(), async (port) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/v1/coa-templates/${VISIBLE}`);
      expect(r.status).toBe(401);
    });
  });

  it('serves the built-in templates', async () => {
    const { bootstrapBuiltins } = await import('../services/coa-templates.service.js');
    await bootstrapBuiltins();
    await withServer(routerApp(), async (port) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/v1/coa-templates/general_business`, { headers: { Authorization: `Bearer ${token}` } });
      expect(r.status).toBe(200);
      const body = (await r.json()) as { slug: string; accounts: Array<{ accountNumber: string; isSystem: boolean }> };
      expect(body.slug).toBe('general_business');
      expect(body.accounts.map((a) => a.accountNumber)).toEqual(BUSINESS_TEMPLATES['general_business']!.map((a) => a.accountNumber));
      expect(body.accounts.some((a) => a.isSystem)).toBe(true);
    });
  });

  it('advertises coa-template-read-v1', () => {
    expect(DESKTOP_CAPABILITIES).toContain('coa-template-read-v1');
  });
});

describe('app.ts mount order', () => {
  it('keeps /coa-templates/options public and puts /:slug behind sign-in', async () => {
    vi.resetModules();
    const profile = await import('../desktop/profile.js');
    profile.loadDesktopProfile({});
    try {
      const { app } = await import('../app.js');
      await withServer(app, async (port) => {
        const opts = await fetch(`http://127.0.0.1:${port}/api/v1/coa-templates/options`);
        expect(opts.status).toBe(200);
        const { options } = (await opts.json()) as { options: Array<{ value: string }> };
        const values = options.map((o) => o.value);
        expect(values).toContain(VISIBLE);
        expect(values).not.toContain(HIDDEN);
        const read = await fetch(`http://127.0.0.1:${port}/api/v1/coa-templates/${VISIBLE}`);
        expect(read.status).toBe(401);
      });
    } finally {
      profile._resetDesktopProfileForTests();
    }
  }, 120_000);
});
