// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// The demo company is used for docs and walkthrough videos, so its books
// must read right on every report:
//   - bill payments carry the demo company (without it, company-scoped
//     reports such as the Balance Sheet left every payment out, showing
//     Cash and Accounts Payable both overstated);
//   - the transfers to savings are posted (the default chart has no
//     savings account, so the step used to do nothing);
//   - month-end deposits deposit the actual payments through Bank
//     Deposit, so only the last month's items wait in Payments Clearing
//     and the clearing balance equals what Bank Deposit lists;
//   - no customer payment is dated before the invoice it pays;
//   - vendor names are made up.

import { describe, it, expect } from 'vitest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, transactions, accounts, contacts } from '../db/schema/index.js';
import { createDemoTenant } from './demo-data.service.js';
import { getPendingDeposits } from './payment.service.js';

describe('demo data', () => {
  it('posts bill payments to the demo company, deposits real payments, transfers to savings, and uses made-up vendors', async () => {
    const [home] = await db.insert(tenants).values({ name: 'Demo test home', slug: `demo-home-${randomUUID().slice(0, 8)}` }).returning();
    const pw = await bcrypt.hash('x', 4);
    const [u] = await db.insert(users).values({ tenantId: home!.id, email: `demo-${randomUUID()}@ex.com`, passwordHash: pw, displayName: 'Demo', role: 'owner' }).returning();

    const result = await createDemoTenant(u!.id, { slug: `demo-${randomUUID().slice(0, 8)}`, tenantName: 'Demo test', log: () => {} });
    const t = result.tenantId;
    expect(result.counts.billPayments).toBeGreaterThan(0);

    const payments = await db.select({ id: transactions.id, companyId: transactions.companyId }).from(transactions)
      .where(and(eq(transactions.tenantId, t), eq(transactions.txnType, 'bill_payment')));
    expect(payments.length).toBe(result.counts.billPayments);
    const noCompany = await db.select({ id: transactions.id }).from(transactions)
      .where(and(eq(transactions.tenantId, t), isNull(transactions.companyId)));
    expect(noCompany).toEqual([]);

    const [savings] = await db.select().from(accounts).where(and(eq(accounts.tenantId, t), eq(accounts.accountNumber, '10120')));
    expect(savings?.name).toBe('Savings');
    expect(result.counts.transfers).toBe(3);
    expect(savings?.balance).toBe('12000.0000');

    const names = (await db.select({ n: contacts.displayName }).from(contacts).where(eq(contacts.tenantId, t))).map((r) => r.n);
    expect(names).toEqual(expect.arrayContaining(['Summit Office Supply', 'Lakeside Telecom']));
    expect(names.filter((n) => /Office Depot|AT&T/.test(n))).toEqual([]);

    // Bank Deposit lists only the last month's items, and they are exactly
    // what Payments Clearing holds.
    const pending = await getPendingDeposits(t, { exact: true });
    expect(pending.items.length).toBeGreaterThan(0);
    const dates = pending.items.map((i) => i.date).sort();
    expect(dates[0]!.slice(0, 7)).toBe(dates[dates.length - 1]!.slice(0, 7));
    const [clearing] = await db.select().from(accounts).where(and(eq(accounts.tenantId, t), eq(accounts.systemTag, 'payments_clearing')));
    expect(clearing?.balance).toBe(pending.paymentsClearingBalance);
    expect(result.counts.deposits).toBeGreaterThan(10);

    // No customer payment is dated before an invoice it pays.
    const early = await db.execute(sql`SELECT count(*)::int AS n FROM payment_applications pa
      JOIN transactions p ON p.id = pa.payment_id JOIN transactions i ON i.id = pa.invoice_id
      WHERE p.tenant_id = ${t} AND p.txn_date < i.txn_date`);
    expect((early.rows[0] as { n: number }).n).toBe(0);

    // The books balance.
    const off = await db.execute(sql`SELECT count(*)::int AS n FROM (
      SELECT transaction_id FROM journal_lines WHERE tenant_id = ${t}
      GROUP BY transaction_id HAVING sum(debit) <> sum(credit)) x`);
    expect((off.rows[0] as { n: number }).n).toBe(0);
  }, 120_000);
});
