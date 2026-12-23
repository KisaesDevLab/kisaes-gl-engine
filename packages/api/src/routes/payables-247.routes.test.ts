// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Payables fixes of 0.9.247, through the HTTP routes:
//   - bill-list-status-v1: GET /bills and GET /vendor-credits take status
//     (posted, void or both); rows carry status. A void bill keeps its old
//     billStatus and balance, so "unpaid" lists send status=posted;
//   - bill-duplicate-check-v1: GET /bills/duplicate-check (same vendor and
//     vendor invoice number; void bills and the bill being edited never match);
//   - check-list-fields-v1: GET /checks returns total and, per row,
//     printedAt, printBatchId and bankAccountId;
//   - a bill payment whose bankAccountId is a credit-card liability account
//     credits that account (Pay Bills "Credit Card").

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
  contacts, depositLines, transactionTags, tags, vendorCreditApplications, billPaymentApplications, userPermissions,
  idempotencyKeys, spoiledCheckNumbers,
} from '../db/schema/index.js';
import { billsRouter } from './bills.routes.js';
import { vendorCreditsRouter } from './vendor-credits.routes.js';
import { billPaymentsRouter } from './bill-payments.routes.js';
import { checksRouter } from './checks.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';

let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];
const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);

interface Res { status: number; json: any }

function request(method: string, pathname: string, token: string, body?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (ch) => chunks.push(ch));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function cleanTenant(tid: string) {
  const txnIds = (await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.tenantId, tid))).map((r) => r.id);
  if (txnIds.length) await db.delete(depositLines).where(inArray(depositLines.depositId, txnIds));
  await db.delete(spoiledCheckNumbers).where(eq(spoiledCheckNumbers.tenantId, tid));
  await db.delete(idempotencyKeys).where(eq(idempotencyKeys.tenantId, tid));
  await db.delete(billPaymentApplications).where(eq(billPaymentApplications.tenantId, tid));
  await db.delete(vendorCreditApplications).where(eq(vendorCreditApplications.tenantId, tid));
  await db.delete(transactionTags).where(eq(transactionTags.tenantId, tid));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tid));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tid));
  await db.delete(transactions).where(eq(transactions.tenantId, tid));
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

interface Co { tenantId: string; token: string; companyId: string; bank: string; expense: string; vendor: string; vendor2: string }
let c: Co;

beforeEach(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/bills', billsRouter);
  app.use('/api/v1/vendor-credits', vendorCreditsRouter);
  app.use('/api/v1/bill-payments', billPaymentsRouter);
  app.use('/api/v1/checks', checksRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
  const reg = await authService.register({
    email: `payables247-${suffix()}@example.com`, password: 'password123', displayName: 'Owner', companyName: 'Payables 247',
  });
  const tenantId = reg.user.tenantId;
  tenantIds.push(tenantId);
  const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  const bank = await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.detailType, 'bank')) });
  const [expense] = await db.select().from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'expense'))).limit(1);
  const mkVendor = async (displayName: string) =>
    (await db.insert(contacts).values({ tenantId, contactType: 'vendor', displayName }).returning())[0]!.id;
  c = {
    tenantId, token: reg.tokens.accessToken, companyId: company!.id, bank: bank!.id, expense: expense!.id,
    vendor: await mkVendor('Ozark Lumber'), vendor2: await mkVendor('Delta Supply'),
  };
});

afterEach(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  while (tenantIds.length) await cleanTenant(tenantIds.pop()!);
});

async function enterBill(extra: Record<string, unknown> = {}): Promise<string> {
  const r = await request('POST', '/api/v1/bills', c.token, {
    contactId: c.vendor, txnDate: '2026-11-04', paymentTerms: 'net_30', vendorInvoiceNumber: 'INV-100',
    lines: [{ accountId: c.expense, amount: '100.00' }], ...extra,
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.bill.id as string;
}

const voidBill = async (id: string) => {
  const r = await request('POST', `/api/v1/bills/${id}/void`, c.token, { reason: 'entered twice' });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
};

const ids = (r: Res) => (r.json.data as Array<{ id: string }>).map((x) => x.id).sort();

describe('GET /bills status filter (bill-list-status-v1)', () => {
  it('lists void bills by default with their status; status=posted leaves them out of an unpaid list', async () => {
    const open = await enterBill();
    const voided = await enterBill({ vendorInvoiceNumber: 'INV-101' });
    await voidBill(voided);

    // Unchanged default: both come back, and the void one still says unpaid
    // with its old balance (which is why the row carries status).
    const all = await request('GET', '/api/v1/bills', c.token);
    expect(all.status).toBe(200);
    expect(ids(all)).toEqual([open, voided].sort());
    const voidRow = (all.json.data as Array<Record<string, unknown>>).find((b) => b['id'] === voided)!;
    expect(voidRow['status']).toBe('void');
    expect(voidRow['billStatus']).toBe('unpaid');

    // Before the filter existed this returned the void bill as well.
    const unpaid = await request('GET', '/api/v1/bills?billStatus=unpaid,overdue&status=posted', c.token);
    expect(unpaid.status, JSON.stringify(unpaid.json)).toBe(200);
    expect(ids(unpaid)).toEqual([open]);
    expect(unpaid.json.total).toBe(1);

    const onlyVoid = await request('GET', '/api/v1/bills?status=void', c.token);
    expect(ids(onlyVoid)).toEqual([voided]);
    const both = await request('GET', '/api/v1/bills?status=posted,void', c.token);
    expect(ids(both)).toEqual([open, voided].sort());

    expect((await request('GET', '/api/v1/bills?status=draft', c.token)).status).toBe(400);
  });
});

describe('GET /vendor-credits status filter (bill-list-status-v1)', () => {
  it('filters on the record status and refuses an unknown value', async () => {
    const mk = async (memo: string) => {
      const r = await request('POST', '/api/v1/vendor-credits', c.token, {
        contactId: c.vendor, txnDate: '2026-11-04', memo, lines: [{ accountId: c.expense, amount: '25.00' }],
      });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return r.json.credit.id as string;
    };
    const open = await mk('open');
    const voided = await mk('voided');
    const v = await request('POST', `/api/v1/vendor-credits/${voided}/void`, c.token, { reason: 'wrong vendor' });
    expect(v.status, JSON.stringify(v.json)).toBe(200);

    const all = await request('GET', '/api/v1/vendor-credits', c.token);
    expect(ids(all)).toEqual([open, voided].sort());
    expect((all.json.data as Array<Record<string, unknown>>).find((x) => x['id'] === voided)!['status']).toBe('void');

    const posted = await request('GET', '/api/v1/vendor-credits?status=posted', c.token);
    expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    expect(ids(posted)).toEqual([open]);
    expect(posted.json.total).toBe(1);
    expect(ids(await request('GET', '/api/v1/vendor-credits?status=void', c.token))).toEqual([voided]);
    expect((await request('GET', '/api/v1/vendor-credits?status=deleted', c.token)).status).toBe(400);
  });
});

describe('GET /bills/duplicate-check (bill-duplicate-check-v1)', () => {
  const check = (qs: string) => request('GET', `/api/v1/bills/duplicate-check?${qs}`, c.token);

  it('matches the same vendor and invoice number, and nothing looser', async () => {
    const bill = await enterBill({ vendorInvoiceNumber: 'INV-100' });

    const hit = await check(`contactId=${c.vendor}&vendorInvoiceNumber=${encodeURIComponent('  inv-100 ')}`);
    expect(hit.status, JSON.stringify(hit.json)).toBe(200);
    expect(hit.json.duplicate).toMatchObject({ transactionId: bill, matchedOn: 'invoice_number' });
    expect(typeof hit.json.duplicate.txnNumber).toBe('string');

    // Another vendor, or another number, is not a duplicate.
    expect((await check(`contactId=${c.vendor2}&vendorInvoiceNumber=INV-100`)).json.duplicate).toBeNull();
    expect((await check(`contactId=${c.vendor}&vendorInvoiceNumber=INV-999`)).json.duplicate).toBeNull();

    // Editing the bill itself does not warn.
    expect((await check(`contactId=${c.vendor}&vendorInvoiceNumber=INV-100&excludeId=${bill}`)).json.duplicate).toBeNull();

    // total and txnDate are not part of this check: a bill of the same
    // amount on the same date with another number is not reported.
    expect((await check(`contactId=${c.vendor}&vendorInvoiceNumber=OTHER&total=100.00&txnDate=2026-11-04`)).json.duplicate).toBeNull();
  });

  it('ignores a void bill, validates the query and does not shadow GET /bills/:id', async () => {
    const bill = await enterBill({ vendorInvoiceNumber: 'INV-200' });
    await voidBill(bill);
    expect((await check(`contactId=${c.vendor}&vendorInvoiceNumber=INV-200`)).json.duplicate).toBeNull();

    expect((await check('contactId=not-a-uuid&vendorInvoiceNumber=INV-200')).status).toBe(400);
    expect((await check(`contactId=${c.vendor}`)).status).toBe(400);
    expect((await request('GET', `/api/v1/bills/${bill}`, c.token)).status).toBe(200);

    // A second bill with the same number still saves: the check only warns.
    const again = await enterBill({ vendorInvoiceNumber: 'INV-100' });
    const twice = await enterBill({ vendorInvoiceNumber: 'INV-100' });
    expect(again).not.toBe(twice);
  });
});

describe('GET /checks list fields (check-list-fields-v1)', () => {
  it('returns total and printedAt / printBatchId / bankAccountId per row', async () => {
    const write = async (amount: string) => {
      const r = await request('POST', '/api/v1/checks', c.token, {
        bankAccountId: c.bank, contactId: c.vendor, payeeNameOnCheck: 'Ozark Lumber', txnDate: '2026-11-04',
        amount, printLater: true, lines: [{ accountId: c.expense, amount }],
      });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return r.json.check.id as string;
    };
    const a = await write('125.40');
    const b = await write('60.00');
    const queued = await write('10.00');
    const p = await request('POST', '/api/v1/checks/print', c.token, { bankAccountId: c.bank, checkIds: [a, b], startingCheckNumber: 2001, format: 'voucher' });
    expect(p.status, JSON.stringify(p.json)).toBe(200);

    const printed = await request('GET', `/api/v1/checks?print_status=printed&bank_account_id=${c.bank}&limit=1`, c.token);
    expect(printed.status).toBe(200);
    expect(printed.json.total).toBe(2);           // the page holds one row, the filter two
    expect(printed.json.data).toHaveLength(1);
    const row = printed.json.data[0] as Record<string, unknown>;
    expect(row['printBatchId']).toBe(p.json.batchId);
    expect(row['bankAccountId']).toBe(c.bank);
    expect(typeof row['printedAt']).toBe('string');
    expect([2001, 2002]).toContain(Number(row['checkNumber']));

    const all = await request('GET', '/api/v1/checks', c.token);
    expect(all.json.total).toBe(3);
    const q = (all.json.data as Array<Record<string, unknown>>).find((x) => x['id'] === queued)!;
    expect(q['printedAt']).toBeNull();
    expect(q['printBatchId']).toBeNull();
    expect(q['bankAccountId']).toBe(c.bank);
  });

  it('a printed bill-payment check is in the printed list too', async () => {
    const bill = await enterBill({ vendorInvoiceNumber: 'INV-400' });
    const pay = await request('POST', '/api/v1/bill-payments', c.token, {
      bankAccountId: c.bank, txnDate: '2026-11-05', method: 'check', printLater: true, bills: [{ billId: bill, amount: '100.00' }],
    });
    expect(pay.status, JSON.stringify(pay.json)).toBe(201);
    const paymentId = pay.json.payments[0].id as string;
    const p = await request('POST', '/api/v1/checks/print', c.token, { bankAccountId: c.bank, checkIds: [paymentId], startingCheckNumber: 3001, format: 'voucher' });
    expect(p.status, JSON.stringify(p.json)).toBe(200);
    const printed = await request('GET', `/api/v1/checks?print_status=printed&bank_account_id=${c.bank}`, c.token);
    expect(printed.json.total).toBe(1);
    expect(printed.json.data[0]).toMatchObject({ id: paymentId, bankAccountId: c.bank, printBatchId: p.json.batchId, status: 'posted' });
    expect(Number(printed.json.data[0].checkNumber)).toBe(3001);
    // ... and it can be sent back from there.
    const rq = await request('POST', '/api/v1/checks/requeue', c.token, { checkIds: [paymentId] });
    expect(rq.status, JSON.stringify(rq.json)).toBe(200);
    expect(rq.json.checks).toEqual([{ id: paymentId, spoiledCheckNumber: 3001, bankAccountId: c.bank }]);
  });
});

describe('Pay Bills by credit card', () => {
  it('a payment from a credit-card liability account credits that account', async () => {
    const [card] = await db.insert(accounts).values({
      tenantId: c.tenantId, companyId: c.companyId, name: 'Visa 4417', accountType: 'liability', detailType: 'credit_card', accountNumber: '2150',
    }).returning();
    const bill = await enterBill({ vendorInvoiceNumber: 'INV-300' });
    const pay = await request('POST', '/api/v1/bill-payments', c.token, {
      bankAccountId: card!.id, txnDate: '2026-11-05', method: 'credit_card', printLater: false,
      bills: [{ billId: bill, amount: '100.00' }],
    });
    expect(pay.status, JSON.stringify(pay.json)).toBe(201);
    const paymentId = pay.json.payments[0].id as string;
    const lines = await db.select().from(journalLines).where(eq(journalLines.transactionId, paymentId));
    const cardLine = lines.find((l) => l.accountId === card!.id)!;
    expect(Number(cardLine.credit)).toBe(100);
    expect(Number(cardLine.debit)).toBe(0);
    // The card balance (what is owed on it) went up; the bank is untouched.
    const bankLine = lines.find((l) => l.accountId === c.bank);
    expect(bankLine).toBeUndefined();
    const paid = await request('GET', `/api/v1/bills/${bill}`, c.token);
    expect(paid.json.bill.billStatus).toBe('paid');
  });
});
