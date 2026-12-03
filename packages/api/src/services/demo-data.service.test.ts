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
//   - vendor names are made up.

import { describe, it, expect } from 'vitest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, transactions, accounts, contacts } from '../db/schema/index.js';
import { createDemoTenant } from './demo-data.service.js';

describe('demo data', () => {
  it('posts bill payments to the demo company, transfers to savings, and uses made-up vendors', async () => {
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

    // The books balance.
    const off = await db.execute(sql`SELECT count(*)::int AS n FROM (
      SELECT transaction_id FROM journal_lines WHERE tenant_id = ${t}
      GROUP BY transaction_id HAVING sum(debit) <> sum(credit)) x`);
    expect((off.rows[0] as { n: number }).n).toBe(0);
  }, 120_000);
});
