// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Whole-cent postings (U-303, whole-cent-postings-v1) in desktop mode:
// request fields that post refuse a non-zero third or fourth decimal with
// 400 AMOUNT_SUBCENT naming the field; the posting choke point refuses a
// sub-cent journal line from every entry family even when a caller skips the
// request schema; whole-cent and trailing-zero forms are stored unchanged;
// computed amounts (quantity x rate, percent splits) come out in whole cents
// with lines that add up to the total; Verify Data reports a stored sub-cent
// row and changes nothing; a legacy sub-cent entry can still be voided.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { desktopToken } from '../desktop/session.test-support.js';
import {
  hasSubCent, createDepositSchema, createJournalEntrySchema, writeCheckSchema, createBillSchema,
  payBillsSchema, createTransferSchema, createExpenseSchema, createCustomerRefundSchema,
} from '@kis-books/shared';
import * as shared from '@kis-books/shared';

const TOKEN = 'wholecent_' + 'w'.repeat(40);
let dataDir = '';
let app: Express;
let server: http.Server;
let port = 0;
let workspaceId = '';
let ownerId = '';
let tenantId = '';
let companyId = '';
let ownerJwt = '';
const stamp = crypto.randomUUID().slice(0, 8);
const ids = { bank: '', bank2: '', expense: '', revenue: '', ap: '', ar: '', equity: '', vendor: '', customer: '' };

type Db = typeof import('../db/index.js');
let dbm: Db;

async function call(method: string, p: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = {
    'x-cl-token': TOKEN, authorization: `Bearer ${ownerJwt}`, 'x-company-id': companyId, 'idempotency-key': crypto.randomUUID(),
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = r.headers.get('content-type') ?? '';
  return { status: r.status, json: ct.includes('application/json') ? (await r.json()) as Record<string, any> : {} };
}

async function q<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const { sql } = await import('drizzle-orm');
  const chunks = text.split(/\$(\d+)/);
  let query = sql.raw(chunks[0]!);
  for (let i = 1; i < chunks.length; i += 2) query = sql`${query}${params[Number(chunks[i]) - 1]}${sql.raw(chunks[i + 1]!)}`;
  return (await dbm.db.execute(query)).rows as T[];
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-wholecent-'));
  vi.resetModules();
  const profile = await import('../desktop/profile.js');
  profile.loadDesktopProfile({ CL_MODE: 'desktop', CL_TOKEN: TOKEN, CL_BIND: '127.0.0.1:0', CL_DATA_DIR: dataDir });
  ({ app } = await import('../app.js'));
  dbm = await import('../db/index.js');
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  const { setDesktopBoundAddress } = await import('../middleware/desktop-gate.js');
  setDesktopBoundAddress('127.0.0.1', port);
  const ws = await import('../desktop/workspace.js');
  ws._resetWorkspaceCacheForTests();
  const created = await ws.createWorkspaceWithOwner({ email: `wc-owner-${stamp}@example.test`, displayName: 'Owner', password: 'owner password 1234' });
  workspaceId = created.workspaceTenantId;
  ownerId = created.userId;
  const { env } = await import('../config/env.js');
  const wsJwt = await desktopToken({ userId: ownerId, tenantId: workspaceId, role: 'owner', isSuperAdmin: true });
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/tenants`, {
    method: 'POST', headers: { 'x-cl-token': TOKEN, authorization: `Bearer ${wsJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `Whole Cent Co ${stamp}`, businessType: 'default' }),
  });
  expect(r.status).toBe(201);
  tenantId = ((await r.json()) as { id: string }).id;
  companyId = (await q<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1 LIMIT 1', [tenantId]))[0]!.id;
  ownerJwt = await desktopToken({ userId: ownerId, tenantId, role: 'owner', isSuperAdmin: true });
  const one = async (where: string) => (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND is_active AND ${where} ORDER BY account_number NULLS LAST, id LIMIT 2`, [tenantId]));
  const banks = await one(`detail_type = 'bank'`);
  ids.bank = banks[0]!.id;
  ids.expense = (await one(`account_type = 'expense' AND system_tag IS NULL`))[0]!.id;
  ids.revenue = (await one(`account_type = 'revenue' AND system_tag IS NULL`))[0]!.id;
  ids.ap = (await one(`system_tag = 'accounts_payable'`))[0]!.id;
  ids.ar = (await one(`system_tag = 'accounts_receivable'`))[0]!.id;
  ids.equity = (await one(`account_type = 'equity' AND system_tag IS NULL`))[0]!.id;
  ids.bank2 = banks[1]?.id ?? (await q<{ id: string }>(`INSERT INTO accounts (tenant_id, company_id, name, account_type, detail_type)
    VALUES ($1, $2, 'Savings', 'asset', 'bank') RETURNING id`, [tenantId, companyId]))[0]!.id;
  ids.vendor = (await q<{ id: string }>(`INSERT INTO contacts (tenant_id, company_id, contact_type, display_name) VALUES ($1, $2, 'vendor', 'Cosmos Granite') RETURNING id`, [tenantId, companyId]))[0]!.id;
  ids.customer = (await q<{ id: string }>(`INSERT INTO contacts (tenant_id, company_id, contact_type, display_name) VALUES ($1, $2, 'customer', 'Rivera Remodel') RETURNING id`, [tenantId, companyId]))[0]!.id;
}, 120_000);

afterAll(async () => {
  server?.closeAllConnections();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  const { sql } = await import('drizzle-orm');
  const { buildPortabilityPlan, scopeSql } = await import('../services/tenant-portability/plan.js');
  const plan = await buildPortabilityPlan(dbm.db);
  if (tenantId) {
    await dbm.db.execute(sql`DELETE FROM integrity_runs WHERE tenant_id = ${tenantId}`);
    await dbm.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      for (const t of [...plan.scoped].reverse()) {
        const where = scopeSql(plan, t, 'a').replace('$1', `'${tenantId}'::uuid`);
        await tx.execute(sql.raw(`DELETE FROM "${t}" a WHERE ${where}`));
      }
      await tx.execute(sql`DELETE FROM user_tenant_access WHERE tenant_id = ${tenantId}`);
      await tx.execute(sql`DELETE FROM tenants WHERE id = ${tenantId}`);
    }).catch(() => undefined);
  }
  await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id = ${ownerId}`);
  await dbm.db.execute(sql`DELETE FROM user_tenant_access WHERE user_id = ${ownerId}`);
  await dbm.db.execute(sql`DELETE FROM audit_log WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${workspaceId})`);
  await dbm.db.execute(sql`DELETE FROM users WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM tenants WHERE id = ${workspaceId}`);
  (await import('../desktop/workspace.js'))._resetWorkspaceCacheForTests();
  (await import('../desktop/profile.js'))._resetDesktopProfileForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const expectSubCent = (r: { status: number; json: Record<string, any> }, field: string) => {
  expect(r.status, JSON.stringify(r.json)).toBe(400);
  expect(r.json['error']).toMatchObject({ code: 'AMOUNT_SUBCENT', details: { field } });
};

describe('hasSubCent (U-303)', () => {
  it.each([
    ['10', false], ['10.5', false], ['10.50', false], ['10.5000', false], ['-3.10', false], ['0', false], ['', false],
    ['10.005', true], ['0.0001', true], ['-1.239', true], ['10.0050', true], [10.25, false], [0.1 + 0.2, true], ['abc', false],
  ] as Array<[unknown, boolean]>)('%s -> %s', (v, want) => {
    expect(hasSubCent(v)).toBe(want);
  });
});

describe('request fields that post refuse sub-cent amounts (U-303)', () => {
  it('is advertised', async () => {
    const info = await call('GET', '/api/v1/desktop/info');
    expect(info.json['capabilities']).toEqual(expect.arrayContaining(['whole-cent-postings-v1', 'integrity-v1']));
  });

  it.each([
    ['journal entry', () => ({ txnType: 'journal_entry', txnDate: '2026-07-01', lines: [
      { accountId: ids.expense, debit: '10.005', credit: '0' }, { accountId: ids.bank, debit: '0', credit: '10.005' }] }), 'lines.0.debit'],
    ['expense', () => ({ txnType: 'expense', txnDate: '2026-07-01', payFromAccountId: ids.bank,
      lines: [{ expenseAccountId: ids.expense, amount: '10.005' }] }), 'lines.0.amount'],
    ['transfer', () => ({ txnType: 'transfer', txnDate: '2026-07-01', fromAccountId: ids.bank, toAccountId: ids.bank2, amount: '25.001' }), 'amount'],
    ['deposit', () => ({ txnType: 'deposit', txnDate: '2026-07-01', depositToAccountId: ids.bank,
      lines: [{ accountId: ids.revenue, amount: '12.5' }, { accountId: ids.revenue, amount: '0.125' }] }), 'lines.1.amount'],
  ])('POST /transactions %s', async (_name, body, field) => {
    expectSubCent(await call('POST', '/api/v1/transactions', body()), field);
  });

  it('POST /checks, /bills, /vendor-credits and /bill-payments name the field', async () => {
    expectSubCent(await call('POST', '/api/v1/checks', {
      bankAccountId: ids.bank, payeeNameOnCheck: 'Cosmos Granite', txnDate: '2026-07-01', amount: '10.005',
      lines: [{ accountId: ids.expense, amount: '10.005' }],
    }), 'amount');
    // The QA repro: a bill of 10.005 (sent through the AI-assistant path in A11 QA).
    expectSubCent(await call('POST', '/api/v1/bills', {
      contactId: ids.vendor, txnDate: '2026-07-01', lines: [{ accountId: ids.expense, amount: '10.005' }],
    }), 'lines.0.amount');
    expectSubCent(await call('POST', '/api/v1/vendor-credits', {
      contactId: ids.vendor, txnDate: '2026-07-01', lines: [{ accountId: ids.expense, amount: '1.0001' }],
    }), 'lines.0.amount');
    expectSubCent(await call('POST', '/api/v1/bill-payments', {
      bankAccountId: ids.bank, txnDate: '2026-07-01', method: 'check',
      bills: [{ billId: crypto.randomUUID(), amount: '5.005' }],
    }), 'bills.0.amount');
  });

  it('schemas of the other posting families carry the rule', () => {
    const issue = (schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: Array<{ path: Array<string | number>; params?: { code?: string } }> } } }, body: unknown) => {
      const r = schema.safeParse(body);
      expect(r.success).toBe(false);
      const sub = r.error!.issues.find((i) => i.params?.code === 'AMOUNT_SUBCENT');
      expect(sub, JSON.stringify(r.error!.issues)).toBeDefined();
      return sub!.path.join('.');
    };
    const s = shared as unknown as Record<string, any>;
    expect(issue(createCustomerRefundSchema, { amount: '1.001' })).toBe('amount');
    expect(issue(createJournalEntrySchema,
      { txnDate: '2026-07-01', lines: [{ accountId: crypto.randomUUID(), debit: '1.001' }, { accountId: crypto.randomUUID(), credit: '1.001' }] }))
      .toBe('lines.0.debit');
    // A recurring template's amounts post when it runs.
    expect(issue(s['transferTemplateDraftSchema'], { fromAccountId: crypto.randomUUID(), toAccountId: crypto.randomUUID(), amount: '2.225' })).toBe('amount');
    expect(issue(s['itemOpeningSchema'], { quantity: '1', value: '3.333', asOf: '2026-07-01' })).toBe('value');
    expect(issue(s['createContactSchema'], { contactType: 'vendor', displayName: 'X', openingBalance: '5.555' })).toBe('openingBalance');
    // Not refused: whole cents with trailing zeros, and the fields that keep 4 places.
    expect(createDepositSchema.safeParse({ txnDate: '2026-07-01', depositToAccountId: crypto.randomUUID(), lines: [{ accountId: crypto.randomUUID(), amount: '10.5000' }] }).success).toBe(true);
    expect(writeCheckSchema.shape.amount.safeParse('10.50').success).toBe(true);
    expect(createBillSchema.safeParse({ contactId: crypto.randomUUID(), txnDate: '2026-07-01',
      lines: [{ accountId: crypto.randomUUID(), amount: '3.33', quantity: '0.333', unitPrice: '9.9999' }] }).success).toBe(true);
    expect(payBillsSchema).toBeDefined();
    expect(createTransferSchema.safeParse({ txnDate: '2026-07-01', fromAccountId: crypto.randomUUID(), toAccountId: crypto.randomUUID(), amount: '10' }).success).toBe(true);
    expect(createExpenseSchema.safeParse({ txnDate: '2026-07-01', payFromAccountId: crypto.randomUUID(), amount: '1.005' }).success).toBe(false);
  });
});

describe('the posting choke point (U-303)', () => {
  type Ledger = typeof import('../services/ledger.service.js');
  let ledger: Ledger;
  beforeAll(async () => { ledger = await import('../services/ledger.service.js'); });

  const pair = (dr: string, cr: string, amount: string) => [
    { accountId: dr, debit: amount, credit: '0' }, { accountId: cr, debit: '0', credit: amount },
  ];
  // Every family's service posts through postTransaction (or bill payments' own writer, below).
  it.each([
    ['journal_entry', () => pair(ids.expense, ids.bank, '10.005')],
    ['bill', () => pair(ids.expense, ids.ap, '10.005')],
    ['expense', () => pair(ids.expense, ids.bank, '0.0001')],
    ['invoice', () => pair(ids.ar, ids.revenue, '99.999')],
    ['customer_payment', () => pair(ids.bank, ids.ar, '1.001')],
    ['deposit', () => pair(ids.bank, ids.revenue, '7.777')],
    ['transfer', () => pair(ids.bank2, ids.bank, '5e-3')],
    ['credit_memo', () => pair(ids.revenue, ids.ar, '3.3333')],
    ['cash_sale', () => pair(ids.bank, ids.revenue, '2.505')],
    ['daily_sales', () => pair(ids.bank, ids.revenue, '100.001')],
    ['vendor_credit', () => pair(ids.ap, ids.expense, '4.004')],
    ['aje', () => pair(ids.expense, ids.equity, '0.009')],
  ])('%s: a sub-cent line is 400 AMOUNT_SUBCENT and nothing is written', async (txnType, lines) => {
    const before = await q<{ n: string }>('SELECT count(*)::text AS n FROM transactions WHERE tenant_id = $1', [tenantId]);
    const err = await ledger.postTransaction(tenantId, { txnType: txnType as never, txnDate: '2026-07-02', lines: lines() as never }, ownerId, companyId)
      .then(() => null, (e: unknown) => e as { statusCode: number; code: string; details: { field: string } });
    expect(err).toMatchObject({ statusCode: 400, code: 'AMOUNT_SUBCENT' });
    expect(err!.details.field).toMatch(/^lines\.0\.debit$/);
    const after = await q<{ n: string }>('SELECT count(*)::text AS n FROM transactions WHERE tenant_id = $1', [tenantId]);
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it('a sub-cent document amount (total) is refused too', async () => {
    await expect(ledger.postTransaction(tenantId, { txnType: 'bill', txnDate: '2026-07-02', contactId: ids.vendor, total: '10.0050',
      lines: pair(ids.expense, ids.ap, '10.00') as never } as never, ownerId, companyId)).rejects.toMatchObject({ code: 'AMOUNT_SUBCENT', details: { field: 'total' } });
  });

  it('services called without the request schema still refuse (bill, bill payment, update)', async () => {
    const billService = await import('../services/bill.service.js');
    await expect(billService.createBill(tenantId, { contactId: ids.vendor, txnDate: '2026-07-02', lines: [{ accountId: ids.expense, amount: '10.005' }] } as never, ownerId, companyId))
      .rejects.toMatchObject({ code: 'AMOUNT_SUBCENT' });
    const b1 = await billService.createBill(tenantId, { contactId: ids.vendor, txnDate: '2026-07-02', lines: [{ accountId: ids.expense, amount: '1.00' }] } as never, ownerId, companyId);
    const b2 = await billService.createBill(tenantId, { contactId: ids.vendor, txnDate: '2026-07-02', lines: [{ accountId: ids.expense, amount: '1.00' }] } as never, ownerId, companyId);
    const pay = await import('../services/bill-payment.service.js');
    // Two half cents add up to a whole cent; each application is still refused.
    await expect(pay.payBills(tenantId, { bankAccountId: ids.bank, txnDate: '2026-07-03', method: 'check', printLater: true,
      bills: [{ billId: b1.id, amount: '0.005' }, { billId: b2.id, amount: '0.005' }] } as never, ownerId, companyId))
      .rejects.toMatchObject({ code: 'AMOUNT_SUBCENT', details: { field: 'bills.0.amount' } });
    const je = await ledger.postTransaction(tenantId, { txnType: 'journal_entry', txnDate: '2026-07-02', lines: pair(ids.expense, ids.bank, '4.00') as never }, ownerId, companyId);
    await expect(ledger.updateTransaction(tenantId, je.id, { txnType: 'journal_entry', txnDate: '2026-07-02', lines: pair(ids.expense, ids.bank, '4.001') as never }, ownerId, companyId))
      .rejects.toMatchObject({ code: 'AMOUNT_SUBCENT', details: { field: 'lines.0.debit' } });
  });
});

describe('accepted forms and computed amounts (U-303)', () => {
  it.each([['10', '10.0000'], ['10.5', '10.5000'], ['10.50', '10.5000'], ['10.5000', '10.5000']])(
    'a journal entry of %s is stored as %s', async (amount, stored) => {
      const r = await call('POST', '/api/v1/transactions', { txnType: 'journal_entry', txnDate: '2026-07-04', lines: [
        { accountId: ids.expense, debit: amount, credit: '0' }, { accountId: ids.bank, debit: '0', credit: amount }] });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      const id = (r.json['transaction'] ?? r.json)['id'] as string;
      const lines = await q<{ debit: string; credit: string }>('SELECT debit::text, credit::text FROM journal_lines WHERE transaction_id = $1 ORDER BY line_order', [id]);
      expect(lines.map((l) => [l.debit, l.credit])).toEqual([[stored, '0.0000'], ['0.0000', stored]]);
    });

  it('an invoice line of 0.333 x 9.99 posts whole cents and the total is the sum of its lines', async () => {
    const r = await call('POST', '/api/v1/invoices', { txnDate: '2026-07-05', contactId: ids.customer, lines: [
      { accountId: ids.revenue, quantity: '0.333', unitPrice: '9.99', isTaxable: true, taxRate: '0.0825' },
      { accountId: ids.revenue, quantity: '1', unitPrice: '0.01', isTaxable: true, taxRate: '0.0825' },
    ] });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const id = (r.json['invoice'] ?? r.json)['id'] as string;
    const lines = await q<{ account_id: string; debit: string; credit: string; tax_amount: string }>(
      'SELECT account_id, debit::text, credit::text, tax_amount::text FROM journal_lines WHERE transaction_id = $1', [id]);
    for (const l of lines) {
      expect(hasSubCent(l.debit) || hasSubCent(l.credit) || hasSubCent(l.tax_amount)).toBe(false);
    }
    const revenue = lines.filter((l) => l.account_id === ids.revenue).map((l) => l.credit);
    expect(revenue).toEqual(['3.3300', '0.0100']); // round2(0.333 x 9.99 = 3.32667)
    const [t] = await q<{ total: string; dr: string; cr: string }>(`SELECT t.total::text,
      (SELECT sum(debit)::text FROM journal_lines WHERE transaction_id = t.id) AS dr,
      (SELECT sum(credit)::text FROM journal_lines WHERE transaction_id = t.id) AS cr FROM transactions t WHERE t.id = $1`, [id]);
    expect(hasSubCent(t!.total)).toBe(false);
    expect(t!.dr).toBe(t!.cr);
    expect(lines.filter((l) => l.account_id === ids.ar).map((l) => l.debit)).toEqual([t!.total]);
  });

  it('a percent split of an odd amount sums exactly', async () => {
    const { computeSplitLines } = await import('../services/bank-feed-splits.js');
    const lines = computeSplitLines('-100.01', { kind: 'percentage', splits: [
      { accountId: ids.expense, percent: '33.334' }, { accountId: ids.expense, percent: '33.333' }, { accountId: ids.expense, percent: '33.333' },
    ] });
    expect(lines.map((l) => l.amount.toFixed(2))).toEqual(['33.34', '33.34', '33.33']); // largest remainder
    expect(lines.reduce((s, l) => s.plus(l.amount), lines[0]!.amount.minus(lines[0]!.amount)).toFixed(4)).toBe('100.0100');
  });
});

describe('stored sub-cent rows: Verify Data finds them, nothing changes (U-303)', () => {
  it('SUBCENT_AMOUNT lists the seeded entry; amounts unchanged; a void clears it', async () => {
    const ledger = await import('../services/ledger.service.js');
    const je = await ledger.postTransaction(tenantId, { txnType: 'journal_entry', txnDate: '2026-07-06', lines: [
      { accountId: ids.expense, debit: '10.00', credit: '0' }, { accountId: ids.bank, debit: '0', credit: '10.00' }] as never }, ownerId, companyId);
    // A row written before U-303 (seeded directly, as old data would be).
    await q(`UPDATE journal_lines SET debit = CASE WHEN debit > 0 THEN 10.005 ELSE 0 END, credit = CASE WHEN credit > 0 THEN 10.005 ELSE 0 END
      WHERE transaction_id = $1`, [je.id]);
    await q(`UPDATE transactions SET total = 10.005 WHERE id = $1`, [je.id]);
    await q(`UPDATE accounts a SET balance = COALESCE((SELECT sum(jl.debit - jl.credit) FROM journal_lines jl JOIN transactions t ON t.id = jl.transaction_id
      WHERE jl.account_id = a.id AND t.status = 'posted'), 0) WHERE a.id IN ($1, $2)`, [ids.expense, ids.bank]);
    const snapshot = async () => q<{ d: string; c: string }>('SELECT debit::text AS d, credit::text AS c FROM journal_lines WHERE transaction_id = $1 ORDER BY line_order', [je.id]);
    const before = await snapshot();

    const r = await call('POST', '/api/v1/integrity/checks', { level: 'full' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const sub = r.json['checks'].find((c: { code: string }) => c.code === 'SUBCENT_AMOUNT');
    expect(sub).toMatchObject({ status: 'found', found: 2 });
    const findings = (r.json['findings'] as Array<{ code: string; detail: { table: string; columns: string[]; description: string } }>).filter((f) => f.code === 'SUBCENT_AMOUNT');
    expect(findings.map((f) => [f.detail.table, f.detail.columns])).toEqual([
      ['journal_lines', ['credit', 'debit']], ['transactions', ['total']],
    ]);
    expect(findings[0]).toMatchObject({ severity: 'warning', fix: null, subject: { type: 'transaction', id: je.id } });
    expect(findings[0]!.detail.description).toMatch(/fraction of a cent/);
    expect(await snapshot()).toEqual(before);
    expect(before).toEqual([{ d: '10.0050', c: '0.0000' }, { d: '0.0000', c: '10.0050' }]);

    // The legacy entry can still be voided (the void copies stored lines), and then it is no longer reported.
    const v = await call('POST', `/api/v1/transactions/${je.id}/void`, { reason: 'half cent' });
    expect(v.status, JSON.stringify(v.json)).toBe(200);
    const again = await call('POST', '/api/v1/integrity/checks', { level: 'full' });
    expect(again.json['checks'].find((c: { code: string }) => c.code === 'SUBCENT_AMOUNT')).toMatchObject({ status: 'ok', found: 0 });
  });
});

// Server mode (MyBooks Online): an amount that is already stored may be kept
// (services/stored-subcent.ts). This file runs in desktop mode, so the server
// rule is switched on for these cases only.
describe('server mode keeps stored sub-cent amounts; new ones stay refused', () => {
  type Sub = typeof import('../services/stored-subcent.js');
  let sub: Sub;
  beforeAll(async () => { sub = await import('../services/stored-subcent.js'); });
  const serverRule = async <T>(fn: () => Promise<T>): Promise<T> => {
    sub._setKeepsStoredSubCentForTests(true);
    try { return await fn(); } finally { sub._setKeepsStoredSubCentForTests(null); }
  };
  const linesOf = (id: string) => q<{ a: string; d: string; c: string }>(
    'SELECT account_id AS a, debit::text AS d, credit::text AS c FROM journal_lines WHERE transaction_id = $1 AND is_void_reversal = false ORDER BY line_order', [id]);
  const rebalance = () => q(`UPDATE accounts a SET balance = COALESCE((SELECT sum(jl.debit - jl.credit) FROM journal_lines jl JOIN transactions t ON t.id = jl.transaction_id
    WHERE jl.account_id = a.id AND t.status = 'posted'), 0) WHERE a.tenant_id = $1`, [tenantId]);

  /** A journal entry written before U-303: 10.005 on each side (seeded directly, as old data would be). */
  async function legacyEntry(): Promise<string> {
    const ledger = await import('../services/ledger.service.js');
    const je = await ledger.postTransaction(tenantId, { txnType: 'journal_entry', txnDate: '2026-07-08', lines: [
      { accountId: ids.expense, debit: '10.00', credit: '0' }, { accountId: ids.equity, debit: '0', credit: '10.00' }] as never }, ownerId, companyId);
    await q(`UPDATE journal_lines SET debit = CASE WHEN debit > 0 THEN 10.005 ELSE 0 END, credit = CASE WHEN credit > 0 THEN 10.005 ELSE 0 END
      WHERE transaction_id = $1`, [je.id]);
    await q('UPDATE transactions SET total = 10.005 WHERE id = $1', [je.id]);
    await rebalance();
    return je.id;
  }
  const entryBody = (debit: string, credit: string, memo: string, extra: Array<Record<string, string>> = []) => ({
    txnType: 'journal_entry', txnDate: '2026-07-08', memo,
    lines: [{ accountId: ids.expense, debit, credit: '0', description: memo }, { accountId: ids.equity, debit: '0', credit }, ...extra],
  });
  const balances = () => q<{ id: string; b: string }>('SELECT id, balance::text AS b FROM accounts WHERE id IN ($1, $2) ORDER BY id', [ids.expense, ids.equity]);

  it('desktop mode: the stored lines sent back unchanged are still 400 AMOUNT_SUBCENT', async () => {
    const id = await legacyEntry();
    const r = await call('PUT', `/api/v1/transactions/${id}`, entryBody('10.005', '10.005', 'memo only'));
    expect([r.status, r.json['error']?.code]).toEqual([400, 'AMOUNT_SUBCENT']);
    const d = await call('POST', `/api/v1/transactions/${id}/duplicate`, {});
    expect([d.status, d.json['error']?.code]).toEqual([400, 'AMOUNT_SUBCENT']);
  });

  it('an edit that keeps the stored amounts saves (memo and description change); balances do not move', async () => {
    const id = await legacyEntry();
    const before = await balances();
    const r = await serverRule(() => call('PUT', `/api/v1/transactions/${id}`, entryBody('10.005', '10.0050', 'memo changed')));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await linesOf(id)).map((l) => [l.d, l.c])).toEqual([['10.0050', '0.0000'], ['0.0000', '10.0050']]);
    expect((await q<{ memo: string; total: string }>('SELECT memo, total::text AS total FROM transactions WHERE id = $1', [id]))[0])
      .toMatchObject({ memo: 'memo changed' });
    expect(await balances()).toEqual(before);
  });

  it('a changed or added sub-cent amount is refused, also beside kept ones', async () => {
    const id = await legacyEntry();
    await serverRule(async () => {
      const changed = await call('PUT', `/api/v1/transactions/${id}`, entryBody('10.006', '10.006', 'x'));
      expect([changed.status, changed.json['error']?.code, changed.json['error']?.details?.field]).toEqual([400, 'AMOUNT_SUBCENT', 'lines.0.debit']);
      // One stored line covers one submitted line: a second copy of it is a new amount.
      const twice = await call('PUT', `/api/v1/transactions/${id}`, entryBody('10.005', '10.005', 'x', [
        { accountId: ids.expense, debit: '10.005', credit: '0' }, { accountId: ids.equity, debit: '0', credit: '10.005' },
      ]));
      expect([twice.status, twice.json['error']?.code, twice.json['error']?.details?.field]).toEqual([400, 'AMOUNT_SUBCENT', 'lines.2.debit']);
      // The same amount on another account is not the stored line.
      const moved = await call('PUT', `/api/v1/transactions/${id}`, {
        txnType: 'journal_entry', txnDate: '2026-07-08',
        lines: [{ accountId: ids.revenue, debit: '10.005', credit: '0' }, { accountId: ids.equity, debit: '0', credit: '10.005' }],
      });
      expect([moved.status, moved.json['error']?.code, moved.json['error']?.details?.field]).toEqual([400, 'AMOUNT_SUBCENT', 'lines.0.debit']);
      // A new document is never an edit.
      const fresh = await call('POST', '/api/v1/transactions', entryBody('10.005', '10.005', 'new'));
      expect([fresh.status, fresh.json['error']?.code]).toEqual([400, 'AMOUNT_SUBCENT']);
    });
    expect((await linesOf(id)).map((l) => [l.d, l.c])).toEqual([['10.0050', '0.0000'], ['0.0000', '10.0050']]);
  });

  it('kept lines stay while whole-cent lines are added around them', async () => {
    const id = await legacyEntry();
    const r = await serverRule(() => call('PUT', `/api/v1/transactions/${id}`, entryBody('10.005', '10.005', 'more', [
      { accountId: ids.expense, debit: '2.50', credit: '0' }, { accountId: ids.equity, debit: '0', credit: '2.50' },
    ])));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await linesOf(id)).map((l) => l.d).sort()).toEqual(['0.0000', '0.0000', '10.0050', '2.5000']);
  });

  it('Duplicate copies the stored amounts', async () => {
    const id = await legacyEntry();
    const d = await serverRule(() => call('POST', `/api/v1/transactions/${id}/duplicate`, {}));
    expect(d.status, JSON.stringify(d.json)).toBe(201);
    expect((await linesOf(d.json['transaction'].id)).map((l) => [l.d, l.c])).toEqual([['10.0050', '0.0000'], ['0.0000', '10.0050']]);
  });

  it('a legacy bill is edited with its line amount kept; a changed sub-cent amount is refused', async () => {
    const billService = await import('../services/bill.service.js');
    const bill = await billService.createBill(tenantId, { contactId: ids.vendor, txnDate: '2026-07-08', lines: [{ accountId: ids.expense, amount: '10.00' }] } as never, ownerId, companyId);
    await q(`UPDATE journal_lines SET debit = CASE WHEN debit > 0 THEN 10.005 ELSE 0 END, credit = CASE WHEN credit > 0 THEN 10.005 ELSE 0 END
      WHERE transaction_id = $1`, [bill.id]);
    await q('UPDATE transactions SET total = 10.005, subtotal = 10.005, balance_due = 10.005 WHERE id = $1', [bill.id]);
    await rebalance();
    const body = (amount: string, memo: string) => ({ contactId: ids.vendor, txnDate: '2026-07-08', memo, lines: [{ accountId: ids.expense, amount, description: memo }] });
    await serverRule(async () => {
      const kept = await call('PUT', `/api/v1/bills/${bill.id}`, body('10.005', 'memo changed'));
      expect(kept.status, JSON.stringify(kept.json)).toBe(200);
      const changed = await call('PUT', `/api/v1/bills/${bill.id}`, body('10.007', 'x'));
      expect([changed.status, changed.json['error']?.code]).toEqual([400, 'AMOUNT_SUBCENT']);
    });
    expect((await linesOf(bill.id)).map((l) => [l.d, l.c]).sort()).toEqual([['0.0000', '10.0050'], ['10.0050', '0.0000']]);
    expect((await q<{ t: string; b: string }>('SELECT total::text AS t, balance_due::text AS b FROM transactions WHERE id = $1', [bill.id]))[0])
      .toEqual({ t: '10.0050', b: '10.0050' });
    const desktop = await call('PUT', `/api/v1/bills/${bill.id}`, body('10.005', 'again'));
    expect([desktop.status, desktop.json['error']?.code]).toEqual([400, 'AMOUNT_SUBCENT']);
  });

  /** A bill written before U-303: 100.005, open in full (seeded directly, as old data would be). */
  async function legacyBill(): Promise<string> {
    const billService = await import('../services/bill.service.js');
    const bill = await billService.createBill(tenantId, { contactId: ids.vendor, txnDate: '2026-07-08', lines: [{ accountId: ids.expense, amount: '100.00' }] } as never, ownerId, companyId);
    await q(`UPDATE journal_lines SET debit = CASE WHEN debit > 0 THEN 100.005 ELSE 0 END, credit = CASE WHEN credit > 0 THEN 100.005 ELSE 0 END
      WHERE transaction_id = $1`, [bill.id]);
    await q('UPDATE transactions SET total = 100.005, subtotal = 100.005, balance_due = 100.005 WHERE id = $1', [bill.id]);
    await rebalance();
    return bill.id;
  }
  const billState = async (id: string) => (await q<{ b: string; s: string }>(
    'SELECT balance_due::text AS b, bill_status AS s FROM transactions WHERE id = $1', [id]))[0]!;
  const pay = (billId: string, amount: string, extra: Record<string, unknown> = {}) => call('POST', '/api/v1/bill-payments', {
    bankAccountId: ids.bank, txnDate: '2026-07-20', method: 'ach', printLater: false, bills: [{ billId, amount }], ...extra,
  });
  const unbalanced = async () => (await q<{ n: number }>(`SELECT count(*)::int AS n FROM (SELECT transaction_id FROM journal_lines jl
    JOIN transactions t ON t.id = jl.transaction_id WHERE t.tenant_id = $1 GROUP BY transaction_id HAVING sum(debit) <> sum(credit)) x`, [tenantId]))[0]!.n;

  it('paying a legacy sub-cent bill: the last fraction is written off to the discount account and the bill closes', async () => {
    const billId = await legacyBill();
    await serverRule(async () => {
      // A partial payment leaves more than a cent: nothing is written off.
      const part = await pay(billId, '50.00');
      expect(part.status, JSON.stringify(part.json)).toBe(201);
      expect((await billState(billId)).b).toBe('50.0050');

      // The rest in whole cents leaves 0.005: it needs an account to go to.
      const noAccount = await pay(billId, '50.00');
      expect([noAccount.status, noAccount.json['error']?.code]).toEqual([400, 'DISCOUNT_ACCOUNT_REQUIRED']);
      expect(String(noAccount.json['error']?.message)).toMatch(/fraction of a cent/);

      const rest = await pay(billId, '50.00', { discountAccountId: ids.revenue });
      expect(rest.status, JSON.stringify(rest.json)).toBe(201);
      const payment = rest.json['payments'][0] as { id: string; netPayment: string; discountTotal: string };
      expect([payment.netPayment, payment.discountTotal]).toEqual(['50.0000', '0.0050']);
      expect(await billState(billId)).toEqual({ b: '0.0000', s: 'paid' });

      // The bank line is whole cents; only the write-off pair carries the fraction.
      const lines = await linesOf(payment.id);
      expect(lines.find((l) => l.a === ids.bank)).toMatchObject({ d: '0.0000', c: '50.0000' });
      expect(lines.filter((l) => l.a === ids.revenue).map((l) => [l.d, l.c])).toEqual([['0.0000', '0.0050']]);
      expect(await unbalanced()).toBe(0);

      // Paying a cent more than the stored balance is still refused.
      const voided = await call('POST', `/api/v1/bill-payments/${payment.id}/void`, { reason: 'test' });
      expect(voided.status, JSON.stringify(voided.json)).toBe(200);
      expect((await billState(billId)).b).toBe('50.0050');
      const over = await pay(billId, '50.01', { discountAccountId: ids.revenue });
      expect(over.status).toBe(400);
      expect(await unbalanced()).toBe(0);
    });
  });

  it('desktop mode: no write-off; the fraction stays open on the bill', async () => {
    const billId = await legacyBill();
    const r = await pay(billId, '100.00', { discountAccountId: ids.revenue });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect((r.json['payments'][0] as { discountTotal: string }).discountTotal).toBe('0.0000');
    expect((await billState(billId)).b).toBe('0.0050');
  });
});
