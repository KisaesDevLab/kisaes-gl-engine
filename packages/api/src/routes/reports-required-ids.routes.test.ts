// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Transactions by Vendor and Check Register need a vendor / bank account.
// Without one (or with a malformed id) the id reached the query as '' and
// Postgres refused it: a 500. Now a 400 VALIDATION_ERROR that names the field.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo, Server } from 'net';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/index.js';
import * as authService from '../services/auth.service.js';
import { reportsRouter } from './reports.routes.js';
import { errorHandler } from '../middleware/error-handler.js';

let server: Server | null = null;
let port = 0;
let token = '';
let tenantId = '';

const testEmail = `reports-required-ids-${Date.now()}@example.com`;

async function cleanDb() {
  await db.execute(sql`TRUNCATE
    audit_log, journal_lines, transaction_tags, payment_applications, deposit_lines,
    recurring_schedules, budget_lines, budgets,
    bank_feed_items, reconciliation_lines, reconciliations,
    plaid_account_mappings, plaid_accounts, plaid_items, bank_connections,
    transactions, contacts, tags, tag_groups, api_keys, sessions,
    accounts, companies, users, tenants
    CASCADE`);
}

async function startApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/reports', reportsRouter);
  app.use(errorHandler);
  return new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server!.address() as AddressInfo).port;
      resolve();
    });
  });
}

interface RawResponse {
  status: number;
  contentType: string;
  body: string;
}

function get(path: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const r = http.request({
      method: 'GET', hostname: '127.0.0.1', port, path: `/api/v1/reports${path}`,
      headers: { Authorization: `Bearer ${token}` },
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({
        status: res.statusCode!,
        contentType: String(res.headers['content-type'] || ''),
        body: data,
      }));
    });
    r.on('error', reject);
    r.end();
  });
}

beforeAll(async () => {
  await cleanDb();
  await startApp();
  const result = await authService.register({
    email: testEmail, password: 'password123456', displayName: 'Required Ids', companyName: 'Required Ids Co',
  });
  token = result.tokens.accessToken;
  tenantId = result.user.tenantId;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await cleanDb();
  await pool.end();
});

describe('report ids are required', () => {
  it.each([
    ['/transaction-list-by-vendor?start_date=2026-01-01&end_date=2026-12-31', 'vendor_id'],
    ['/transaction-list-by-vendor?vendor_id=&start_date=2026-01-01', 'vendor_id'],
    ['/transaction-list-by-vendor?vendor_id=not-a-uuid', 'vendor_id'],
    ['/check-register?start_date=2026-01-01&end_date=2026-12-31', 'account_id'],
    ['/check-register?account_id=123', 'account_id'],
  ])('%s is a 400 naming %s', async (path, field) => {
    const r = await get(path);
    expect(r.status).toBe(400);
    const body = JSON.parse(r.body) as { error: { code: string; details?: { field?: string } } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details?.field).toBe(field);
  });

  it('a well-formed id still runs the report', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    expect((await get(`/transaction-list-by-vendor?vendor_id=${id}`)).status).toBe(200);
    expect((await get(`/check-register?account_id=${id}`)).status).toBe(200);
  });
});
