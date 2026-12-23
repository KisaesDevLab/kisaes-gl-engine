// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// practice-permission-matrix-v1: every Practice router follows the
// permission matrix. Before this, only /practice/uncategorized (banking)
// and /practice/reports (reports) did; the others let any staff role that
// was not read-only in, so a bookkeeper limited by a template to, say,
// Invoices could still open the Client Portal admin, the 1099 Center, the
// Receipts Inbox, Rules and Close Review.
//
// Each router is mounted alone under /solo/<name>, so the test proves the
// router's own guard (not a neighbour's). A path no route matches is enough:
// the guard is router-level, so a refused caller gets 403 PERMISSION_DENIED
// and an allowed one falls through to 404.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import 'express-async-errors';
import express, { type Router } from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import type { ResourceKey, PracticeFeatureFlagKey } from '@kis-books/shared';
import { db } from '../db/index.js';
import {
  tenants, users, permissionTemplates, userPermissions, tenantFeatureFlags,
  auditLog as auditLogTable,
} from '../db/schema/index.js';
import * as permissionService from '../services/permission.service.js';
import { errorHandler } from '../middleware/error-handler.js';
import { practiceClassificationRouter } from './practice-classification.routes.js';
import { matchActionsRouter } from './match-actions.routes.js';
import { practiceSettingsRouter } from './practice-settings.routes.js';
import { conditionalRulesRouter } from './conditional-rules.routes.js';
import { clientRulesOverviewRouter } from './client-rules-overview.routes.js';
import { reviewChecksRouter } from './review-checks.routes.js';
import { practiceAccrualsRouter } from './practice-accruals.routes.js';
import { portalContactsRouter } from './portal-contacts.routes.js';
import { portalQuestionsRouter } from './portal-questions.routes.js';
import { portalRemindersRouter } from './portal-reminders.routes.js';
import { portal1099Router } from './portal-1099.routes.js';
import { portalReceiptsRouter } from './portal-receipts.routes.js';
import { recurringDocRequestsRouter } from './recurring-doc-requests.routes.js';

const ROUTERS: ReadonlyArray<{ name: string; router: Router; resource: ResourceKey }> = [
  { name: 'classification', router: practiceClassificationRouter, resource: 'banking' },
  { name: 'match-actions', router: matchActionsRouter, resource: 'banking' },
  { name: 'settings', router: practiceSettingsRouter, resource: 'banking' },
  { name: 'conditional-rules', router: conditionalRulesRouter, resource: 'banking' },
  { name: 'client-rules-overview', router: clientRulesOverviewRouter, resource: 'banking' },
  { name: 'checks', router: reviewChecksRouter, resource: 'banking' },
  { name: 'accruals', router: practiceAccrualsRouter, resource: 'transactions' },
  { name: 'portal-contacts', router: portalContactsRouter, resource: 'contacts' },
  { name: 'portal-questions', router: portalQuestionsRouter, resource: 'contacts' },
  { name: 'portal-reminders', router: portalRemindersRouter, resource: 'contacts' },
  { name: '1099', router: portal1099Router, resource: 'contacts' },
  { name: 'receipts', router: portalReceiptsRouter, resource: 'attachments' },
  { name: 'doc-requests', router: recurringDocRequestsRouter, resource: 'contacts' },
];

const FLAGS: readonly PracticeFeatureFlagKey[] = [
  'AI_BUCKET_WORKFLOW_V1', 'CONDITIONAL_RULES_V1', 'CLOSE_REVIEW_V1', 'ACCRUALS_V1', 'RECURRING_DOC_REQUESTS_V1',
];

let server: Server | null = null;
let port = 0;
let tenantId = '';
const ids: Record<string, string> = {};

function tokenFor(key: string, role: string) {
  return jwt.sign({ userId: ids[key]!, tenantId, role, isSuperAdmin: false }, process.env['JWT_SECRET']!, { expiresIn: '5m' });
}

function request(method: string, pathname: string, token: string, body?: unknown): Promise<{ status: number; code: string | null }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1', port, path: pathname, method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let code: string | null = null;
          try {
            const parsed = JSON.parse(raw) as { error?: { code?: string }; code?: string };
            code = parsed.error?.code ?? parsed.code ?? null;
          } catch { /* not JSON */ }
          resolve({ status: res.statusCode ?? 0, code });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function cleanDb() {
  if (!tenantId) return;
  await db.delete(auditLogTable).where(eq(auditLogTable.tenantId, tenantId));
  await db.delete(tenantFeatureFlags).where(eq(tenantFeatureFlags.tenantId, tenantId));
  await db.delete(userPermissions).where(eq(userPermissions.tenantId, tenantId));
  await db.delete(permissionTemplates).where(eq(permissionTemplates.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  tenantId = '';
}

beforeAll(async () => {
  const [t] = await db.insert(tenants).values({
    name: 'Practice Matrix T',
    slug: 'pmatrix-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
  }).returning();
  tenantId = t!.id;
  for (const flagKey of FLAGS) {
    await db.insert(tenantFeatureFlags).values({ tenantId, flagKey, enabled: true })
      .onConflictDoUpdate({ target: [tenantFeatureFlags.tenantId, tenantFeatureFlags.flagKey], set: { enabled: true } });
  }
  const mkUser = async (key: string, role: string) => {
    const [u] = await db.insert(users).values({
      tenantId,
      email: `${key}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}@ex.com`,
      passwordHash: 'not-a-real-hash',
      displayName: key,
      role,
      isSuperAdmin: false,
    }).returning();
    ids[key] = u!.id;
  };
  await mkUser('owner', 'owner');
  await mkUser('readonly', 'readonly');
  await mkUser('bkLegacy', 'bookkeeper'); // no permission row: full, as before
  await mkUser('bkDenied', 'bookkeeper');
  await mkUser('bkView', 'bookkeeper');
  await mkUser('bkFull', 'bookkeeper');

  const assign = async (key: string, name: string, permissions: Partial<Record<ResourceKey, 'view' | 'full'>>) => {
    const tpl = await permissionService.createTemplate(tenantId, { name, permissions }, ids['owner']!);
    await permissionService.setUserPermissions(tenantId, ids[key]!, { templateId: tpl.id }, ids['owner']!);
  };
  // Grants something else, none of the resources the Practice routers follow.
  await assign('bkDenied', 'Invoices only', { invoices: 'full' });
  await assign('bkView', 'Practice view', { banking: 'view', transactions: 'view', contacts: 'view', attachments: 'view' });
  await assign('bkFull', 'Practice full', { banking: 'full', transactions: 'full', contacts: 'full', attachments: 'full' });

  const app = express();
  app.use(express.json());
  for (const r of ROUTERS) app.use(`/solo/${r.name}`, r.router);
  // The three portal routers as app.ts mounts them: the contacts router's
  // guards also run for /portal/questions and /portal/reminders.
  app.use('/api/v1/practice/portal', portalContactsRouter);
  app.use('/api/v1/practice/portal/questions', portalQuestionsRouter);
  app.use('/api/v1/practice/portal/reminders', portalRemindersRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
});

afterAll(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  await cleanDb();
});

describe('Practice routers follow the permission matrix (practice-permission-matrix-v1)', () => {
  for (const r of ROUTERS) {
    const base = `/solo/${r.name}/no/such/route/here`;

    it(`${r.name}: a bookkeeper whose template leaves out '${r.resource}' gets 403 on read and write`, async () => {
      const tk = tokenFor('bkDenied', 'bookkeeper');
      const get = await request('GET', base, tk);
      expect(get.status).toBe(403);
      expect(get.code).toBe('PERMISSION_DENIED');
      const post = await request('POST', base, tk, {});
      expect(post.status).toBe(403);
      expect(post.code).toBe('PERMISSION_DENIED');
    });

    it(`${r.name}: view on '${r.resource}' passes the guard for GET and is refused for POST`, async () => {
      const tk = tokenFor('bkView', 'bookkeeper');
      expect((await request('GET', base, tk)).status).toBe(404);
      const post = await request('POST', base, tk, {});
      expect(post.status).toBe(403);
      expect(post.code).toBe('PERMISSION_DENIED');
    });

    it(`${r.name}: full on '${r.resource}', an unrestricted bookkeeper and the owner pass the guard`, async () => {
      for (const [key, role] of [['bkFull', 'bookkeeper'], ['bkLegacy', 'bookkeeper'], ['owner', 'owner']] as const) {
        const tk = tokenFor(key, role);
        expect((await request('GET', base, tk)).status, `${key} GET`).toBe(404);
        expect((await request('POST', base, tk, {})).status, `${key} POST`).toBe(404);
      }
    });
  }

  it('real routes: a refused bookkeeper cannot read the 1099 vendors, portal contacts, receipts or rules', async () => {
    const tk = tokenFor('bkDenied', 'bookkeeper');
    for (const p of [
      '/solo/1099/vendors?taxYear=2026',
      '/solo/receipts/',
      '/solo/conditional-rules/',
      '/solo/settings/',
      '/solo/accruals/schedules',
      '/api/v1/practice/portal/contacts',
      '/api/v1/practice/portal/questions',
      '/api/v1/practice/portal/reminders/schedules',
    ]) {
      const res = await request('GET', p, tk);
      expect(res.status, p).toBe(403);
      expect(res.code, p).toBe('PERMISSION_DENIED');
    }
  });

  it('real routes: view on the resource reads them', async () => {
    const tk = tokenFor('bkView', 'bookkeeper');
    for (const p of [
      '/solo/1099/vendors?taxYear=2026',
      '/solo/settings/',
      '/solo/accruals/schedules',
      '/api/v1/practice/portal/reminders/schedules',
    ]) {
      expect((await request('GET', p, tk)).status, p).toBe(200);
    }
  });

  it('doc-requests router: the two Receipts Inbox routes follow attachments, the rest contacts', async () => {
    await permissionService.setUserPermissions(tenantId, ids['bkLegacy']!, { templateId: null, overrides: { attachments: 'full' } }, ids['owner']!);
    try {
      const tk = tokenFor('bkLegacy', 'bookkeeper'); // attachments only
      expect((await request('GET', '/solo/doc-requests/bank-connections', tk)).status).toBe(200);
      // Past the guard: the body check answers, not the permission.
      expect((await request('POST', '/solo/doc-requests/portal-receipts/abc/route-statement', tk, {})).status).toBe(400);
      const rules = await request('GET', '/solo/doc-requests/recurring-doc-requests', tk);
      expect(rules.status).toBe(403);
      expect(rules.code).toBe('PERMISSION_DENIED');
    } finally {
      await db.delete(userPermissions).where(eq(userPermissions.userId, ids['bkLegacy']!));
    }
    // Contacts without attachments: the list opens, routing a receipt does not.
    await permissionService.setUserPermissions(tenantId, ids['bkLegacy']!, { templateId: null, overrides: { contacts: 'full' } }, ids['owner']!);
    try {
      const tk = tokenFor('bkLegacy', 'bookkeeper');
      expect((await request('GET', '/solo/doc-requests/bank-connections', tk)).status).toBe(200);
      const route = await request('POST', '/solo/doc-requests/portal-receipts/abc/route-statement', tk, {});
      expect(route.status).toBe(403);
      expect(route.code).toBe('PERMISSION_DENIED');
    } finally {
      await db.delete(userPermissions).where(eq(userPermissions.userId, ids['bkLegacy']!));
    }
    // Neither resource: both refused.
    const denied = tokenFor('bkDenied', 'bookkeeper');
    expect((await request('GET', '/solo/doc-requests/bank-connections', denied)).status).toBe(403);
    expect((await request('POST', '/solo/doc-requests/portal-receipts/abc/route-statement', denied, {})).status).toBe(403);
  });

  it('the read-only role still reads (view) and never writes', async () => {
    const tk = tokenFor('readonly', 'readonly');
    expect((await request('GET', '/solo/1099/vendors?taxYear=2026', tk)).status).toBe(200);
    expect((await request('POST', '/solo/1099/no/such/route/here', tk, {})).status).toBe(403);
  });
});
