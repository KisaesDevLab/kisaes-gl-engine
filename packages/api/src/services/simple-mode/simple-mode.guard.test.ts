// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-344 (simple-mode-policy-v1): the host's policy on a Simple Mode company.
// With nothing registered nothing is refused. With MyBooks's policy a
// business user's blocked write is 403 SIMPLE_MODE_RESTRICTED (journal
// entry, invoice, a deposit of Payments Clearing, a void of a stored journal
// entry), money in / money out still posts, firm staff and super admins are
// exempt, reports outside the list are refused, GET /company says who is
// restricted, edits 'allow' lets a void through, and MCP calls are judged
// as the person behind them.

import 'express-async-errors';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import express from 'express';
import http from 'http';
import crypto from 'crypto';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, inArray } from 'drizzle-orm';
import { MYBOOKS_SIMPLE_MODE_POLICY, SIMPLE_MODE_RESTRICTED } from '@kis-books/shared';
import { db } from '../../db/index.js';
import {
  tenants, users, userTenantAccess, sessions, companies, accounts, auditLog, transactions, journalLines, depositLines,
  idempotencyKeys, userPermissions, apiKeys, firms, firmUsers, tenantFirmAssignments, contacts,
} from '../../db/schema/index.js';
import { transactionsRouter } from '../../routes/transactions.routes.js';
import { invoicesRouter } from '../../routes/invoices.routes.js';
import { reportsRouter } from '../../routes/reports.routes.js';
import { companyRouter } from '../../routes/company.routes.js';
import { errorHandler } from '../../middleware/error-handler.js';
import * as authService from '../auth.service.js';
import { DESKTOP_CAPABILITIES } from '../../desktop/capabilities.js';
import { registerSimpleModePolicy, _resetSimpleModePolicyForTests } from './policy.js';
import { callerIsExempt, refuseSimpleModeMcpCall } from './guard.js';
import { SIMPLE_MODE_DOORS } from './routes.js';
import { authenticate } from '../../middleware/auth.js';

let server: Server | null = null;
let port = 0;
const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);

interface Res { status: number; json: any; raw: string }

function send(method: string, pathname: string, token: string, body?: unknown, apiKey?: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...(apiKey ? { 'x-api-key': apiKey } : { Authorization: `Bearer ${token}` }),
        'X-Company-Id': s.companyId,
        'Idempotency-Key': crypto.randomUUID(),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (ch) => chunks.push(ch));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = raw; }
        resolve({ status: res.statusCode ?? 0, json, raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

interface Setup {
  tenantId: string; companyId: string; firmId: string;
  owner: { id: string; token: string }; firm: { id: string; token: string }; admin: { id: string; token: string };
  bank: string; clearing: string; expense: string; income: string;
}
let s: Setup;
let createdFirm = false;

async function member(role: 'accountant' | 'bookkeeper', superAdmin = false) {
  const [u] = await db.insert(users).values({
    tenantId: s.tenantId, email: `sm-${role}-${suffix()}@example.com`, passwordHash: 'x', displayName: role, role,
    ...(superAdmin ? { isSuperAdmin: true } : {}),
  }).returning();
  await db.insert(userTenantAccess).values({ userId: u!.id, tenantId: s.tenantId, role });
  const token = (await authService.issueSession({ userId: u!.id, tenantId: s.tenantId, role, email: u!.email, isSuperAdmin: superAdmin } as never)).accessToken;
  return { id: u!.id, token };
}

async function accountBy(where: { systemTag?: string; accountType?: string }): Promise<string> {
  const rows = await db.select({ id: accounts.id, tag: accounts.systemTag, type: accounts.accountType }).from(accounts)
    .where(eq(accounts.tenantId, s.tenantId));
  const hit = rows.find((r) => (where.systemTag ? r.tag === where.systemTag : r.type === where.accountType && !r.tag));
  return hit!.id;
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/transactions', transactionsRouter);
  app.use('/api/v1/invoices', invoicesRouter);
  app.use('/api/v1/reports', reportsRouter);
  app.use('/api/v1/company', companyRouter);
  // Every other door: only the guard in authenticate stands in front of it.
  app.use(authenticate, (_req, res) => { res.json({ reached: true }); });
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
  const reg = await authService.register({
    email: `u344-${suffix()}@example.com`, password: 'password123', displayName: 'Owner', companyName: 'Cash Only Lawn Care',
  });
  const tenantId = reg.user.tenantId;
  const [co] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  // register() may already assign the tenant to a firm; use it, else assign one.
  const [assigned] = await db.select({ firmId: tenantFirmAssignments.firmId }).from(tenantFirmAssignments)
    .where(and(eq(tenantFirmAssignments.tenantId, tenantId), eq(tenantFirmAssignments.isActive, true))).limit(1);
  let firmId = assigned?.firmId;
  if (!firmId) {
    const [f] = await db.insert(firms).values({ name: 'SM Firm', slug: `sm-firm-${suffix()}` }).returning();
    firmId = f!.id;
    createdFirm = true;
    await db.insert(tenantFirmAssignments).values({ tenantId, firmId });
  }
  s = {
    tenantId, companyId: co!.id, firmId,
    owner: { id: reg.user.id, token: reg.tokens.accessToken },
    firm: { id: '', token: '' }, admin: { id: '', token: '' },
    bank: '', clearing: '', expense: '', income: '',
  };
  s.firm = await member('accountant');
  await db.insert(firmUsers).values({ firmId, userId: s.firm.id, firmRole: 'firm_staff' });
  s.admin = await member('accountant', true);
  s.bank = await accountBy({ systemTag: 'cash_on_hand' });
  s.clearing = await accountBy({ systemTag: 'payments_clearing' });
  s.expense = await accountBy({ accountType: 'expense' });
  s.income = await accountBy({ accountType: 'revenue' });
  await db.update(companies).set({ simpleMode: true }).where(eq(companies.id, s.companyId));
}, 120_000);

afterEach(() => _resetSimpleModePolicyForTests());

afterAll(async () => {
  _resetSimpleModePolicyForTests();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (!s?.tenantId) return;
  const tid = s.tenantId;
  const txnIds = (await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.tenantId, tid))).map((r) => r.id);
  if (txnIds.length) await db.delete(depositLines).where(inArray(depositLines.depositId, txnIds));
  await db.delete(idempotencyKeys).where(eq(idempotencyKeys.tenantId, tid));
  await db.delete(apiKeys).where(eq(apiKeys.tenantId, tid));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tid));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tid));
  await db.delete(transactions).where(eq(transactions.tenantId, tid));
  await db.delete(contacts).where(eq(contacts.tenantId, tid));
  await db.delete(accounts).where(eq(accounts.tenantId, tid));
  await db.delete(firmUsers).where(and(eq(firmUsers.firmId, s.firmId), eq(firmUsers.userId, s.firm.id)));
  await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, tid));
  if (createdFirm) await db.delete(firms).where(eq(firms.id, s.firmId));
  const staff = await db.select({ id: users.id }).from(users).where(eq(users.tenantId, tid));
  if (staff.length) await db.delete(sessions).where(inArray(sessions.userId, staff.map((u) => u.id)));
  await db.delete(companies).where(eq(companies.tenantId, tid));
  await db.delete(userPermissions).where(eq(userPermissions.tenantId, tid));
  await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tid));
  await db.delete(users).where(eq(users.tenantId, tid));
  await db.delete(tenants).where(eq(tenants.id, tid));
});

const je = () => ({
  txnType: 'journal_entry', txnDate: '2026-06-01', memo: 'SM test',
  lines: [{ accountId: s.expense, debit: '10.00', credit: '0' }, { accountId: s.bank, debit: '0', credit: '10.00' }],
});
const expense = () => ({ txnType: 'expense', txnDate: '2026-06-02', payFromAccountId: s.bank, lines: [{ expenseAccountId: s.expense, amount: '12.00' }] });
const deposit = (from: string) => ({ txnType: 'deposit', txnDate: '2026-06-03', depositToAccountId: s.bank, lines: [{ accountId: from, amount: '30.00' }] });
const refused = (r: Res) => {
  expect(r.status, r.raw).toBe(403);
  expect(r.json?.error?.code ?? r.json?.code, r.raw).toBe(SIMPLE_MODE_RESTRICTED);
};
const ok = (r: Res) => expect(r.status, r.raw).toBeLessThan(300);

describe('U-344: simple-mode-policy-v1', () => {
  it('is advertised as a capability', () => {
    expect(DESKTOP_CAPABILITIES).toContain('simple-mode-policy-v1');
  });

  it('nothing registered: nothing is refused, even on a Simple Mode company', async () => {
    ok(await send('POST', '/api/v1/transactions', s.owner.token, je()));
    ok(await send('GET', '/api/v1/reports/ar-aging-summary?as_of_date=2026-06-30', s.owner.token));
  });

  it('MyBooks policy: a business user may post money in / money out but no journal entry, invoice or Bank Deposit', async () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    refused(await send('POST', '/api/v1/transactions', s.owner.token, je()));
    ok(await send('POST', '/api/v1/transactions', s.owner.token, expense()));
    ok(await send('POST', '/api/v1/transactions', s.owner.token, deposit(s.income)));
    refused(await send('POST', '/api/v1/transactions', s.owner.token, deposit(s.clearing)));
    refused(await send('POST', '/api/v1/invoices', s.owner.token, { customerId: crypto.randomUUID(), txnDate: '2026-06-01', lines: [] }));
  });

  it('firm staff of the company\'s firm and super admins are exempt; Simple Mode off restricts nobody', async () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    ok(await send('POST', '/api/v1/transactions', s.firm.token, je()));
    ok(await send('POST', '/api/v1/transactions', s.admin.token, je()));
    await db.update(companies).set({ simpleMode: false }).where(eq(companies.id, s.companyId));
    try {
      ok(await send('POST', '/api/v1/transactions', s.owner.token, je()));
    } finally {
      await db.update(companies).set({ simpleMode: true }).where(eq(companies.id, s.companyId));
    }
  });

  it('a stored journal entry is read-only for a business user (edits block) and voidable under edits allow', async () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    const made = await send('POST', '/api/v1/transactions', s.firm.token, je());
    ok(made);
    const id = (made.json.transaction ?? made.json).id as string;
    ok(await send('GET', `/api/v1/transactions/${id}`, s.owner.token));
    refused(await send('POST', `/api/v1/transactions/${id}/void`, s.owner.token, { reason: 'x' }));
    refused(await send('POST', `/api/v1/transactions/${id}/duplicate`, s.owner.token, {}));
    registerSimpleModePolicy({ ...MYBOOKS_SIMPLE_MODE_POLICY, edits: 'allow' });
    refused(await send('POST', `/api/v1/transactions/${id}/duplicate`, s.owner.token, {}));
    ok(await send('POST', `/api/v1/transactions/${id}/void`, s.owner.token, { reason: 'x' }));
  });

  it('edits allow still refuses turning a stored entry into a blocked type', async () => {
    registerSimpleModePolicy({ ...MYBOOKS_SIMPLE_MODE_POLICY, edits: 'allow' });
    const made = await send('POST', '/api/v1/transactions', s.owner.token, expense());
    ok(made);
    const id = (made.json.transaction ?? made.json).id as string;
    refused(await send('PUT', `/api/v1/transactions/${id}`, s.owner.token, je()));
    ok(await send('PUT', `/api/v1/transactions/${id}`, s.owner.token, { ...expense(), memo: 'edited' }));
  });

  it('every fixed-kind door: a business user is refused, firm staff reach the route', async () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    const fixed = SIMPLE_MODE_DOORS.filter((d) => !d[2].includes('-') && d[2] !== 'template' && !d[0].includes('**')
      && !/^[A-Z]+ \/api\/v1\/(transactions|invoices|reports|company)(\/|$)/.test(d[0]));
    expect(fixed.length).toBeGreaterThan(100);
    const id = crypto.randomUUID();
    for (const [pattern] of fixed) {
      const [method, tpl] = pattern.split(' ') as [string, string];
      const path = tpl.replace(/\{\*\}/g, id);
      refused(await send(method, path, s.owner.token, {}));
      const r = await send(method, path, s.firm.token, {});
      expect(r.json?.error?.code ?? r.json?.code, `${pattern} firm`).not.toBe(SIMPLE_MODE_RESTRICTED);
    }
  }, 120_000);

  it('v2 with a session, feed lines posted to Payments Clearing or matched, and bulk-update of a journal entry are refused', async () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    refused(await send('POST', '/api/v2/transactions', s.owner.token, je()));
    const feedId = crypto.randomUUID();
    refused(await send('PUT', `/api/v1/banking/feed/${feedId}/categorize`, s.owner.token, { accountId: s.clearing }));
    refused(await send('PUT', `/api/v2/banking/feed/${feedId}/categorize`, s.owner.token, { splits: [{ accountId: s.clearing, amount: '5' }] }));
    refused(await send('POST', '/api/v1/banking/feed/bulk-approve', s.owner.token, { feedItemIds: [feedId], items: [{ id: feedId, matchTransactionId: crypto.randomUUID() }] }));
    const cat = await send('PUT', `/api/v1/banking/feed/${feedId}/categorize`, s.owner.token, { accountId: s.expense });
    expect(cat.json?.error?.code ?? cat.json?.code, cat.raw).not.toBe(SIMPLE_MODE_RESTRICTED);
    const madeJe = await send('POST', '/api/v1/transactions', s.firm.token, je());
    const madeExp = await send('POST', '/api/v1/transactions', s.owner.token, expense());
    ok(madeJe); ok(madeExp);
    const jeId = (madeJe.json.transaction ?? madeJe.json).id as string;
    const expId = (madeExp.json.transaction ?? madeExp.json).id as string;
    refused(await send('POST', '/api/v1/transactions/bulk-update', s.owner.token, { txnIds: [expId, jeId], memo: 'x' }));
    const bulk = await send('POST', '/api/v1/transactions/bulk-update', s.owner.token, { txnIds: [expId], memo: 'x' });
    expect(bulk.json?.error?.code ?? bulk.json?.code, bulk.raw).not.toBe(SIMPLE_MODE_RESTRICTED);
  });

  it('a draft convert is judged by what it posts: a check or expense goes through, a bill or unknown kind does not', async () => {
    const path = `/api/v1/document-drafts/${crypto.randomUUID()}/convert`;
    const reached = async (token: string, body: unknown) => {
      const r = await send('POST', path, token, body);
      expect(r.json, r.raw).toMatchObject({ reached: true });
    };
    for (const policy of [{ ...MYBOOKS_SIMPLE_MODE_POLICY, blocked: ['bill'] as const }, MYBOOKS_SIMPLE_MODE_POLICY]) {
      registerSimpleModePolicy(policy);
      for (const kind of ['check', 'card_charge', 'cash_expense']) await reached(s.owner.token, { kind, body: {} });
      refused(await send('POST', path, s.owner.token, { kind: 'bill', body: {} }));
      for (const body of [{}, { kind: 'statement' }, { kind: 'unknown' }, { kind: 'Check' }, { kind: 'constructor' }, { kind: ['check'] }]) {
        refused(await send('POST', path, s.owner.token, body));
      }
    }
    // edits allow does not open it: a convert is a create.
    registerSimpleModePolicy({ ...MYBOOKS_SIMPLE_MODE_POLICY, blocked: ['bill'], edits: 'allow' });
    refused(await send('POST', path, s.owner.token, { kind: 'bill', body: {} }));
    // Exempt callers and Simple Mode off reach the route with a bill.
    await reached(s.firm.token, { kind: 'bill', body: {} });
    await reached(s.admin.token, { kind: 'bill', body: {} });
    await db.update(companies).set({ simpleMode: false }).where(eq(companies.id, s.companyId));
    try {
      await reached(s.owner.token, { kind: 'bill', body: {} });
    } finally {
      await db.update(companies).set({ simpleMode: true }).where(eq(companies.id, s.companyId));
    }
  });

  it('a plain API key over HTTP is exempt', async () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    const key = 'sk_live_' + crypto.randomBytes(32).toString('hex');
    await db.insert(apiKeys).values({
      tenantId: s.tenantId, userId: s.owner.id, name: 'sm key', keyPrefix: key.slice(0, 12),
      keyHash: crypto.createHash('sha256').update(key).digest('hex'), role: 'owner', scopes: 'read,write,reports,invoicing,banking',
    });
    const r = await send('POST', '/api/v2/transactions', '', je(), key);
    expect(r.status, r.raw).not.toBe(401);
    expect(r.json?.error?.code ?? r.json?.code, r.raw).not.toBe(SIMPLE_MODE_RESTRICTED);
    expect(r.json).toMatchObject({ reached: true });
  });

  it('reports outside the list are refused for a business user, not for firm staff', async () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    ok(await send('GET', '/api/v1/reports/profit-loss?start_date=2026-01-01&end_date=2026-12-31', s.owner.token));
    refused(await send('GET', '/api/v1/reports/ar-aging-summary?as_of_date=2026-06-30', s.owner.token));
    ok(await send('GET', '/api/v1/reports/ar-aging-summary?as_of_date=2026-06-30', s.firm.token));
  });

  it('GET /company: nobody is restricted under a policy that refuses nothing', async () => {
    expect((await send('GET', '/api/v1/company', s.owner.token)).json.company).toMatchObject({ simpleMode: true, simpleModeRestricted: false });
  });

  it('GET /company says whether the caller is restricted', async () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    expect((await send('GET', '/api/v1/company', s.owner.token)).json.company).toMatchObject({ simpleMode: true, simpleModeRestricted: true });
    expect((await send('GET', '/api/v1/company', s.firm.token)).json.company).toMatchObject({ simpleMode: true, simpleModeRestricted: false });
  });

  it('a plain API key is exempt, an AI connection is judged as its user; MCP calls likewise', async () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    const base = { tenantId: s.tenantId, companyId: s.companyId, userId: s.owner.id, userRole: 'owner', isSuperAdmin: false };
    expect(await callerIsExempt({ ...base, plainApiKey: true })).toBe(true);
    expect(await callerIsExempt({ ...base, plainApiKey: false })).toBe(false);
    expect(await callerIsExempt({ ...base, userId: undefined })).toBe(true);
    await expect(refuseSimpleModeMcpCall('create_invoice', base, {})).rejects.toMatchObject({ code: SIMPLE_MODE_RESTRICTED });
    await expect(refuseSimpleModeMcpCall('create_expense', base, {})).resolves.toBeUndefined();
    await expect(refuseSimpleModeMcpCall('create_deposit', base, { lines: [{ accountId: s.clearing, amount: '5' }] }))
      .rejects.toMatchObject({ code: SIMPLE_MODE_RESTRICTED });
    await expect(refuseSimpleModeMcpCall('create_invoice', { ...base, userId: s.firm.id, userRole: 'accountant' }, {})).resolves.toBeUndefined();
    const [row] = await db.select({ n: transactions.id }).from(transactions)
      .where(and(eq(transactions.tenantId, s.tenantId), eq(transactions.txnType, 'journal_entry'))).limit(1);
    await expect(refuseSimpleModeMcpCall('void_transaction', base, { transaction_id: row!.n })).rejects.toMatchObject({ code: SIMPLE_MODE_RESTRICTED });
  });
});
