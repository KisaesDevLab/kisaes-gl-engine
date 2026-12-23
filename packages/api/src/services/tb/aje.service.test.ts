// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Phase 5: AJE numbering (per company per FY, concurrency-safe),
// closing-date exemption (D10), reverse/duplicate semantics, listing.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, pool } from '../../db/index.js';
import { accounts, companies, journalLines, tenants, transactions } from '../../db/schema/index.js';
import { sql } from 'drizzle-orm';
import * as ledger from '../ledger.service.js';
import {
  createAje, duplicateAje, firstOfNextMonth, listAjes, reverseAje, updateAje, voidAje,
} from './aje.service.js';

let tenantId: string;
let companyId: string;
let cashId: string;
let expenseId: string;

const line = (accountId: string, debit: number, credit: number) => ({
  accountId, debit: String(debit), credit: String(credit),
  isTaxable: false, taxRate: '0', taxAmount: '0',
});

beforeAll(async () => {
  const [t] = await db.insert(tenants).values({ name: 'tb-aje-test', slug: `tb-aje-${Date.now()}` }).returning();
  tenantId = t!.id;
  const [c] = await db.insert(companies).values({ tenantId, businessName: 'AJE Test Co', fiscalYearStartMonth: 1 }).returning();
  companyId = c!.id;
  const [cash] = await db.insert(accounts).values({ tenantId, companyId, accountNumber: '1000', name: 'Cash', accountType: 'asset' }).returning();
  const [exp] = await db.insert(accounts).values({ tenantId, companyId, accountNumber: '5000', name: 'Expense', accountType: 'expense' }).returning();
  cashId = cash!.id;
  expenseId = exp!.id;
});

afterAll(async () => {
  await db.delete(journalLines).where(eq(journalLines.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.execute(sql`DELETE FROM tb_aje_sequences WHERE tenant_id = ${tenantId}`);
  await db.execute(sql`DELETE FROM gl_version_stamps WHERE tenant_id = ${tenantId}`);
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await pool.end();
});

describe('AJE workflow', () => {
  it('numbers AJE-001 per company per fiscal year, resetting across years (D17)', async () => {
    const a1 = await createAje(tenantId, companyId, {
      txnDate: '2026-03-01', memo: 'first', basis: 'both',
      lines: [line(expenseId, 100, 0), line(cashId, 0, 100)],
    });
    const a2 = await createAje(tenantId, companyId, {
      txnDate: '2026-04-01', memo: 'second', basis: 'both',
      lines: [line(expenseId, 50, 0), line(cashId, 0, 50)],
    });
    const prior = await createAje(tenantId, companyId, {
      txnDate: '2025-06-01', memo: 'prior year', basis: 'both',
      lines: [line(expenseId, 25, 0), line(cashId, 0, 25)],
    });
    expect(a1.ajeNumberLabel).toBe('AJE-001');
    expect(a2.ajeNumberLabel).toBe('AJE-002');
    expect(prior.ajeNumberLabel).toBe('AJE-001'); // FY2025 sequence
  });

  it('claims unique numbers under concurrency', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) =>
      createAje(tenantId, companyId, {
        txnDate: '2027-02-01', memo: `conc ${i}`, basis: 'both',
        lines: [line(expenseId, 10 + i, 0), line(cashId, 0, 10 + i)],
      })));
    const numbers = results.map((r) => r.ajeNumber).sort((a, b) => a - b);
    expect(numbers).toEqual([1, 2, 3, 4, 5]);
  });

  it('bypasses the closing-date lock while regular JEs stay blocked (D10)', async () => {
    await db.update(companies).set({ lockDate: '2027-12-31' }).where(eq(companies.id, companyId));
    try {
      // Regular JE into the locked period → blocked.
      await expect(ledger.postTransaction(tenantId, {
        txnType: 'journal_entry', txnDate: '2027-06-15',
        lines: [line(expenseId, 5, 0), line(cashId, 0, 5)],
      }, undefined, companyId)).rejects.toMatchObject({ statusCode: 423, code: 'TB_PERIOD_LOCKED' });

      // AJE into the same locked period → allowed; edit + void too.
      const aje = await createAje(tenantId, companyId, {
        txnDate: '2027-06-15', memo: 'locked-period AJE', basis: 'both',
        lines: [line(expenseId, 5, 0), line(cashId, 0, 5)],
      });
      await updateAje(tenantId, companyId, aje.id, {
        txnDate: '2027-06-15', memo: 'locked-period AJE (edited)', basis: 'both',
        lines: [line(expenseId, 7, 0), line(cashId, 0, 7)],
      });
      await voidAje(tenantId, companyId, aje.id, 'test void');
      const [voided] = await db.select({ status: transactions.status }).from(transactions)
        .where(eq(transactions.id, aje.id));
      expect(voided?.status).toBe('void');
    } finally {
      await db.update(companies).set({ lockDate: null }).where(eq(companies.id, companyId));
    }
  });

  it('reverses onto the first day of the next period with swapped lines', async () => {
    const original = await createAje(tenantId, companyId, {
      txnDate: '2026-11-30', memo: 'accrue bonus', basis: 'both',
      lines: [line(expenseId, 300, 0), line(cashId, 0, 300)],
    });
    const reversal = await reverseAje(tenantId, companyId, original.id);
    expect(reversal.txnDate).toBe('2026-12-01');
    expect(reversal.memo).toContain(`Reversal of ${original.ajeNumberLabel}`);
    const revLines = await db.select().from(journalLines)
      .where(eq(journalLines.transactionId, reversal.id))
      .orderBy(journalLines.lineOrder);
    expect(Number(revLines[0]!.credit)).toBe(300); // swapped
    expect(Number(revLines[0]!.debit)).toBe(0);
    expect(firstOfNextMonth('2026-12-31')).toBe('2027-01-01');
  });

  // Second Q&A 2026-12-22: the server refuses a second reversal of the same AJE.
  it('refuses a second reversal while the first one is live; a voided reversal does not count', async () => {
    const original = await createAje(tenantId, companyId, {
      txnDate: '2028-03-31', memo: 'accrue rent', basis: 'both',
      lines: [line(expenseId, 120, 0), line(cashId, 0, 120)],
    });
    const first = await reverseAje(tenantId, companyId, original.id);
    const [link] = await db.select({ reverses: transactions.reversesTransactionId }).from(transactions)
      .where(eq(transactions.id, first.id));
    expect(link?.reverses).toBe(original.id);

    await expect(reverseAje(tenantId, companyId, original.id)).rejects.toMatchObject({
      statusCode: 409,
      code: 'AJE_ALREADY_REVERSED',
      details: { reversalId: first.id, reversalNumber: first.ajeNumberLabel, reversalDate: '2028-04-01' },
    });
    await expect(reverseAje(tenantId, companyId, original.id)).rejects.toThrow(
      new RegExp(`already reversed by ${first.ajeNumberLabel}.*Void ${first.ajeNumberLabel} first`),
    );
    const live = await db.select({ id: transactions.id }).from(transactions)
      .where(eq(transactions.reversesTransactionId, original.id));
    expect(live).toHaveLength(1);

    // Void the reversal: the original can be reversed again.
    await voidAje(tenantId, companyId, first.id, 'posted by mistake');
    const second = await reverseAje(tenantId, companyId, original.id);
    expect(second.id).not.toBe(first.id);
    expect(second.txnDate).toBe('2028-04-01');
    await expect(reverseAje(tenantId, companyId, original.id)).rejects.toMatchObject({
      code: 'AJE_ALREADY_REVERSED', details: { reversalId: second.id },
    });
  });

  it('two reversals sent at the same moment post one entry', async () => {
    const original = await createAje(tenantId, companyId, {
      txnDate: '2028-05-31', memo: 'accrue interest', basis: 'both',
      lines: [line(expenseId, 40, 0), line(cashId, 0, 40)],
    });
    const results = await Promise.allSettled([
      reverseAje(tenantId, companyId, original.id),
      reverseAje(tenantId, companyId, original.id),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ statusCode: 409, code: 'AJE_ALREADY_REVERSED' });
    const posted = await db.select({ id: transactions.id }).from(transactions)
      .where(eq(transactions.reversesTransactionId, original.id));
    expect(posted).toHaveLength(1);
  });

  it('the link changes nothing else: the original and its reversal are still edited and voided on their own', async () => {
    const original = await createAje(tenantId, companyId, {
      txnDate: '2028-07-31', memo: 'accrue fees', basis: 'both',
      lines: [line(expenseId, 60, 0), line(cashId, 0, 60)],
    });
    const reversal = await reverseAje(tenantId, companyId, original.id);
    // Editing the original leaves the reversal as posted.
    await updateAje(tenantId, companyId, original.id, {
      txnDate: '2028-07-31', memo: 'accrue fees (edited)', basis: 'both',
      lines: [line(expenseId, 65, 0), line(cashId, 0, 65)],
    });
    const status = async (id: string) => (await db.select({ status: transactions.status })
      .from(transactions).where(eq(transactions.id, id)))[0]!;
    expect((await status(reversal.id)).status).toBe('posted');
    const revLines = await db.select().from(journalLines).where(eq(journalLines.transactionId, reversal.id));
    expect(revLines.map((l) => Number(l.debit) + Number(l.credit))).toEqual([60, 60]);
    // Voiding the original does not void the reversal.
    await voidAje(tenantId, companyId, original.id, 'test void');
    expect((await status(original.id)).status).toBe('void');
    expect((await status(reversal.id)).status).toBe('posted');
    // A duplicate is not a reversal: it carries no link.
    const dup = await duplicateAje(tenantId, companyId, reversal.id);
    const [dupRow] = await db.select({ reverses: transactions.reversesTransactionId }).from(transactions)
      .where(eq(transactions.id, dup.id));
    expect(dupRow?.reverses).toBeNull();
  });

  it('duplicates with a fresh number on the same date', async () => {
    const { ajes: before } = await listAjes(tenantId, companyId, { fiscalYear: 2026, limit: 100, offset: 0 });
    const source = before.find((a) => a.memo === 'accrue bonus')!;
    const dup = await duplicateAje(tenantId, companyId, source.id);
    expect(dup.txnDate).toBe('2026-11-30');
    expect(dup.ajeNumber).toBeGreaterThan(source.ajeNumber!);
  });

  it('lists per fiscal year with lines and labels', async () => {
    const { ajes, total } = await listAjes(tenantId, companyId, { fiscalYear: 2026, limit: 100, offset: 0 });
    expect(total).toBeGreaterThanOrEqual(4);
    expect(ajes.every((a) => a.txnDate >= '2026-01-01' && a.txnDate <= '2026-12-31')).toBe(true);
    expect(ajes.every((a) => a.ajeNumberLabel?.startsWith('AJE-'))).toBe(true);
    expect(ajes.every((a) => a.lines.length >= 2)).toBe(true);
    const { total: fy2025 } = await listAjes(tenantId, companyId, { fiscalYear: 2025, limit: 10, offset: 0 });
    expect(fy2025).toBe(1);
  });
});
