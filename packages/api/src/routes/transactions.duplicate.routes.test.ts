// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Duplicating sales documents (bug-fix pass 0.9.247):
//   - POST /invoices/:id/duplicate gives the copy the next invoice number
//     and a due date from the original's terms, counted from the copy's date;
//   - POST /transactions/:id/duplicate of an invoice makes that same proper
//     copy (draft, balance due = total), so Receive Payment lists it;
//   - POST /transactions/:id/duplicate of a customer payment is refused
//     (400 TXN_DUPLICATE_UNSUPPORTED): a bare copy would credit A/R with
//     nothing applied.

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
import { creditMemosRouter } from './credit-memos.routes.js';
import { customerRefundsRouter } from './customer-refunds.routes.js';
import { billsRouter } from './bills.routes.js';
import { vendorCreditsRouter } from './vendor-credits.routes.js';
import { billPaymentsRouter } from './bill-payments.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { paymentsRouter } from './payments.routes.js';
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
    email: `txn-dup-${suffix()}@example.com`, password: 'password123',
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
  app.use('/api/v1/invoices', invoicesRouter);
  app.use('/api/v1/transactions', transactionsRouter);
  app.use('/api/v1/payments', paymentsRouter);
  app.use('/api/v1/credit-memos', creditMemosRouter);
  app.use('/api/v1/customer-refunds', customerRefundsRouter);
  app.use('/api/v1/bills', billsRouter);
  app.use('/api/v1/vendor-credits', vendorCreditsRouter);
  app.use('/api/v1/bill-payments', billPaymentsRouter);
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


async function postInvoice(body: Record<string, unknown> = {}) {
  const r = await request('POST', '/api/v1/invoices', c.token, {
    contactId: c.customer, txnDate: '2026-11-03',
    lines: [{ accountId: c.revenue, quantity: '2', unitPrice: '50.00', isTaxable: false, description: 'Mowing' }],
    ...body,
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.invoice;
}

const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dayOf = (v: unknown) => String(v).slice(0, 10);
const openInvoices = async () =>
  (await request('GET', `/api/v1/payments/open-invoices/${c.customer}`, c.token)).json.invoices as Array<{ id: string }>;

describe('POST /invoices/:id/duplicate', () => {
  it('the copy takes the next invoice number and a due date from the terms', async () => {
    const original = await postInvoice({ paymentTerms: 'net_15' });
    const second = await postInvoice();
    const r = await request('POST', `/api/v1/invoices/${original.id}/duplicate`, c.token, { txnDate: '2026-12-10' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const copy = r.json.invoice;
    expect(copy.txnNumber).toBeTruthy();
    expect(copy.txnNumber).not.toBe(original.txnNumber);
    expect(copy.txnNumber).not.toBe(second.txnNumber);
    expect(Number(copy.txnNumber.replace(/\D/g, ''))).toBe(Number(second.txnNumber.replace(/\D/g, '')) + 1);
    expect(dayOf(copy.txnDate)).toBe('2026-12-10');
    expect(copy.paymentTerms).toBe('net_15');
    expect(dayOf(copy.dueDate)).toBe('2026-12-25');
    expect(copy.invoiceStatus).toBe('draft');
    expect(copy.balanceDue).toBe(original.total);
    // Stored, not only echoed.
    const got = (await request('GET', `/api/v1/invoices/${copy.id}`, c.token)).json.invoice;
    expect(got.txnNumber).toBe(copy.txnNumber);
    expect(dayOf(got.dueDate)).toBe('2026-12-25');
  });

  it('with no date sent the copy is dated today, and a typed due date keeps its distance', async () => {
    const original = await postInvoice({ dueDate: '2026-11-13' });
    const r = await request('POST', `/api/v1/invoices/${original.id}/duplicate`, c.token);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const copy = r.json.invoice;
    const today = new Date().toISOString().slice(0, 10);
    expect(dayOf(copy.txnDate)).toBe(today);
    expect(copy.txnNumber).toBeTruthy();
    expect(dayOf(copy.dueDate)).toBe(addDays(today, 10));
  });

  it('a date that is not a calendar date is 400', async () => {
    const original = await postInvoice();
    const r = await request('POST', `/api/v1/invoices/${original.id}/duplicate`, c.token, { txnDate: '12/10/2026' });
    expect(r.status).toBe(400);
  });
});

describe('POST /transactions/:id/duplicate', () => {
  it('an invoice is copied as an invoice: numbered, due, draft, open, and listed by Receive Payment', async () => {
    const original = await postInvoice({ paymentTerms: 'net_30' });
    const r = await request('POST', `/api/v1/transactions/${original.id}/duplicate`, c.token, { txnDate: '2026-12-01' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const copy = r.json.transaction;
    expect(r.json.warnings).toEqual([]);
    expect(copy.txnType).toBe('invoice');
    expect(copy.invoiceStatus).toBe('draft');
    expect(copy.balanceDue).toBe(original.total);
    expect(copy.txnNumber).toBeTruthy();
    expect(copy.txnNumber).not.toBe(original.txnNumber);
    expect(dayOf(copy.dueDate)).toBe('2026-12-31');
    expect((await openInvoices()).map((i) => i.id).sort()).toEqual([original.id, copy.id].sort());

    // It can be paid.
    const pay = await request('POST', '/api/v1/payments/receive', c.token, {
      customerId: c.customer, date: '2026-12-02', amount: '100.00', depositTo: c.bank,
      applications: [{ invoiceId: copy.id, amount: '100.00' }],
    });
    expect(pay.status, JSON.stringify(pay.json)).toBeLessThan(300);
    const paid = (await request('GET', `/api/v1/invoices/${copy.id}`, c.token)).json.invoice;
    expect(paid.invoiceStatus).toBe('paid');
  });

  it('a customer payment is refused and nothing posts', async () => {
    const inv = await postInvoice();
    const pay = await request('POST', '/api/v1/payments/receive', c.token, {
      customerId: c.customer, date: '2026-11-04', amount: '100.00', depositTo: c.bank,
      applications: [{ invoiceId: inv.id, amount: '100.00' }],
    });
    expect(pay.status, JSON.stringify(pay.json)).toBeLessThan(300);
    const [payment] = await db.select().from(transactions)
      .where(and(eq(transactions.tenantId, c.tenantId), eq(transactions.txnType, 'customer_payment')));
    const before = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.tenantId, c.tenantId));
    const r = await request('POST', `/api/v1/transactions/${payment!.id}/duplicate`, c.token);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('TXN_DUPLICATE_UNSUPPORTED');
    expect(r.json.error.message).toMatch(/Receive Payment/);
    const after = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.tenantId, c.tenantId));
    expect(after).toHaveLength(before.length);
  });
});

// A bare copy of these documents is broken in the same way a copied invoice
// was (0.9.247): the copy has no state of its kind behind it. Each is refused
// (400 TXN_DUPLICATE_UNSUPPORTED) and nothing posts.
describe('POST /transactions/:id/duplicate: documents that are entered on their own screen', () => {
  const count = async () =>
    (await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.tenantId, c.tenantId))).length;

  async function refused(id: string, words: RegExp, txnType: string) {
    const before = await count();
    const r = await request('POST', `/api/v1/transactions/${id}/duplicate`, c.token, { txnDate: '2026-12-01' });
    expect(r.status, JSON.stringify(r.json)).toBe(400);
    expect(r.json.error.code).toBe('TXN_DUPLICATE_UNSUPPORTED');
    expect(r.json.error.message).toMatch(words);
    expect(r.json.error.details?.txnType).toBe(txnType);
    expect(await count()).toBe(before);
  }

  async function postCreditMemo() {
    const r = await request('POST', '/api/v1/credit-memos', c.token, {
      contactId: c.customer, txnDate: '2026-11-05',
      lines: [{ accountId: c.revenue, quantity: '1', unitPrice: '40.00', description: 'Returned' }],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.creditMemo as { id: string; number: string };
  }

  // Before: the copy posted with no credit memo number and no stored
  // subtotal, and was offered as an open credit with a blank number.
  it('a credit memo is refused, and the client has no second open credit', async () => {
    const memo = await postCreditMemo();
    expect(memo.number).toBeTruthy();
    await refused(memo.id, /credit memo/i, 'credit_memo');
    const credits = await request('GET', `/api/v1/payments/credits?customerId=${c.customer}`, c.token);
    expect(credits.json.data.map((x: { sourceId: string }) => x.sourceId)).toEqual([memo.id]);
  });

  // Before: the copy debited A/R with no link to the credit it refunds (the
  // credit was not used up) and lost the method, reference and check number.
  it('a customer refund is refused, and the refunded credit is unchanged', async () => {
    const memo = await postCreditMemo();
    const rf = await request('POST', '/api/v1/customer-refunds', c.token, {
      contactId: c.customer, txnDate: '2026-11-06', refundFromAccountId: c.bank, amount: '15.00', sourceId: memo.id,
      paymentMethod: 'check', checkNumber: 1201, refNo: 'R-1',
    });
    expect(rf.status, JSON.stringify(rf.json)).toBe(201);
    await refused(rf.json.transaction.id, /refund/i, 'customer_refund');
    const rec = await request('GET', `/api/v1/credit-memos/${memo.id}`, c.token);
    expect(rec.json.creditMemo.remaining).toBe('25.00');
    expect(rec.json.creditMemo.refunds).toHaveLength(1);
  });

  // Bills, vendor credits and bill payments were already refused before this
  // pass (ledger.AP_DOCUMENT_TYPES); these keep it so, one per type.
  it('a bill, a vendor credit and a bill payment are refused', async () => {
    const [vendor] = await db.insert(contacts).values({ tenantId: c.tenantId, contactType: 'vendor', displayName: 'Ozark Mulch Supply' }).returning();
    const expense = await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, c.tenantId), eq(accounts.accountType, 'expense')) });
    const lines = [{ accountId: expense!.id, amount: '80.00', description: 'Mulch' }];

    const bill = await request('POST', '/api/v1/bills', c.token, { contactId: vendor!.id, txnDate: '2026-11-03', lines });
    expect(bill.status, JSON.stringify(bill.json)).toBe(201);
    const credit = await request('POST', '/api/v1/vendor-credits', c.token, {
      contactId: vendor!.id, txnDate: '2026-11-04', lines: [{ accountId: expense!.id, amount: '10.00' }],
    });
    expect(credit.status, JSON.stringify(credit.json)).toBe(201);
    const byType = async (txnType: 'bill' | 'vendor_credit' | 'bill_payment') => (await db.select().from(transactions)
      .where(and(eq(transactions.tenantId, c.tenantId), eq(transactions.txnType, txnType))))[0]!;
    const billRow = await byType('bill');
    const pay = await request('POST', '/api/v1/bill-payments', c.token, {
      bankAccountId: c.bank, txnDate: '2026-11-10', method: 'ach', bills: [{ billId: billRow.id, amount: '30.00' }],
    });
    expect(pay.status, JSON.stringify(pay.json)).toBeLessThan(300);

    await refused(billRow.id, /Bills, vendor credits and bill payments/, 'bill');
    await refused((await byType('vendor_credit')).id, /Bills, vendor credits and bill payments/, 'vendor_credit');
    await refused((await byType('bill_payment')).id, /Bills, vendor credits and bill payments/, 'bill_payment');
    // The bill's own state is untouched.
    expect((await byType('bill')).balanceDue).toBe('50.0000');
  });
});
