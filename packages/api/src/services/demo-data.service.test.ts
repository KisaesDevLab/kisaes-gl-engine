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
//   - the data ends last month, so the demo always looks recent;
//   - vendor names are made up.

import { describe, it, expect } from 'vitest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, transactions, accounts, contacts } from '../db/schema/index.js';
import { createDemoTenant, demoMonthOffset, shiftIsoDate } from './demo-data.service.js';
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

    // The demo ends last month: nothing in the future, last month busy.
    const now = new Date();
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    const span = await db.execute(sql`SELECT to_char(max(txn_date), 'YYYY-MM') AS last FROM transactions WHERE tenant_id = ${t}`);
    expect((span.rows[0] as { last: string }).last).toBe(prev);

    // Contacts have mailing addresses (checks and invoices print them).
    const noAddress = await db.execute(sql`SELECT count(*)::int AS n FROM contacts WHERE tenant_id = ${t} AND (billing_line1 IS NULL OR billing_zip IS NULL)`);
    expect((noAddress.rows[0] as { n: number }).n).toBe(0);

    // Only last month's checks wait in the print queue; older ones are printed with numbers.
    const queue = await db.execute(sql`SELECT to_char(min(txn_date), 'YYYY-MM') AS first, count(*)::int AS n FROM transactions WHERE tenant_id = ${t} AND print_status = 'queue' AND status = 'posted'`);
    const q = queue.rows[0] as { first: string | null; n: number };
    if (q.n > 0) expect(q.first).toBe(prev);
    const printedChecks = await db.execute(sql`SELECT count(*)::int AS n FROM transactions WHERE tenant_id = ${t} AND print_status = 'printed' AND check_number IS NOT NULL`);
    expect((printedChecks.rows[0] as { n: number }).n).toBeGreaterThan(0);

    // Cash is reconciled through the month before last: every Cash line
    // dated before last month is in a completed reconciliation.
    const unreconciled = await db.execute(sql`SELECT count(*)::int AS n FROM journal_lines jl
      JOIN transactions tx ON tx.id = jl.transaction_id JOIN accounts a ON a.id = jl.account_id
      WHERE jl.tenant_id = ${t} AND a.account_number = '10100' AND tx.status = 'posted'
        AND to_char(tx.txn_date, 'YYYY-MM') < ${prev}
        AND NOT EXISTS (SELECT 1 FROM reconciliation_lines rl JOIN reconciliations r ON r.id = rl.reconciliation_id
          WHERE rl.journal_line_id = jl.id AND rl.is_cleared AND r.status = 'complete')`);
    expect((unreconciled.rows[0] as { n: number }).n).toBe(0);
    // The owner's opening capital keeps Cash positive at every month end.
    const negative = await db.execute(sql`SELECT count(*)::int AS n FROM reconciliations
      WHERE tenant_id = ${t} AND status = 'complete' AND statement_ending_balance <= 0`);
    expect((negative.rows[0] as { n: number }).n).toBe(0);

    // A description that names a month names the month it is dated in.
    const wrongMonth = await db.execute(sql`SELECT count(*)::int AS n FROM transactions
      WHERE tenant_id = ${t} AND memo LIKE 'Electricity - %'
        AND memo <> 'Electricity - ' || extract(month FROM txn_date)::int || '/' || extract(year FROM txn_date)::int`);
    expect((wrongMonth.rows[0] as { n: number }).n).toBe(0);

    // Sales never post to a contra-revenue account such as Refunds & Discounts.
    const contra = await db.execute(sql`SELECT count(*)::int AS n FROM journal_lines jl
      JOIN transactions tx ON tx.id = jl.transaction_id JOIN accounts a ON a.id = jl.account_id
      WHERE jl.tenant_id = ${t} AND tx.txn_type IN ('invoice', 'cash_sale') AND a.account_type = 'revenue'
        AND a.name ~* '(refund|discount|return|allowance)'`);
    expect((contra.rows[0] as { n: number }).n).toBe(0);

    // The books balance.
    const off = await db.execute(sql`SELECT count(*)::int AS n FROM (
      SELECT transaction_id FROM journal_lines WHERE tenant_id = ${t}
      GROUP BY transaction_id HAVING sum(debit) <> sum(credit)) x`);
    expect((off.rows[0] as { n: number }).n).toBe(0);

    // A first look at the demo must not show negative Cash or negative total
    // assets on the Balance Sheet (0.9.244 showed Cash -69,315.89).
    const bal = await db.execute(sql`SELECT
        coalesce(sum(jl.debit - jl.credit) FILTER (WHERE a.account_type = 'asset'), 0)::text AS assets,
        coalesce(sum(jl.debit - jl.credit) FILTER (WHERE a.system_tag = 'cash_on_hand' OR a.name = 'Cash'), 0)::text AS cash
      FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id WHERE jl.tenant_id = ${t}`);
    const row = bal.rows[0] as { assets: string; cash: string };
    expect(Number(row.assets)).toBeGreaterThan(0);
    expect(Number(row.cash)).toBeGreaterThanOrEqual(0);
  }, 120_000);
});

describe('demo dates', () => {
  it('moves the 2025-2026 data so its last month is the anchor month', () => {
    expect(demoMonthOffset('2026-04')).toBe(0);
    expect(demoMonthOffset('2026-11')).toBe(7);
    expect(demoMonthOffset('2025-01')).toBe(0); // never backwards
    expect(demoMonthOffset(undefined, new Date('2026-12-03T12:00:00Z'))).toBe(7); // last month: 2026-11
    expect(demoMonthOffset(undefined, new Date('2027-01-15T12:00:00Z'))).toBe(8); // last month: 2026-12
  });
  it('keeps month ends at month end and clamps other days', () => {
    expect(shiftIsoDate('2026-04-06', 7)).toBe('2026-11-06');
    expect(shiftIsoDate('2026-02-28', 1)).toBe('2026-03-31');
    expect(shiftIsoDate('2025-01-31', 1)).toBe('2025-02-28');
    expect(shiftIsoDate('2025-01-30', 1)).toBe('2025-02-28');
    expect(shiftIsoDate('2025-12-15', 2)).toBe('2026-02-15');
    expect(shiftIsoDate('2025-03-10', 0)).toBe('2025-03-10');
  });
});
