// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-346 (simple-mode-impact-v1): GET /company/simple-mode/impact counts what
// Simple Mode would hide (open invoices, unpaid bills, active items,
// inventory parts on hand) and changes nothing.

import 'express-async-errors';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, userTenantAccess, sessions, companies, auditLog, userPermissions, accounts, transactions, items, inventoryMovements,
} from '../db/schema/index.js';
import { companyRouter } from './company.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';

let server: Server | null = null;
let port = 0;
let tenantId = '';
let companyId = '';
let token = '';
const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);

function get(pathname: string): Promise<{ status: number; json: { impact?: Record<string, number> }; raw: string }> {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: pathname, headers: { Authorization: `Bearer ${token}`, 'X-Company-Id': companyId } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : {}, raw });
      });
    }).on('error', reject);
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/company', companyRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
  const reg = await authService.register({
    email: `u346-${suffix()}@example.com`, password: 'password123', displayName: 'Owner', companyName: 'Impact Co',
  });
  tenantId = reg.user.tenantId;
  token = reg.tokens.accessToken;
  const [co] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  companyId = co!.id;

  const txn = (v: Partial<typeof transactions.$inferInsert>) => ({ tenantId, companyId, txnDate: '2026-06-01', ...v }) as typeof transactions.$inferInsert;
  await db.insert(transactions).values([
    txn({ txnType: 'invoice', invoiceStatus: 'sent', total: '100', balanceDue: '100' }),
    txn({ txnType: 'invoice', invoiceStatus: 'partial', total: '100', balanceDue: '40' }),
    txn({ txnType: 'invoice', invoiceStatus: 'paid', total: '100', balanceDue: '0' }),
    txn({ txnType: 'invoice', invoiceStatus: 'sent', status: 'void', total: '100', balanceDue: '100' }),
    txn({ txnType: 'bill', total: '50', balanceDue: '50' }),
    txn({ txnType: 'bill', total: '50', balanceDue: '0' }),
    txn({ txnType: 'expense', total: '20' }),
  ]);
  const [income] = await db.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'revenue'))).limit(1);
  const [asset] = await db.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'asset'))).limit(1);
  const [cogs] = await db.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'expense'))).limit(1);
  const part = { itemType: 'inventory_part' as const, assetAccountId: asset!.id, cogsAccountId: cogs!.id };
  const item = (v: Partial<typeof items.$inferInsert>) => ({ tenantId, name: `Item ${suffix()}`, incomeAccountId: income!.id, ...v }) as typeof items.$inferInsert;
  const made = await db.insert(items).values([
    item({ itemType: 'service' }),
    item({ itemType: 'service', isActive: false }),
    item(part),
    item(part),
  ]).returning({ id: items.id, type: items.itemType });
  const [partOn, partOff] = made.filter((m) => m.type === 'inventory_part');
  const [carrier] = await db.insert(transactions).values(txn({ txnType: 'inventory_adjustment', total: '0' })).returning({ id: transactions.id });
  const move = (itemId: string, qty: string) => ({
    tenantId, companyId, itemId, transactionId: carrier!.id, movementDate: '2026-06-01', txnCreatedAt: new Date(),
    kind: 'adjust_qty' as const, quantity: qty, valueMode: 'given' as const, value: '0', runningQty: qty, runningValue: '0',
  });
  await db.insert(inventoryMovements).values([move(partOn!.id, '3'), move(partOff!.id, '0')]);
}, 120_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (!tenantId) return;
  await db.delete(inventoryMovements).where(eq(inventoryMovements.tenantId, tenantId));
  await db.delete(items).where(eq(items.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  const staff = await db.select({ id: users.id }).from(users).where(eq(users.tenantId, tenantId));
  if (staff.length) await db.delete(sessions).where(inArray(sessions.userId, staff.map((u) => u.id)));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(userPermissions).where(eq(userPermissions.tenantId, tenantId));
  await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

describe('U-346: simple-mode-impact-v1', () => {
  it('is advertised as a capability', () => {
    expect(DESKTOP_CAPABILITIES).toContain('simple-mode-impact-v1');
  });

  it('counts open invoices, unpaid bills, active items and inventory parts on hand', async () => {
    const r = await get('/api/v1/company/simple-mode/impact');
    expect(r.status, r.raw).toBe(200);
    expect(r.json.impact).toEqual({ openInvoices: 2, unpaidBills: 1, activeItems: 3, inventoryItemsOnHand: 1 });
  });

  it('changes nothing', async () => {
    const [before] = await db.select({ s: companies.simpleMode, m: companies.accountingMethod }).from(companies).where(eq(companies.id, companyId));
    await get('/api/v1/company/simple-mode/impact');
    const [after] = await db.select({ s: companies.simpleMode, m: companies.accountingMethod }).from(companies).where(eq(companies.id, companyId));
    expect(after).toEqual(before);
  });
});
