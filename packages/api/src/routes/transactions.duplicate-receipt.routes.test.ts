// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Duplicating a sales receipt (cash sale) through POST /transactions/:id/duplicate
// (bug-fix pass 0.9.247, second Q&A): the copy posted with NO receipt number
// and no stored subtotal, tax, payment method or message. Now it takes the
// next number of the company's sales receipt counter, the way
// POST /sales-receipts does, and the fields a receipt is read by.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, userTenantAccess, sessions, companies, accounts, auditLog, transactions, journalLines,
  contacts, items, tags, transactionTags, userPermissions, idempotencyKeys, paymentApplications, documentSendEvents,
  billPaymentApplications, vendorCreditApplications,
} from '../db/schema/index.js';
import { salesReceiptsRouter } from './sales-receipts.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';


let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];
const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);

interface Res { status: number; json: any; headers: http.IncomingHttpHeaders }

function request(method: string, pathname: string, token: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (ch) => chunks.push(ch));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function cleanTenant(tid: string) {
  await db.delete(documentSendEvents).where(eq(documentSendEvents.tenantId, tid));
  await db.delete(idempotencyKeys).where(eq(idempotencyKeys.tenantId, tid));
  await db.delete(paymentApplications).where(eq(paymentApplications.tenantId, tid));
  await db.delete(billPaymentApplications).where(eq(billPaymentApplications.tenantId, tid));
  await db.delete(vendorCreditApplications).where(eq(vendorCreditApplications.tenantId, tid));
  await db.delete(transactionTags).where(eq(transactionTags.tenantId, tid));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tid));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tid));
  await db.delete(transactions).where(eq(transactions.tenantId, tid));
  await db.delete(items).where(eq(items.tenantId, tid));
  await db.delete(tags).where(eq(tags.tenantId, tid));
  await db.delete(contacts).where(eq(contacts.tenantId, tid));
  await db.delete(accounts).where(eq(accounts.tenantId, tid));
  await db.delete(companies).where(eq(companies.tenantId, tid));
  const staff = await db.select({ id: users.id }).from(users).where(eq(users.tenantId, tid));
  if (staff.length) await db.delete(sessions).where(inArray(sessions.userId, staff.map((u) => u.id)));
  await db.delete(userPermissions).where(eq(userPermissions.tenantId, tid));
  await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tid));
  await db.delete(users).where(eq(users.tenantId, tid));
  await db.delete(tenants).where(eq(tenants.id, tid));
}

interface Co {
  tenantId: string; token: string; companyId: string; userId: string;
  bank: string; revenue: string; ar: string; tax: string; customer: string;
}

async function bySystemTag(tenantId: string, tag: string) {
  const a = await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.systemTag, tag)) });
  return a!.id;
}

async function makeCompany(): Promise<Co> {
  const reg = await authService.register({
    email: `receipt-dup-${suffix()}@example.com`, password: 'password123',
    displayName: 'Owner', companyName: 'Monett Landscapes',
  });
  const tenantId = reg.user.tenantId;
  tenantIds.push(tenantId);
  const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  await db.update(companies).set({ defaultSalesTaxRate: '0.0810', defaultPaymentTerms: 'net_30' }).where(eq(companies.id, company!.id));
  const bank = await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.detailType, 'bank')) });
  const revenue = await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'revenue')) });
  const [customer] = await db.insert(contacts).values({ tenantId, contactType: 'customer', displayName: 'Hartley Residence' }).returning();
  return {
    tenantId, token: reg.tokens.accessToken, companyId: company!.id, userId: reg.user.id,
    bank: bank!.id, revenue: revenue!.id, ar: await bySystemTag(tenantId, 'accounts_receivable'),
    tax: await bySystemTag(tenantId, 'sales_tax_payable'), customer: customer!.id,
  };
}

let c: Co;

beforeEach(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/sales-receipts', salesReceiptsRouter);
  app.use('/api/v1/transactions', transactionsRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
  c = await makeCompany();
});

afterEach(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  while (tenantIds.length) await cleanTenant(tenantIds.pop()!);
});



async function postReceipt(body: Record<string, unknown> = {}) {
  const r = await request('POST', '/api/v1/sales-receipts', c.token, {
    contactId: c.customer, txnDate: '2026-11-03', depositToAccountId: c.bank,
    paymentMethod: 'check', refNo: '1042', memo: 'Fall cleanup', customerMessage: 'Thank you for your business.', hideZeroLines: true,
    lines: [
      { accountId: c.revenue, quantity: '2', unitPrice: '50.00', isTaxable: true, description: 'Leaf removal' },
      { accountId: c.revenue, quantity: '1', unitPrice: '25.00', isTaxable: false, description: 'Haul away' },
    ],
    ...body,
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.salesReceipt as Receipt;
}

interface Receipt {
  id: string; number: string | null; date: string; customerId: string | null; depositToAccountId: string | null;
  paymentMethod: string | null; refNo: string | null; memo: string | null; customerMessage: string | null; hideZeroLines: boolean;
  totals: { subtotal: string; taxTotal: string; total: string };
  lines: Array<{ accountId: string; description: string | null; quantity: string | null; unitPrice: string | null; amount: string; isTaxable: boolean }>;
  status: string;
}

const getReceipt = async (id: string) =>
  (await request('GET', `/api/v1/sales-receipts/${id}`, c.token)).json.salesReceipt as Receipt;
const digits = (n: string | null) => Number(String(n).replace(/\D/g, ''));
const lineFacts = (r: Receipt) => r.lines.map((l) => [l.accountId, l.description, l.quantity, l.unitPrice, l.amount, l.isTaxable]);

describe('POST /transactions/:id/duplicate of a sales receipt', () => {
  it('the copy takes the next sales receipt number and reads as a complete receipt', async () => {
    const original = await postReceipt();
    const later = await postReceipt({ refNo: '1043' });
    expect(original.number).toBeTruthy();

    const r = await request('POST', `/api/v1/transactions/${original.id}/duplicate`, c.token, { txnDate: '2026-12-10' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.warnings).toEqual([]);
    expect(r.json.transaction.txnType).toBe('cash_sale');
    expect(r.json.transaction.txnNumber).toBeTruthy();

    // Stored, and read back the way the Sales Receipt screen reads it.
    const copy = await getReceipt(r.json.transaction.id);
    expect(copy.number).toBe(r.json.transaction.txnNumber);
    expect(copy.number).not.toBe(original.number);
    expect(copy.number).not.toBe(later.number);
    expect(digits(copy.number)).toBe(digits(later.number) + 1);
    expect(copy.date.slice(0, 10)).toBe('2026-12-10');
    expect(copy.status).toBe('posted');
    expect(copy.customerId).toBe(c.customer);
    expect(copy.depositToAccountId).toBe(c.bank);
    expect(copy.paymentMethod).toBe('check');
    expect(copy.memo).toBe('Fall cleanup');
    expect(copy.customerMessage).toBe('Thank you for your business.');
    expect(original.hideZeroLines).toBe(true);
    expect(copy.hideZeroLines).toBe(true);
    expect(copy.totals).toEqual(original.totals);
    expect(lineFacts(copy)).toEqual(lineFacts(original));
    // The reference (here a check number) belongs to the original payment.
    expect(copy.refNo).toBeNull();

    // The header figures are stored, not worked out from the lines on read.
    const [row] = await db.select().from(transactions).where(eq(transactions.id, copy.id));
    const [orig] = await db.select().from(transactions).where(eq(transactions.id, original.id));
    expect(row!.subtotal).toBe(orig!.subtotal);
    expect(row!.taxAmount).toBe(orig!.taxAmount);
    expect(row!.total).toBe(orig!.total);
    expect(row!.salesTaxId).toBe(orig!.salesTaxId);
    // The original is untouched.
    expect((await getReceipt(original.id)).number).toBe(original.number);
  });

  it('each copy takes its own number, and the next new receipt follows on', async () => {
    const original = await postReceipt();
    const a = await request('POST', `/api/v1/transactions/${original.id}/duplicate`, c.token);
    const b = await request('POST', `/api/v1/transactions/${original.id}/duplicate`, c.token);
    expect(a.status, JSON.stringify(a.json)).toBe(201);
    expect(b.status, JSON.stringify(b.json)).toBe(201);
    const first = digits(original.number);
    expect(digits(a.json.transaction.txnNumber)).toBe(first + 1);
    expect(digits(b.json.transaction.txnNumber)).toBe(first + 2);
    expect(a.json.transaction.txnDate.slice(0, 10)).toBe(new Date().toISOString().slice(0, 10));
    expect(digits((await postReceipt()).number)).toBe(first + 3);
  });

  it('a copy that is refused takes no number', async () => {
    const original = await postReceipt();
    // The copy's date is in a closed period: nothing posts.
    await db.update(companies).set({ lockDate: '2026-12-31' }).where(eq(companies.id, c.companyId));
    const before = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.tenantId, c.tenantId));
    const r = await request('POST', `/api/v1/transactions/${original.id}/duplicate`, c.token, { txnDate: '2026-12-10' });
    expect(r.status, JSON.stringify(r.json)).toBe(423);
    const after = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.tenantId, c.tenantId));
    expect(after).toHaveLength(before.length);
    await db.update(companies).set({ lockDate: null }).where(eq(companies.id, c.companyId));
    const next = await postReceipt({ txnDate: '2027-01-05' });
    expect(digits(next.number)).toBe(digits(original.number) + 1);
  });
});
