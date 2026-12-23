// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// GET /vendor-credits/duplicate-check (bug-fix pass 0.9.247, second Q&A): the
// warning Enter Vendor Credit shows, the same as Enter Bill's. A match is the
// same vendor and the same credit memo number (vendorInvoiceNumber) among the
// company's vendor credits that are not void. A bill never matches a credit
// check and a credit never matches the bill check. Read-only: POST
// /vendor-credits does not refuse a duplicate ("Save anyway").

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
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
  const reg = await authService.register({
    email: `vc-dup-${suffix()}@example.com`, password: 'password123', displayName: 'Owner', companyName: 'Credit Duplicates',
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

async function enterCredit(extra: Record<string, unknown> = {}): Promise<string> {
  const r = await request('POST', '/api/v1/vendor-credits', c.token, {
    contactId: c.vendor, txnDate: '2026-11-06', vendorInvoiceNumber: 'CM-100',
    lines: [{ accountId: c.expense, amount: '40.00' }], ...extra,
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.credit.id as string;
}

const checkCredit = (qs: string) => request('GET', `/api/v1/vendor-credits/duplicate-check?${qs}`, c.token);
const checkBill = (qs: string) => request('GET', `/api/v1/bills/duplicate-check?${qs}`, c.token);

describe('GET /vendor-credits/duplicate-check', () => {
  it('matches the same vendor and credit memo number, and nothing looser', async () => {
    const credit = await enterCredit();

    const hit = await checkCredit(`contactId=${c.vendor}&vendorInvoiceNumber=${encodeURIComponent('  cm-100 ')}`);
    expect(hit.status, JSON.stringify(hit.json)).toBe(200);
    expect(hit.json.duplicate).toMatchObject({ transactionId: credit, matchedOn: 'invoice_number' });
    expect(Object.keys(hit.json.duplicate).sort()).toEqual(['matchedOn', 'transactionId', 'txnNumber']);

    // Another vendor, or another number, is not a duplicate.
    expect((await checkCredit(`contactId=${c.vendor2}&vendorInvoiceNumber=CM-100`)).json.duplicate).toBeNull();
    expect((await checkCredit(`contactId=${c.vendor}&vendorInvoiceNumber=CM-999`)).json.duplicate).toBeNull();
    // The credit itself is left out when asked.
    expect((await checkCredit(`contactId=${c.vendor}&vendorInvoiceNumber=CM-100&excludeId=${credit}`)).json.duplicate).toBeNull();
    // Amount and date are not part of this check.
    expect((await checkCredit(`contactId=${c.vendor}&vendorInvoiceNumber=OTHER&total=40.00&txnDate=2026-11-06`)).json.duplicate).toBeNull();
  });

  it('a bill and a vendor credit with the same number do not match each other', async () => {
    const bill = await enterBill({ vendorInvoiceNumber: 'REF-7' });
    // Only a bill has the number: the credit check finds nothing, the bill check finds the bill.
    expect((await checkCredit(`contactId=${c.vendor}&vendorInvoiceNumber=REF-7`)).json.duplicate).toBeNull();
    expect((await checkBill(`contactId=${c.vendor}&vendorInvoiceNumber=REF-7`)).json.duplicate).toMatchObject({ transactionId: bill });

    const credit = await enterCredit({ vendorInvoiceNumber: 'REF-8' });
    // Only a credit has the number: the bill check finds nothing.
    expect((await checkBill(`contactId=${c.vendor}&vendorInvoiceNumber=REF-8`)).json.duplicate).toBeNull();
    expect((await checkCredit(`contactId=${c.vendor}&vendorInvoiceNumber=REF-8`)).json.duplicate).toMatchObject({ transactionId: credit });

    // Both have the number: each check answers with its own kind.
    const credit7 = await enterCredit({ vendorInvoiceNumber: 'REF-7' });
    expect((await checkCredit(`contactId=${c.vendor}&vendorInvoiceNumber=REF-7`)).json.duplicate.transactionId).toBe(credit7);
    expect((await checkBill(`contactId=${c.vendor}&vendorInvoiceNumber=REF-7`)).json.duplicate.transactionId).toBe(bill);
  });

  it('ignores a void credit, validates the query and does not shadow GET /vendor-credits/:id', async () => {
    const credit = await enterCredit({ vendorInvoiceNumber: 'CM-200' });
    const got = await request('GET', `/api/v1/vendor-credits/${credit}`, c.token);
    expect(got.status).toBe(200);
    expect(got.json.credit.id).toBe(credit);

    const v = await request('POST', `/api/v1/vendor-credits/${credit}/void`, c.token, { reason: 'entered twice' });
    expect(v.status, JSON.stringify(v.json)).toBe(200);
    expect((await checkCredit(`contactId=${c.vendor}&vendorInvoiceNumber=CM-200`)).json.duplicate).toBeNull();

    expect((await checkCredit('contactId=not-a-uuid&vendorInvoiceNumber=CM-200')).status).toBe(400);
    expect((await checkCredit(`contactId=${c.vendor}`)).status).toBe(400);
  });

  it('only warns: the same number can still be saved', async () => {
    await enterCredit({ vendorInvoiceNumber: 'CM-300' });
    const second = await enterCredit({ vendorInvoiceNumber: 'CM-300' });
    expect(second).toBeTruthy();
  });

  it('another tenant\'s credit is never reported', async () => {
    await enterCredit({ vendorInvoiceNumber: 'CM-400' });
    const other = await authService.register({
      email: `vc-dup-other-${suffix()}@example.com`, password: 'password123', displayName: 'Other', companyName: 'Other Firm',
    });
    tenantIds.push(other.user.tenantId);
    const r = await request('GET', `/api/v1/vendor-credits/duplicate-check?contactId=${c.vendor}&vendorInvoiceNumber=CM-400`, other.tokens.accessToken);
    expect(r.status).toBe(200);
    expect(r.json.duplicate).toBeNull();
  });
});
