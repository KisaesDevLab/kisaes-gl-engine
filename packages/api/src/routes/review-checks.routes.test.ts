// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants,
  users,
  companies,
  contacts,
  accounts,
  transactions,
  journalLines,
  userTenantAccess,
  accountantCompanyExclusions,
  attachments,
  findings,
  checkRuns,
  checkSuppressions,
  checkParamsOverrides,
  tenantFeatureFlags,
  auditLog as auditLogTable,
} from '../db/schema/index.js';
import { reviewChecksRouter } from './review-checks.routes.js';
import { errorHandler } from '../middleware/error-handler.js';

let server: Server | null = null;
let port = 0;
let tenantId = '';
let ownerToken = '';
let bookkeeperToken = '';
let readonlyToken = '';

// Every run is for one close period (April 2026 matches the seeded txns).
const PERIOD = { periodStart: '2026-04-01', periodEnd: '2026-05-01' };

async function startApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/practice/checks', reviewChecksRouter);
  app.use(errorHandler);
  return new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server!.address() as AddressInfo).port;
      resolve();
    });
  });
}

function request(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path, method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null });
        } catch {
          resolve({ status: res.statusCode ?? 0, json: raw });
        }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function seedTenantWithFlagOn(): Promise<string> {
  const [t] = await db.insert(tenants).values({
    name: 'RC Test', slug: 'rc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
  }).returning();
  await db.insert(tenantFeatureFlags).values({
    tenantId: t!.id, flagKey: 'CLOSE_REVIEW_V1', enabled: true,
  });
  return t!.id;
}

async function seedUser(tId: string, role: string) {
  const [u] = await db.insert(users).values({
    tenantId: tId,
    email: `${role}-${Date.now()}-${Math.random()}@example.com`,
    passwordHash: await bcrypt.hash('secret-123-456', 12),
    role, displayName: role,
  }).returning();
  const token = jwt.sign(
    { userId: u!.id, tenantId: tId, role, isSuperAdmin: false },
    process.env['JWT_SECRET']!,
    { expiresIn: '5m' },
  );
  return { id: u!.id, token };
}

async function cleanDb() {
  if (!tenantId) return;
  await db.delete(auditLogTable).where(eq(auditLogTable.tenantId, tenantId));
  await db.delete(findings).where(eq(findings.tenantId, tenantId));
  await db.delete(checkSuppressions).where(eq(checkSuppressions.tenantId, tenantId));
  await db.delete(checkParamsOverrides).where(eq(checkParamsOverrides.tenantId, tenantId));
  await db.delete(checkRuns).where(eq(checkRuns.tenantId, tenantId));
  await db.delete(attachments).where(eq(attachments.tenantId, tenantId));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tenantId));
  await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(contacts).where(eq(contacts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(tenantFeatureFlags).where(eq(tenantFeatureFlags.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  tenantId = '';
}

beforeEach(async () => {
  await cleanDb();
  tenantId = await seedTenantWithFlagOn();
  ownerToken = (await seedUser(tenantId, 'owner')).token;
  bookkeeperToken = (await seedUser(tenantId, 'bookkeeper')).token;
  readonlyToken = (await seedUser(tenantId, 'readonly')).token;
  await startApp();
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  await cleanDb();
});

describe('review-checks routes — gates', () => {
  it('401 without token', async () => {
    const { status } = await request('GET', '/api/v1/practice/checks/registry');
    expect(status).toBe(401);
  });

  it('403 for readonly role', async () => {
    const { status } = await request('GET', '/api/v1/practice/checks/registry', undefined, readonlyToken);
    expect(status).toBe(403);
  });

  it('404 when CLOSE_REVIEW_V1 disabled', async () => {
    await db.update(tenantFeatureFlags).set({ enabled: false }).where(eq(tenantFeatureFlags.tenantId, tenantId));
    const { status } = await request('GET', '/api/v1/practice/checks/registry', undefined, bookkeeperToken);
    expect(status).toBe(404);
  });
});

describe('GET /registry', () => {
  it('lists the 23 stock checks (Phase 6 + additions through the Double-parity set)', async () => {
    const { status, json } = await request('GET', '/api/v1/practice/checks/registry', undefined, bookkeeperToken);
    expect(status).toBe(200);
    // 13 from migration 0068 + receipt_amount_mismatch (0084) +
    // ai_personal_expense_review (0087) + plaid_connection_health (0129) +
    // 7 Double-parity checks (0132).
    expect(json.checks.length).toBe(23);
    const has = (key: string) =>
      expect(json.checks.find((c: { checkKey: string }) => c.checkKey === key), key).toBeDefined();
    has('transaction_above_materiality');
    has('receipt_amount_mismatch');
    has('ai_personal_expense_review');
    has('plaid_connection_health');
    has('expense_without_payee');
    has('account_inconsistency_vs_history');
    has('journal_entry_without_attachment');
    has('new_entities_review');
    has('posted_into_reconciled_range');
    has('flux_variance');
    has('duplicate_entity_names');
  });
});

describe('POST /run', () => {
  it('rejects a run with no close period (there is no all-time run)', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    const { status } = await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id }, bookkeeperToken);
    expect(status).toBe(400);
    const bad = await request('POST', '/api/v1/practice/checks/run',
      { companyId: c!.id, periodStart: '2026-05-01', periodEnd: '2026-04-01' }, bookkeeperToken);
    expect(bad.status).toBe(400);
  });

  it('runs and returns RunResult per company', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    const { status, json } = await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    expect(status).toBe(200);
    expect(json.runs).toHaveLength(1);
    expect(json.runs[0]).toHaveProperty('runId');
  });

  it('runs across all companies when no companyId supplied', async () => {
    await db.insert(companies).values([
      { tenantId, businessName: 'Co1' },
      { tenantId, businessName: 'Co2' },
    ]);
    const { json } = await request('POST', '/api/v1/practice/checks/run', { ...PERIOD }, bookkeeperToken);
    expect(json.runs).toHaveLength(2);
  });
});

describe('GET /findings', () => {
  it('returns empty when no findings exist', async () => {
    const { status, json } = await request('GET', '/api/v1/practice/checks/findings', undefined, bookkeeperToken);
    expect(status).toBe(200);
    expect(json.rows).toEqual([]);
  });

  it('filters by status', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    // Seed a high-dollar txn so a finding gets created on run.
    await db.insert(transactions).values({
      tenantId, companyId: c!.id, txnType: 'expense', txnDate: '2026-04-15',
      total: '20000.0000', status: 'posted',
    });
    await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    const { json: open } = await request('GET', '/api/v1/practice/checks/findings?status=open', undefined, bookkeeperToken);
    expect(open.rows.length).toBeGreaterThanOrEqual(1);
    const { json: resolved } = await request('GET', '/api/v1/practice/checks/findings?status=resolved', undefined, bookkeeperToken);
    expect(resolved.rows).toEqual([]);
  });
});

describe('POST /suppressions + DELETE /suppressions/:id', () => {
  it('creates a suppression with a transactionId pattern', async () => {
    const { status, json } = await request('POST', '/api/v1/practice/checks/suppressions', {
      checkKey: 'transaction_above_materiality',
      matchPattern: { transactionId: '00000000-0000-0000-0000-000000000001' },
      reason: 'one-off CapEx review',
    }, bookkeeperToken);
    expect(status).toBe(201);
    expect(json.id).toBeDefined();
  });

  it('rejects empty matchPattern with 400', async () => {
    const { status } = await request('POST', '/api/v1/practice/checks/suppressions', {
      checkKey: 'transaction_above_materiality',
      matchPattern: {},
    }, bookkeeperToken);
    expect(status).toBe(400);
  });

  it('DELETE rejects bookkeeper, accepts owner', async () => {
    const create = await request('POST', '/api/v1/practice/checks/suppressions', {
      checkKey: 'transaction_above_materiality',
      matchPattern: { transactionId: '00000000-0000-0000-0000-000000000001' },
    }, bookkeeperToken);
    const id = create.json.id;
    const denied = await request('DELETE', `/api/v1/practice/checks/suppressions/${id}`, undefined, bookkeeperToken);
    expect(denied.status).toBe(403);
    const ok = await request('DELETE', `/api/v1/practice/checks/suppressions/${id}`, undefined, ownerToken);
    expect(ok.status).toBe(200);
  });
});

describe('PUT /overrides/:checkKey', () => {
  it('owner can set per-tenant override', async () => {
    const { status } = await request('PUT', '/api/v1/practice/checks/overrides/transaction_above_materiality', {
      params: { thresholdAmount: 5000 },
    }, ownerToken);
    expect(status).toBe(200);
  });

  it('rejects bookkeeper with 403', async () => {
    const { status } = await request('PUT', '/api/v1/practice/checks/overrides/transaction_above_materiality', {
      params: { thresholdAmount: 5000 },
    }, bookkeeperToken);
    expect(status).toBe(403);
  });
});

describe('POST /findings/:id/transition + bulk-transition', () => {
  async function seedFinding(): Promise<string> {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    await db.insert(transactions).values({
      tenantId, companyId: c!.id, txnType: 'expense', txnDate: '2026-04-15',
      total: '20000.0000', status: 'posted',
    });
    await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    const list = await request('GET', '/api/v1/practice/checks/findings?status=open', undefined, bookkeeperToken);
    return list.json.rows[0].id;
  }

  it('transitions a finding to resolved with a resolution note', async () => {
    const id = await seedFinding();
    const { status, json } = await request(
      'POST',
      `/api/v1/practice/checks/findings/${id}/transition`,
      { status: 'resolved', resolutionNote: 'Confirmed legit equipment purchase' },
      bookkeeperToken,
    );
    expect(status).toBe(200);
    expect(json.status).toBe('resolved');
    expect(json.resolutionNote).toContain('Confirmed legit');
  });

  it('records an event row that the events route returns', async () => {
    const id = await seedFinding();
    await request(
      'POST',
      `/api/v1/practice/checks/findings/${id}/transition`,
      { status: 'in_review', note: 'Investigating' },
      bookkeeperToken,
    );
    const { json } = await request(
      'GET',
      `/api/v1/practice/checks/findings/${id}/events`,
      undefined,
      bookkeeperToken,
    );
    expect(json.events.length).toBeGreaterThanOrEqual(1);
    expect(json.events[0].toStatus).toBe('in_review');
    expect(json.events[0].note).toBe('Investigating');
  });

  it('rejects assigned without assignedTo', async () => {
    const id = await seedFinding();
    const { status } = await request(
      'POST',
      `/api/v1/practice/checks/findings/${id}/transition`,
      { status: 'assigned' },
      bookkeeperToken,
    );
    expect(status).toBe(400);
  });

  it('bulk-transitions multiple findings in one call', async () => {
    const id1 = await seedFinding();
    // seedFinding adds a transaction + runs; running again won't
    // create new findings (dedupe). Add a second transaction to
    // create a second finding.
    const [c2] = await db.insert(companies).values({ tenantId, businessName: 'Co2' }).returning();
    await db.insert(transactions).values({
      tenantId, companyId: c2!.id, txnType: 'expense', txnDate: '2026-04-15',
      total: '11000.0000', status: 'posted',
    });
    await request('POST', '/api/v1/practice/checks/run', { companyId: c2!.id, ...PERIOD }, bookkeeperToken);
    const open = await request('GET', '/api/v1/practice/checks/findings?status=open', undefined, bookkeeperToken);
    const ids = open.json.rows.map((r: { id: string }) => r.id);
    expect(ids.length).toBeGreaterThanOrEqual(2);
    const { status, json } = await request(
      'POST',
      '/api/v1/practice/checks/findings/bulk-transition',
      { ids, status: 'ignored', note: 'reviewed in bulk' },
      bookkeeperToken,
    );
    expect(status).toBe(200);
    expect(json.updated.length).toBe(ids.length);
    // Sanity: id1 should have been one of the updates.
    expect(json.updated).toContain(id1);
  });
});

describe('POST /run-ai-judgment', () => {
  it('returns 404 when AI_JUDGMENT_CHECKS_V1 is not enabled', async () => {
    // The default seed in beforeEach inserts the existing flags
    // disabled but does NOT include AI_JUDGMENT_CHECKS_V1, so
    // the route should reject with 404. (Even if migration 0083
    // ran, the gate uses isEnabled which defaults to FALSE for
    // the unseeded row.)
    const { status } = await request(
      'POST',
      '/api/v1/practice/checks/run-ai-judgment',
      { ...PERIOD },
      bookkeeperToken,
    );
    expect(status).toBe(404);
  });

  it('runs and returns RunResult per company when flag is enabled', async () => {
    // Toggle AI_JUDGMENT_CHECKS_V1 on for this tenant. Use upsert
    // since the migration may have inserted the row already.
    await db
      .insert(tenantFeatureFlags)
      .values({ tenantId, flagKey: 'AI_JUDGMENT_CHECKS_V1', enabled: true })
      .onConflictDoUpdate({
        target: [tenantFeatureFlags.tenantId, tenantFeatureFlags.flagKey],
        set: { enabled: true },
      });
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    const { status, json } = await request(
      'POST',
      '/api/v1/practice/checks/run-ai-judgment',
      { companyId: c!.id, ...PERIOD },
      bookkeeperToken,
    );
    expect(status).toBe(200);
    expect(json.runs).toHaveLength(1);
    // Only the AI (judgment) checks run here — not the whole registry.
    expect(json.runs[0].checksExecuted).toBe(1);
    // No AI configured in tests, so judgment handler returns [];
    // the run completes cleanly with no findings created from
    // the AI check.
    expect(json.runs[0].error).toBeNull();
  });
});

describe('GET /findings-summary', () => {
  it('rolls up counts by status and severity', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    await db.insert(transactions).values({
      tenantId, companyId: c!.id, txnType: 'expense', txnDate: '2026-04-15',
      total: '20000.0000', status: 'posted',
    });
    await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    const { status, json } = await request(
      'GET',
      '/api/v1/practice/checks/findings-summary',
      undefined,
      bookkeeperToken,
    );
    expect(status).toBe(200);
    expect(json.total).toBeGreaterThanOrEqual(1);
    expect(json.byStatus.open).toBeGreaterThanOrEqual(1);
    expect(typeof json.bySeverity.high).toBe('number');
  });
});

describe('period scoping (manual, per-period review)', () => {
  const MAY = { periodStart: '2026-05-01', periodEnd: '2026-06-01' };

  it('summary cards match the list for the period, and other periods stay separate', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    await db.insert(transactions).values([
      { tenantId, companyId: c!.id, txnType: 'expense', txnDate: '2026-04-15', total: '20000.0000', status: 'posted' },
      { tenantId, companyId: c!.id, txnType: 'expense', txnDate: '2026-05-10', total: '30000.0000', status: 'posted' },
    ]);
    await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    // Re-running the same period creates nothing new.
    const again = await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    expect(again.json.runs[0].findingsCreated).toBe(0);
    await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...MAY }, bookkeeperToken);

    for (const p of [PERIOD, MAY]) {
      const qs = `companyId=${c!.id}&periodStart=${p.periodStart}&periodEnd=${p.periodEnd}`;
      const list = await request('GET', `/api/v1/practice/checks/findings?${qs}&status=open&limit=200`, undefined, bookkeeperToken);
      const sum = await request('GET', `/api/v1/practice/checks/findings-summary?${qs}`, undefined, bookkeeperToken);
      expect(list.json.rows.length).toBeGreaterThan(0);
      expect(sum.json.byStatus.open).toBe(list.json.rows.length);
      // Each period only sees its own month's transaction.
      const dates = list.json.rows.map((r: { payload: { txnDate?: string } }) => r.payload.txnDate).filter(Boolean);
      for (const d of dates) expect(String(d) >= p.periodStart && String(d) < p.periodEnd).toBe(true);
    }
  });

  it('checklist does not call findings done until checks ran for the period', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    const qs = `companyId=${c!.id}&periodStart=${PERIOD.periodStart}&periodEnd=${PERIOD.periodEnd}`;
    const before = await request('GET', `/api/v1/practice/checks/checklist?${qs}`, undefined, bookkeeperToken);
    const t1 = before.json.tasks.find((t: { key: string }) => t.key === 'findings');
    expect(t1.done).toBe(false);
    expect(t1.detail).toMatch(/not been run/);
    await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    const after = await request('GET', `/api/v1/practice/checks/checklist?${qs}`, undefined, bookkeeperToken);
    const t2 = after.json.tasks.find((t: { key: string }) => t.key === 'findings');
    expect(t2.done).toBe(true);
  });

  it('"Last run" is scoped to the company and period', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    const apr = await request('GET', `/api/v1/practice/checks/runs?companyId=${c!.id}&periodStart=${PERIOD.periodStart}`, undefined, bookkeeperToken);
    const may = await request('GET', `/api/v1/practice/checks/runs?companyId=${c!.id}&periodStart=${MAY.periodStart}`, undefined, bookkeeperToken);
    expect(apr.json.runs).toHaveLength(1);
    expect(may.json.runs).toHaveLength(0);
  });
});

describe('close workspace — reports + sign-off', () => {
  it('counts per report for the month, and payee history is empty without a payee', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    await db.insert(transactions).values({
      tenantId, companyId: c!.id, txnType: 'expense', txnDate: '2026-04-15', total: '20000.0000', status: 'posted',
    });
    await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    const qs = `companyId=${c!.id}&periodStart=${PERIOD.periodStart}&periodEnd=${PERIOD.periodEnd}`;
    const r = await request('GET', `/api/v1/practice/checks/reports?${qs}`, undefined, bookkeeperToken);
    expect(r.status).toBe(200);
    const big = r.json.counts.find((x: { checkKey: string }) => x.checkKey === 'transaction_above_materiality');
    expect(big.open).toBeGreaterThanOrEqual(1);
    const list = await request('GET', `/api/v1/practice/checks/findings?${qs}&checkKey=transaction_above_materiality`, undefined, bookkeeperToken);
    const h = await request('GET', `/api/v1/practice/checks/findings/${list.json.rows[0].id}/payee-history`, undefined, bookkeeperToken);
    expect(h.status).toBe(200);
    expect(h.json.rows).toEqual([]);
  });

  it('walks not started → in progress → prepared → closed, and undoes newest first', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    const body = { companyId: c!.id, ...PERIOD };
    const qs = `companyId=${c!.id}&periodStart=${PERIOD.periodStart}&periodEnd=${PERIOD.periodEnd}`;
    const get = async () => (await request('GET', `/api/v1/practice/checks/close?${qs}`, undefined, bookkeeperToken)).json.close;

    expect((await get()).status).toBe('not_started');
    // Can't sign a month nobody reviewed.
    const early = await request('POST', '/api/v1/practice/checks/close/sign', { ...body, role: 'preparer' }, bookkeeperToken);
    expect(early.status).toBe(400);
    // Reviewer can't go first.
    const rev = await request('POST', '/api/v1/practice/checks/close/sign', { ...body, role: 'reviewer' }, bookkeeperToken);
    expect(rev.status).toBe(400);

    await request('POST', '/api/v1/practice/checks/run', body, bookkeeperToken);
    expect((await get()).status).toBe('in_progress');

    const p = await request('POST', '/api/v1/practice/checks/close/sign', { ...body, role: 'preparer', note: 'All reconciled' }, bookkeeperToken);
    expect(p.status).toBe(200);
    expect(p.json.close.status).toBe('prepared');
    expect(p.json.close.preparedNote).toBe('All reconciled');
    expect(p.json.close.preparedByName).toBeTruthy();

    const cl = await request('POST', '/api/v1/practice/checks/close/sign', { ...body, role: 'reviewer' }, ownerToken);
    expect(cl.json.close.status).toBe('closed');

    const u1 = await request('POST', '/api/v1/practice/checks/close/undo', body, ownerToken);
    expect(u1.json.close.status).toBe('prepared');
    expect(u1.json.close.reviewedAt).toBeNull();
    const u2 = await request('POST', '/api/v1/practice/checks/close/undo', body, ownerToken);
    expect(u2.json.close.status).toBe('in_progress');
    const u3 = await request('POST', '/api/v1/practice/checks/close/undo', body, ownerToken);
    expect(u3.status).toBe(400);
  });

  it('keeps each month separate', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Co1' }).returning();
    await request('POST', '/api/v1/practice/checks/run', { companyId: c!.id, ...PERIOD }, bookkeeperToken);
    const may = await request('GET', `/api/v1/practice/checks/close?companyId=${c!.id}&periodStart=2026-05-01&periodEnd=2026-06-01`, undefined, bookkeeperToken);
    expect(may.json.close.status).toBe('not_started');
    expect(may.json.close.hasRun).toBe(false);
  });
});

describe('close checklist', () => {
  const PERIOD = 'periodStart=2026-06-01&periodEnd=2026-07-01';

  it('derives the standard tasks and honors manual sign-off + reopen', async () => {
    const list1 = await request('GET', `/api/v1/practice/checks/checklist?${PERIOD}`, undefined, bookkeeperToken);
    expect(list1.status).toBe(200);
    const keys = list1.json.tasks.map((t: { key: string }) => t.key);
    expect(keys).toContain('bank_feed');
    expect(keys).toContain('findings');
    expect(keys).toContain('final_review');
    const finalTask = list1.json.tasks.find((t: { key: string }) => t.key === 'final_review');
    expect(finalTask.done).toBe(false);
    expect(finalTask.auto).toBe(false);

    // Sign off the final review with a note…
    const done = await request('POST', '/api/v1/practice/checks/checklist/complete', {
      periodStart: '2026-06-01', taskKey: 'final_review', note: 'Statements reviewed, all tie.',
    }, bookkeeperToken);
    expect(done.status).toBe(200);
    const list2 = await request('GET', `/api/v1/practice/checks/checklist?${PERIOD}`, undefined, bookkeeperToken);
    const signed = list2.json.tasks.find((t: { key: string }) => t.key === 'final_review');
    expect(signed.done).toBe(true);
    expect(signed.manuallyCompleted).toBe(true);
    expect(signed.note).toBe('Statements reviewed, all tie.');

    // …then withdraw it.
    const undo = await request('POST', '/api/v1/practice/checks/checklist/reopen', {
      periodStart: '2026-06-01', taskKey: 'final_review',
    }, bookkeeperToken);
    expect(undo.status).toBe(200);
    const list3 = await request('GET', `/api/v1/practice/checks/checklist?${PERIOD}`, undefined, bookkeeperToken);
    expect(list3.json.tasks.find((t: { key: string }) => t.key === 'final_review').done).toBe(false);
  });

  // The checklist lists `bank_feed_review` and `accruals` (when those
  // workflows are on) with a Sign off button, but the routes refused both
  // keys as "Unknown checklist task".
  it.each(['bank_feed_review', 'accruals'])('accepts sign-off and reopen for the %s task', async (taskKey) => {
    const done = await request('POST', '/api/v1/practice/checks/checklist/complete', {
      periodStart: '2026-06-01', taskKey, note: 'Done outside the app.',
    }, bookkeeperToken);
    expect(done.status).toBe(200);
    expect(done.json.completed).toBe(true);
    const undo = await request('POST', '/api/v1/practice/checks/checklist/reopen', {
      periodStart: '2026-06-01', taskKey,
    }, bookkeeperToken);
    expect(undo.status).toBe(200);
  });

  it('still rejects a made-up task key', async () => {
    for (const path of ['complete', 'reopen']) {
      const res = await request('POST', `/api/v1/practice/checks/checklist/${path}`, {
        periodStart: '2026-06-01', taskKey: 'bank_feed_review; drop',
      }, bookkeeperToken);
      expect(res.status).toBe(400);
    }
    const res = await request('POST', '/api/v1/practice/checks/checklist/complete', {
      periodStart: '2026-06-01', taskKey: 'made_up_task',
    }, bookkeeperToken);
    expect(res.status).toBe(400);
  });

  it('creates a reconciliation task per bank account and reflects backlog counts', async () => {
    const [c] = await db.insert(companies).values({ tenantId, businessName: 'Checklist Co' }).returning();
    const [bank] = await db.insert(accounts).values({
      tenantId, companyId: c!.id, name: 'Operating Checking', accountType: 'asset',
      detailType: 'checking', accountNumber: '1000', balance: '0',
    }).returning();
    const url = `/api/v1/practice/checks/checklist?companyId=${c!.id}&${PERIOD}`;
    const { status, json } = await request('GET', url, undefined, bookkeeperToken);
    expect(status).toBe(200);
    const rec = json.tasks.find((t: { key: string }) => t.key === `reconcile:${bank!.id}`);
    expect(rec).toBeDefined();
    expect(rec.done).toBe(false);
    expect(rec.detail).toBe('Never reconciled');
  });

  it('rejects a checklist request without a period', async () => {
    const { status } = await request('GET', '/api/v1/practice/checks/checklist', undefined, bookkeeperToken);
    expect(status).toBe(400);
  });
});

describe('assigning, resolving and ignoring are checked on the server', () => {
  let companyId = '';
  const base = '/api/v1/practice/checks/findings';
  const seed = async (severity: string) => (await db.insert(findings).values({
    tenantId, companyId, checkKey: 'transaction_above_materiality', severity, status: 'open',
    periodStart: '2026-04-01', periodEnd: '2026-05-01', payload: {},
  }).returning())[0]!.id;
  const move = (id: string, body: unknown) => request('POST', `${base}/${id}/transition`, body, bookkeeperToken);
  const bulk = (body: unknown) => request('POST', `${base}/bulk-transition`, body, bookkeeperToken);
  const row = async (id: string) => (await db.select().from(findings).where(eq(findings.id, id)))[0]!;
  beforeEach(async () => {
    companyId = (await db.insert(companies).values({ tenantId, businessName: 'Assign Co' }).returning())[0]!.id;
  });

  it('assigns only to active staff who can open the client and the company', async () => {
    const id = await seed('low');
    const staff = await seedUser(tenantId, 'accountant');
    const off = await seedUser(tenantId, 'accountant');
    await db.update(users).set({ isActive: false }).where(eq(users.id, off.id));
    const client = await seedUser(tenantId, 'owner');
    await db.update(users).set({ userType: 'client' }).where(eq(users.id, client.id));
    const removed = await seedUser(tenantId, 'accountant');
    await db.insert(userTenantAccess).values({ userId: removed.id, tenantId, role: 'accountant', isActive: false });
    const excluded = await seedUser(tenantId, 'accountant');
    await db.insert(accountantCompanyExclusions).values({ userId: excluded.id, companyId });
    const [t2] = await db.insert(tenants).values({ name: 'Elsewhere', slug: `else-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` }).returning();
    const outsider = await seedUser(t2!.id, 'accountant');
    const guest = await seedUser(t2!.id, 'accountant');
    await db.insert(userTenantAccess).values({ userId: guest.id, tenantId, role: 'accountant', isActive: true });
    try {
      for (const [why, assignedTo] of Object.entries({
        unknown: '00000000-0000-4000-8000-0000000000aa', off: off.id, client: client.id,
        removed: removed.id, excluded: excluded.id, outsider: outsider.id,
      })) {
        const r = await move(id, { status: 'assigned', assignedTo });
        expect(r.status, why).toBe(400);
        expect(r.json.error.code, why).toBe('FINDING_ASSIGNEE_INVALID');
        const b = await bulk({ ids: [id], status: 'assigned', assignedTo });
        expect(b.status, `bulk ${why}`).toBe(400);
      }
      expect((await row(id)).status).toBe('open');
      for (const u of [staff, guest]) {
        const r = await move(id, { status: 'assigned', assignedTo: u.id });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        expect(r.json.assignedTo).toBe(u.id);
      }
    } finally {
      await db.delete(accountantCompanyExclusions).where(eq(accountantCompanyExclusions.userId, excluded.id));
      await db.delete(userTenantAccess).where(eq(userTenantAccess.userId, guest.id));
      await db.delete(users).where(eq(users.tenantId, t2!.id));
      await db.delete(tenants).where(eq(tenants.id, t2!.id));
    }
  });

  it('needs a note to resolve or ignore a high or critical finding', async () => {
    for (const severity of ['high', 'critical']) {
      const id = await seed(severity);
      for (const status of ['resolved', 'ignored']) {
        for (const body of [{ status }, { status, note: '   ', resolutionNote: ' ' }]) {
          const r = await move(id, body);
          expect(r.status).toBe(400);
          expect(r.json.error.code).toBe('FINDING_NOTE_REQUIRED');
        }
      }
      expect((await row(id)).status).toBe('open');
      expect((await move(id, { status: 'in_review' })).status).toBe(200);
      expect((await move(id, { status: 'ignored', note: 'Known one-off' })).status).toBe(200);
      expect((await move(id, { status: 'resolved', resolutionNote: 'Checked the invoice' })).status).toBe(200);
    }
    expect((await move(await seed('med'), { status: 'resolved' })).status).toBe(200);
  });

  it('bulk: one high row without a note refuses the whole batch and changes nothing', async () => {
    const ids = [await seed('low'), await seed('high')];
    const r = await bulk({ ids, status: 'ignored' });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('FINDING_NOTE_REQUIRED');
    for (const id of ids) expect((await row(id)).status).toBe('open');
    const ok = await bulk({ ids, status: 'resolved', note: 'Reviewed', resolutionNote: 'Reviewed' });
    expect(ok.json.updated).toHaveLength(2);
  });

  it('payee history counts the finding\'s company only', async () => {
    const other = (await db.insert(companies).values({ tenantId, businessName: 'Sister Co' }).returning())[0]!.id;
    const [v] = await db.insert(contacts).values({ tenantId, displayName: 'Shared Vendor', contactType: 'vendor' }).returning();
    const [a] = await db.insert(accounts).values({ tenantId, name: 'Supplies', accountType: 'expense', accountNumber: '6100', balance: '0' }).returning();
    for (const [cid, amount] of [[companyId, '10.0000'], [other, '500.0000']] as const) {
      const [t] = await db.insert(transactions).values({
        tenantId, companyId: cid, txnType: 'expense', txnDate: '2026-03-10', total: amount, status: 'posted', contactId: v!.id,
      }).returning();
      await db.insert(journalLines).values({ tenantId, companyId: cid, transactionId: t!.id, accountId: a!.id, debit: amount, credit: '0' });
    }
    const id = await seed('low');
    await db.update(findings).set({ vendorId: v!.id }).where(eq(findings.id, id));
    const { payeeCodingHistory } = await import('../services/review-checks/findings.service.js');
    const h = await payeeCodingHistory(tenantId, id);
    expect(h.payeeName).toBe('Shared Vendor');
    expect(h.rows).toEqual([{ accountId: a!.id, accountName: 'Supplies', count: 1, total: '10.0000' }]);
  });
});
