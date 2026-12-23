// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The single-type batch shape `{txn_type, context_account_id, rows}` (bug-fix
// pass 0.9.247):
//   - customer_payment rows are received through the receive-payment service
//     and applied to the invoice their Invoice No. names; no number leaves a
//     customer credit; an unknown number is a row error and nothing posts;
//   - an invoice row's Invoice No. becomes the invoice number;
//   - a refusal after some rows posted says exactly which rows were saved;
//   - each txn_type needs create on its own resource, not only batch_entry.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  auditLog, companies, contacts, paymentApplications, transactions, users, userTenantAccess, userPermissions,
} from '../db/schema/index.js';
import { batchRouter } from './batch.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { makeCompany, cleanTenant, suffix, type Co, type Res } from '../services/templates/templates.test-helpers.js';
import * as authService from '../services/auth.service.js';
import * as invoiceService from '../services/invoice.service.js';
import * as paymentService from '../services/payment.service.js';

class BatchServer {
  server: Server | null = null;
  port = 0;

  async start() {
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use('/api/v1/batch', batchRouter);
    app.use(errorHandler);
    await new Promise<void>((resolve) => {
      this.server = app.listen(0, () => { this.port = (this.server!.address() as AddressInfo).port; resolve(); });
    });
  }

  async stop() {
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  request(pathname: string, token: string, body: unknown, companyId: string, headers: Record<string, string> = {}): Promise<Res & { headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(body));
      const req = http.request({
        hostname: '127.0.0.1', port: this.port, path: pathname, method: 'POST',
        headers: {
          'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Company-Id': companyId,
          'Content-Length': String(data.length), ...headers,
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null, headers: res.headers });
        });
      });
      req.on('error', reject);
      req.write(data);
      req.end();
    });
  }
}

const srv = new BatchServer();
const tenantIds: string[] = [];
let c: Co;

beforeEach(async () => {
  await srv.start();
  c = await makeCompany('batch1', tenantIds);
});

afterEach(async () => {
  await srv.stop();
  while (tenantIds.length) {
    const tid = tenantIds.pop()!;
    await db.delete(paymentApplications).where(eq(paymentApplications.tenantId, tid));
    await cleanTenant(tid);
  }
});

const save = (body: unknown, token = c.token) => srv.request('/api/v1/batch/save', token, body, c.companyId);
const validate = (body: unknown, token = c.token) => srv.request('/api/v1/batch/validate', token, body, c.companyId);

async function txns(type?: string) {
  const rows = await db.select().from(transactions).where(eq(transactions.tenantId, c.tenantId));
  return type ? rows.filter((r) => r.txnType === type) : rows;
}

async function invoice(amount: string, txnNumber?: string) {
  return invoiceService.createInvoice(c.tenantId, {
    txnDate: '2026-04-01', contactId: c.customer, ...(txnNumber ? { txnNumber } : {}),
    lines: [{ accountId: c.income, description: 'Work', quantity: '1', unitPrice: amount }],
  }, c.userId, c.companyId);
}
const stored = async (id: string) => (await db.select().from(transactions).where(eq(transactions.id, id)))[0]!;
const payments = (rows: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
  txn_type: 'customer_payment', context_account_id: c.bank, rows, ...extra,
});
const payRow = (n: number, amount: string, extra: Record<string, unknown> = {}) => ({
  rowNumber: n, date: '2026-04-10', contactId: c.customer, amount, ...extra,
});

/** A bookkeeper of c's tenant with exactly these permissions. */
async function bookkeeper(overrides: Record<string, string>) {
  const [u] = await db.insert(users).values({
    tenantId: c.tenantId, email: `bk-${suffix()}@example.com`, passwordHash: 'x', displayName: 'Bookkeeper', role: 'bookkeeper',
  }).returning();
  await db.insert(userTenantAccess).values({ userId: u!.id, tenantId: c.tenantId, role: 'bookkeeper' });
  await db.insert(userPermissions).values({ tenantId: c.tenantId, userId: u!.id, overrides: overrides as never });
  return (await authService.issueSession({ userId: u!.id, tenantId: c.tenantId, role: 'bookkeeper', email: u!.email } as never)).accessToken;
}

describe('customer payments are applied to invoices', () => {
  it('a payment with an Invoice No. pays that invoice; a part payment leaves it partly paid', async () => {
    const full = await invoice('100.00', 'B-100');
    const part = await invoice('80.00', 'B-101');
    const res = await save(payments([
      payRow(1, '100.00', { invoiceNo: 'B-100', refNo: 'CK 501' }),
      payRow(2, '30.00', { invoiceNo: 'b-101' }),
    ]));
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.savedCount).toBe(2);

    const a = await stored(full.id);
    expect(a.invoiceStatus).toBe('paid');
    expect(Number(a.balanceDue)).toBe(0);
    const b = await stored(part.id);
    expect(b.invoiceStatus).toBe('partial');
    expect(Number(b.balanceDue)).toBe(50);
    expect(Number(b.amountPaid)).toBe(30);

    const apps = await db.select().from(paymentApplications).where(eq(paymentApplications.tenantId, c.tenantId));
    expect(apps.map((p) => [p.invoiceId, Number(p.amount)]).sort()).toEqual([[full.id, 100], [part.id, 30]].sort());
    const pays = await txns('customer_payment');
    expect(pays).toHaveLength(2);
    expect(pays.find((p) => Number(p.total) === 100)!.referenceNumber).toBe('CK 501');
    // Nothing is left as a credit.
    expect((await paymentService.getOpenInvoicesForCustomer(c.tenantId, c.customer, c.companyId)).map((i) => i.id)).toEqual([part.id]);
  });

  it('no Invoice No.: the whole payment stays a customer credit; more than the balance leaves the rest as credit', async () => {
    const inv = await invoice('40.00', 'B-200');
    const res = await save(payments([
      payRow(1, '25.00'),
      payRow(2, '60.00', { invoiceNo: 'B-200' }),
    ]));
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect((await stored(inv.id)).invoiceStatus).toBe('paid');
    const apps = await db.select().from(paymentApplications).where(eq(paymentApplications.tenantId, c.tenantId));
    expect(apps.map((p) => Number(p.amount))).toEqual([40]);
    const credits = await paymentService.getCreditSources(c.tenantId, c.customer, c.companyId);
    expect(credits.data.map((k) => Number(k.remaining)).sort((x, y) => x - y)).toEqual([20, 25]);
  });

  it('two rows paying one invoice: the second applies only what is still due', async () => {
    const inv = await invoice('100.00', 'B-300');
    const res = await save(payments([
      payRow(1, '70.00', { invoiceNo: 'B-300' }),
      payRow(2, '70.00', { invoiceNo: 'B-300' }),
    ]));
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect((await stored(inv.id)).invoiceStatus).toBe('paid');
    const apps = await db.select().from(paymentApplications).where(eq(paymentApplications.tenantId, c.tenantId));
    expect(apps.map((p) => Number(p.amount)).sort((x, y) => x - y)).toEqual([30, 70]);
  });

  it('an Invoice No. that is not an open invoice of the customer is a row error and nothing posts', async () => {
    await invoice('100.00', 'B-400');
    const body = payments([payRow(1, '10.00', { invoiceNo: 'B-400' }), payRow(2, '10.00', { invoiceNo: 'NOPE-1' })]);
    const v = await validate(body);
    expect(v.status).toBe(200);
    expect(v.json.invalidCount).toBe(1);
    expect(v.json.rows[0]).toMatchObject({ rowNumber: 1, status: 'valid' });
    expect(v.json.rows[0].resolvedInvoiceId).toBeTruthy();
    expect(v.json.rows[1]).toMatchObject({ rowNumber: 2, status: 'invalid' });
    expect(v.json.rows[1].errors[0]).toMatchObject({ field: 'invoice_no' });
    const s = await save(body);
    expect(s.status).toBe(400);
    expect(await txns('customer_payment')).toHaveLength(0);
  });

  it('the deposit account must be a bank account or Payments Clearing', async () => {
    const res = await save(payments([payRow(1, '10.00')], { context_account_id: c.ar }));
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('DEPOSIT_ACCOUNT_INVALID');
    expect(await txns('customer_payment')).toHaveLength(0);
  });

  it('an unknown customer with contact creation off is refused before anything posts', async () => {
    const res = await save(payments([payRow(1, '10.00'), { rowNumber: 2, date: '2026-04-10', contactName: 'Nobody Known', amount: '5.00' }]));
    expect(res.status).toBe(400);
    expect(res.json.error).toMatchObject({ code: 'BATCH_CONTACT_NOT_FOUND', details: { rowNumbers: [2] } });
    expect(await txns('customer_payment')).toHaveLength(0);
  });
});

describe('invoice rows keep their Invoice No.', () => {
  const invoices = (rows: Array<Record<string, unknown>>) => ({ txn_type: 'invoice', rows });
  const invRow = (n: number, extra: Record<string, unknown> = {}) => ({
    rowNumber: n, date: '2026-04-05', contactId: c.customer, accountId: c.income, amount: '12.00', ...extra,
  });

  it('a typed number is the invoice number; an empty one takes the next automatic number', async () => {
    const res = await save(invoices([invRow(1, { invoiceNo: ' KEEP-77 ' }), invRow(2)]));
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const made = await txns('invoice');
    expect(made.map((i) => i.txnNumber)).toContain('KEEP-77');
    expect(made.every((i) => !!i.txnNumber)).toBe(true);
  });

  it('a number already in use, or used twice in the batch, is a row error and nothing posts', async () => {
    await invoice('10.00', 'TAKEN-1');
    const body = invoices([invRow(1, { invoiceNo: 'NEW-1' }), invRow(2, { invoiceNo: 'TAKEN-1' }), invRow(3, { invoiceNo: 'NEW-1' })]);
    const v = await validate(body);
    expect(v.json.rows.map((r: { status: string }) => r.status)).toEqual(['valid', 'invalid', 'invalid']);
    expect(v.json.rows[1].errors[0]).toMatchObject({ field: 'invoice_no' });
    expect(v.json.rows[2].errors[0]).toMatchObject({ field: 'invoice_no' });
    expect((await save(body)).status).toBe(400);
    expect(await txns('invoice')).toHaveLength(1);
  });
});

describe('a refusal part way says which rows were saved', () => {
  it('rows before the refused row stay saved and are named; the batch is audited', async () => {
    // The books are closed through February: row 3 is refused when it posts.
    await db.update(companies).set({ lockDate: '2026-02-28' }).where(eq(companies.id, c.companyId));
    const row = (n: number, date: string) => ({ rowNumber: n, date, contactId: c.customer, accountId: c.income, amount: '15.00' });
    const res = await save({ txn_type: 'invoice', rows: [row(1, '2026-04-01'), row(2, '2026-04-02'), row(3, '2026-02-10'), row(4, '2026-04-03')] });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.json.error.details).toMatchObject({ savedRowNumbers: [1, 2], failedRowNumber: 3, savedCount: 2 });
    expect(res.json.error.details.transactions.map((t: { rowNumber: number }) => t.rowNumber)).toEqual([1, 2]);
    // The original refusal is kept.
    expect(res.json.error.code).toBeTruthy();
    expect(res.json.error.message).toBeTruthy();
    const made = await txns('invoice');
    expect(made).toHaveLength(2);
    expect(made.map((i) => i.txnDate).sort()).toEqual(['2026-04-01', '2026-04-02']);
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityType, 'batch')));
    expect(audits).toHaveLength(1);
  });

  it('a refusal at the first row saves nothing and says so', async () => {
    await db.update(companies).set({ lockDate: '2026-02-28' }).where(eq(companies.id, c.companyId));
    const res = await save({ txn_type: 'invoice', rows: [{ rowNumber: 1, date: '2026-02-10', contactId: c.customer, accountId: c.income, amount: '15.00' }] });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.json.error.details).toMatchObject({ savedRowNumbers: [], failedRowNumber: 1, savedCount: 0 });
    expect(await txns('invoice')).toHaveLength(0);
  });
});

describe('permissions per transaction type (single-type shape)', () => {
  it('batch_entry alone does not allow invoices, bills, credit memos or customer payments', async () => {
    const token = await bookkeeper({ batch_entry: 'full', invoices: 'none', bills: 'view', receive_payment: 'none', transactions: 'full', banking: 'full', contacts: 'full' });
    const row = { rowNumber: 1, date: '2026-04-01', contactId: c.customer, accountId: c.income, amount: '5.00' };
    const cases: Array<[string, string]> = [['invoice', 'invoices'], ['credit_memo', 'invoices'], ['bill', 'bills'], ['customer_payment', 'receive_payment']];
    for (const [type, resource] of cases) {
      const body = { txn_type: type, context_account_id: c.bank, rows: [row] };
      for (const res of [await validate(body, token), await save(body, token)]) {
        expect(res.status, type).toBe(403);
        expect(res.json.error, type).toMatchObject({ code: 'PERMISSION_DENIED', details: { resource } });
      }
    }
    expect(await txns()).toHaveLength(0);
    // A type the user may create still saves.
    const ok = await save({ txn_type: 'expense', context_account_id: c.bank, rows: [{ rowNumber: 1, date: '2026-04-01', accountId: c.expense, amount: '5.00' }] }, token);
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
  });

  it('the bank-side types need their own resource, and new names need contacts', async () => {
    const token = await bookkeeper({ batch_entry: 'full', transactions: 'none', banking: 'none', invoices: 'full', contacts: 'view' });
    const row = { rowNumber: 1, date: '2026-04-01', accountId: c.expense, amount: '5.00' };
    const cases: Array<[string, string]> = [['expense', 'transactions'], ['credit_card_charge', 'transactions'], ['journal_entry', 'transactions'], ['deposit', 'banking'], ['credit_card_credit', 'banking']];
    for (const [type, resource] of cases) {
      const res = await validate({ txn_type: type, context_account_id: c.bank, rows: [row] }, token);
      expect(res.status, type).toBe(403);
      expect(res.json.error.details, type).toEqual({ resource });
    }
    const named = await save({
      txn_type: 'invoice', auto_create_contacts: true,
      rows: [{ rowNumber: 1, date: '2026-04-01', contactName: 'Brand New Customer', accountId: c.income, amount: '5.00' }],
    }, token);
    expect(named.status).toBe(403);
    expect(named.json.error.details).toEqual({ resource: 'contacts' });
    expect(await db.select().from(contacts).where(and(eq(contacts.tenantId, c.tenantId), eq(contacts.displayName, 'Brand New Customer')))).toHaveLength(0);
  });
});
