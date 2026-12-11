// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// cash-basis-je-once (U-334; ClientLedger P35.1c S1 case 7): on cash basis a
// journal entry with an A/R or A/P line that payments are applied to is
// counted once: its lines are spread over the applied payments, as an
// invoice's or bill's are, and not also passed through on its own date. What
// is not applied stays off cash, as an invoice's unpaid remainder does. A
// journal entry with no applications passes through on its date as before.
// Accrual figures and open balances are unchanged.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import * as batchService from '../services/imports/import-batch.service.js';
import { cashBasisLinesWith, executeCashBasis } from '../services/report.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;

async function cleanHistorical(tenantId: string): Promise<void> {
  for (const t of ['bill_payment_applications', 'vendor_credit_applications', 'inventory_movements', 'import_external_ids']) {
    await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE tenant_id = ${tenantId}`);
  }
}

beforeEach(async () => {
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter]], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

type Row = Record<string, unknown>;
const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});
const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});
const pay = (id: string, cust: string, date: string, amt: string) =>
  txn(id, 'customer_payment', 'ReceivePayment', date, { contactRef: cust, lines: [ln('A-CHK', amt), ln('A-AR', `-${amt}`)] });

const L = '2025-03-31';

function lists(): Row[] {
  return [
    acc('A-AR', 'Accounts Receivable', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
    acc('A-CHK', 'JE Checking', 'asset', { qbType: 'Bank' }),
    acc('A-EQ', 'JE Equity', 'equity'),
    acc('A-OI', 'JE Other Income', 'revenue'),
    acc('A-FEE', 'JE Fee Income', 'revenue'),
    acc('A-PLAIN', 'JE Plain Income', 'revenue'),
    acc('A-RENT', 'JE Rent', 'expense'),
    acc('A-SALE', 'JE Sale Income', 'revenue'),
    acc('A-COGS', 'JE COGS', 'cogs'),
    acc('A-STOCK', 'JE Stock', 'asset'),
    ...['C7', 'C8', 'C9'].map((id) => ({ kind: 'contact', sourceType: 'Customer', sourceId: id, contactType: 'customer', displayName: `JE ${id}`, taxAgency: false, active: true })),
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'JE Landlord', taxAgency: false, active: true },
  ];
}

function txns(): Row[] {
  return [
    txn('E0', 'journal_entry', 'GeneralJournal', '2024-01-02', { lines: [ln('A-CHK', '5000.00'), ln('A-EQ', '-5000.00')] }),
    // S1 case 7: a journal entry with an A/R line, paid in full in the next year.
    txn('JE7', 'journal_entry', 'GeneralJournal', '2024-12-15', { number: 'J7', lines: [ln('A-AR', '90.00', { contactRef: 'C7' }), ln('A-OI', '-90.00')] }),
    pay('PAY7', 'C7', '2025-01-10', '90.00'),
    // Partly applied, two income lines and a line beside the A/R amount (the base is the A/R amount, 100.00, not the total).
    txn('JE8', 'journal_entry', 'GeneralJournal', '2024-11-01', { number: 'J8', lines: [ln('A-AR', '100.00', { contactRef: 'C8' }),
      ln('A-CHK', '10.00'), ln('A-OI', '-80.00'), ln('A-FEE', '-30.00')] }),
    pay('PAY8', 'C8', '2025-02-01', '40.00'),
    // No applications: on its own date, as before.
    txn('JE9', 'journal_entry', 'GeneralJournal', '2024-06-01', { number: 'J9', lines: [ln('A-AR', '25.00', { contactRef: 'C8' }), ln('A-PLAIN', '-25.00')] }),
    // The A/P mirror: rent owed by a journal entry, paid by a bill payment in the next year.
    txn('JEP', 'journal_entry', 'GeneralJournal', '2024-12-20', { number: 'JP', lines: [ln('A-RENT', '60.00'), ln('A-AP', '-60.00', { contactRef: 'V1' })] }),
    txn('BPP', 'bill_payment', 'BillPaymentCheck', '2025-01-20', { contactRef: 'V1', lines: [ln('A-AP', '60.00'), ln('A-CHK', '-60.00')] }),
    // U-335: a sale that fell back to a journal entry, with QuickBooks' COGS pair, paid the next year: the income on the
    // payment, the COGS on the entry's date (as a sale's), once.
    txn('JES', 'journal_entry', 'GeneralJournal', '2024-12-05', { number: 'JS', lines: [ln('A-AR', '100.00', { contactRef: 'C9' }),
      ln('A-SALE', '-100.00'), ln('A-COGS', '40.00', { lineRole: 'cogs' }), ln('A-STOCK', '-40.00', { lineRole: 'inventory_relief' })] }),
    pay('PAYS', 'C9', '2025-02-10', '100.00'),
  ];
}

const links: Row[] = [
  { kind: 'ar', fromRef: 'PAY7', toRef: 'JE7', amount: '90.00', date: '2025-01-10' },
  { kind: 'ar', fromRef: 'PAY8', toRef: 'JE8', amount: '40.00', date: '2025-02-01' },
  { kind: 'ap', fromRef: 'BPP', toRef: 'JEP', amount: '60.00', date: '2025-01-20' },
  { kind: 'ar', fromRef: 'PAYS', toRef: 'JES', amount: '100.00', date: '2025-02-10' },
];

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});

async function importPackage(parts: { lists: Row[]; txns: Row[]; links: Row[] } = { lists: lists(), txns: txns(), links }): Promise<void> {
  await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  const created = await post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}` },
  }, null);
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const batchId = created.json['batch']['id'] as string;
  let seq = 0;
  for (const [type, rows] of [['lists', parts.lists], ['txns', parts.txns], ['links', parts.links]] as const) {
    const part = { type, rows };
    const sha256 = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
    const r = await post(`/batches/${batchId}/stage`, { seq: seq++, sha256, part });
    expect(r.status, JSON.stringify(r.json).slice(0, 2000)).toBe(200);
  }
  const r = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  await batchService.__batchJobs.last;
  const [b] = (await db.execute(sql`SELECT status, error FROM import_batches WHERE id = ${batchId}`)).rows as Array<{ status: string; error: unknown }>;
  expect(b?.status, JSON.stringify(b)).toBe('committed');
}

/** Cash-basis balance per account name, from..to (income credit - debit, else debit - credit). */
async function cash(from: string | null, to: string): Promise<Record<string, string>> {
  const r = await executeCashBasis(sql`
    WITH ${cashBasisLinesWith(c.tenantId, from, to, c.companyId)}
    SELECT a.name,
      COALESCE(SUM(CASE WHEN a.account_type IN ('revenue', 'other_revenue', 'liability', 'equity') THEN cb.credit - cb.debit ELSE cb.debit - cb.credit END), 0)::numeric(19,2)::text AS amt
    FROM cb_lines cb JOIN accounts a ON a.id = cb.account_id AND a.tenant_id = ${c.tenantId}
    GROUP BY a.name ORDER BY a.name`);
  return Object.fromEntries((r.rows as Array<{ name: string; amt: string }>).filter((x) => x.amt !== '0.00').map((x) => [x.name, x.amt]));
}

/** The posted (register) balance of an account at a date, debit - credit. */
async function gl(name: string, asOf: string): Promise<string> {
  const r = await db.execute(sql`SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::numeric(19,2)::text AS amt FROM journal_lines jl
    JOIN transactions t ON t.id = jl.transaction_id JOIN accounts a ON a.id = jl.account_id
    WHERE t.company_id = ${c.companyId} AND t.status = 'posted' AND jl.is_void_reversal = false AND a.name = ${name} AND t.txn_date <= ${asOf}::date`);
  return (r.rows[0] as { amt: string }).amt;
}

async function balances(asOf: string): Promise<string> {
  const r = await executeCashBasis(sql`WITH ${cashBasisLinesWith(c.tenantId, null, asOf, c.companyId)}
    SELECT COALESCE(SUM(debit - credit), 0)::numeric(19,2)::text AS n FROM cb_lines`);
  return (r.rows[0] as { n: string }).n;
}

async function accrual(from: string, to: string): Promise<Record<string, string>> {
  const r = await db.execute(sql`SELECT a.name, SUM(jl.credit - jl.debit)::numeric(19,2)::text AS amt FROM journal_lines jl
    JOIN transactions t ON t.id = jl.transaction_id JOIN accounts a ON a.id = jl.account_id
    WHERE t.company_id = ${c.companyId} AND t.status = 'posted' AND jl.is_void_reversal = false
      AND t.txn_date BETWEEN ${from}::date AND ${to}::date AND a.account_type IN ('revenue', 'expense')
    GROUP BY a.name ORDER BY a.name`);
  return Object.fromEntries((r.rows as Array<{ name: string; amt: string }>).filter((x) => x.amt !== '0.00').map((x) => [x.name, x.amt]));
}

describe('cash basis counts a settled journal entry once (U-334, cash-basis-je-once)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('cash-basis-je-once-v1');
    expect(DESKTOP_CAPABILITIES).toContain('cash-basis-held-lines-v1');
  });

  it('spreads applied journal entries over their payments (A/R and A/P), passes unapplied ones through, keeps accrual', async () => {
    await importPackage();
    const fy24 = await cash('2024-01-01', '2024-12-31');
    const fy25 = await cash('2025-01-01', L);
    // Case 7: 90.00 once, in the year it was paid (before: 90.00 in FY24 and again in FY25).
    expect(fy24['JE Other Income'] ?? '0.00').toBe('0.00');
    // FY25: 90.00 (JE7) + 40% of JE8's 80.00 = 32.00; fee 40% of 30.00 = 12.00.
    expect(fy25['JE Other Income']).toBe('122.00');
    expect(fy25['JE Fee Income']).toBe('12.00');
    // The unapplied 60% of JE8 stays off cash, as an invoice's unpaid remainder does.
    expect(fy24['JE Fee Income'] ?? '0.00').toBe('0.00');
    // No applications: on its own date.
    expect(fy24['JE Plain Income']).toBe('25.00');
    // Rule 3e: JE8's 10.00 checking line stays on the entry's date (before: spread over its payment), so the
    // cash-basis bank balance is the register's.
    expect((await cash('2024-11-01', '2024-11-01'))['JE Checking']).toBe('10.00');
    expect(fy24['JE Checking']).toBe('5010.00');
    // A/P mirror: the rent in the year it was paid, once.
    expect(fy24['JE Rent'] ?? '0.00').toBe('0.00');
    expect(fy25['JE Rent']).toBe('60.00');
    // A settled entry's costing lines stay on its date (U-335), once; its income follows the payment.
    expect([fy24['JE COGS'], fy25['JE COGS'] ?? '0.00', fy24['JE Sale Income'] ?? '0.00', fy25['JE Sale Income']]).toEqual(['40.00', '0.00', '0.00', '100.00']);

    // The virtual ledger balances at every date, and the bank is the register.
    for (const d of ['2024-11-01', '2024-12-31', '2025-02-01', L]) {
      expect((await cash(null, d))['JE Checking'], d).toBe(await gl('JE Checking', d));
      const r = await executeCashBasis(sql`WITH ${cashBasisLinesWith(c.tenantId, null, d, c.companyId)}
        SELECT COALESCE(SUM(debit - credit), 0)::numeric(19,2)::text AS n FROM cb_lines`);
      expect((r.rows[0] as { n: string }).n, d).toBe('0.00');
    }

    // Accrual and the open balances are unchanged.
    expect(await accrual('2024-01-01', '2024-12-31')).toEqual({
      'JE Fee Income': '30.00', 'JE Other Income': '170.00', 'JE Plain Income': '25.00', 'JE Rent': '-60.00', 'JE Sale Income': '100.00',
    });
    expect(await accrual('2025-01-01', L)).toEqual({});
    const applied = await db.execute(sql`SELECT t.txn_number AS n, SUM(x.amount)::numeric(19,2)::text AS amt FROM (
        SELECT invoice_id AS id, amount FROM payment_applications WHERE tenant_id = ${c.tenantId} AND voided_at IS NULL
        UNION ALL SELECT bill_id, amount FROM bill_payment_applications WHERE tenant_id = ${c.tenantId}) x
      JOIN transactions t ON t.id = x.id GROUP BY t.txn_number ORDER BY t.txn_number`);
    expect(applied.rows).toEqual([{ n: 'J7', amt: '90.00' }, { n: 'J8', amt: '40.00' }, { n: 'JP', amt: '60.00' }, { n: 'JS', amt: '100.00' }]);
  }, 120_000);
  // Rule 3e (the U-334 fix): a settled entry's balance-sheet lines stay on its date; only its income and expense
  // lines follow the applications. Credit memo applications are not cash, for an entry as for an invoice.
  it('refund check, an entry settled only by a credit memo, and an entry with both A/R and A/P', async () => {
    const extra = (sourceId: string, name: string, type: string, x: Row = {}) => acc(sourceId, name, type, x);
    const custs = ['C10', 'C11', 'C12', 'C13'].map((id) => ({ kind: 'contact', sourceType: 'Customer', sourceId: id, contactType: 'customer', displayName: `JE ${id}`, taxAgency: false, active: true }));
    const parts = {
      lists: [...lists(), ...custs, extra('A-RBANK', 'JE Refund Bank', 'asset', { qbType: 'Bank' }), extra('A-RET', 'JE Returns', 'revenue'),
        extra('A-MISC', 'JE Misc Income', 'revenue'), extra('A-BOTH', 'JE Both Income', 'revenue')],
      txns: [
        txn('E1', 'journal_entry', 'GeneralJournal', '2024-01-02', { lines: [ln('A-RBANK', '1000.00'), ln('A-EQ', '-1000.00')] }),
        txn('E0', 'journal_entry', 'GeneralJournal', '2024-01-02', { lines: [ln('A-CHK', '5000.00'), ln('A-EQ', '-5000.00')] }),
        // A QuickBooks refund check: a credit memo's credit paid out by a check on A/R (an A/R debit and a bank credit).
        txn('CM10', 'credit_memo', 'CreditMemo', '2024-09-01', { contactRef: 'C10', number: 'CM10', lines: [ln('A-AR', '-50.00'), ln('A-RET', '50.00')] }),
        txn('RC10', 'journal_entry', 'Check', '2024-09-15', { number: 'RC10', lines: [ln('A-AR', '50.00', { contactRef: 'C10' }), ln('A-RBANK', '-50.00')] }),
        // An entry settled only by a credit memo, beside an invoice settled the same way.
        txn('JM11', 'journal_entry', 'GeneralJournal', '2024-10-01', { number: 'JM11', lines: [ln('A-AR', '70.00', { contactRef: 'C11' }), ln('A-MISC', '-70.00')] }),
        txn('CM11', 'credit_memo', 'CreditMemo', '2024-10-05', { contactRef: 'C11', number: 'CM11', lines: [ln('A-AR', '-70.00'), ln('A-RET', '70.00')] }),
        txn('IN12', 'invoice', 'Invoice', '2024-10-01', { contactRef: 'C12', number: 'IN12', lines: [ln('A-AR', '70.00'), ln('A-MISC', '-70.00')] }),
        txn('CM12', 'credit_memo', 'CreditMemo', '2024-10-05', { contactRef: 'C12', number: 'CM12', lines: [ln('A-AR', '-70.00'), ln('A-RET', '70.00')] }),
        // A/R and A/P on one entry: income 60.00 once (with the customer's payment); the A/P payment only clears A/P.
        txn('JB13', 'journal_entry', 'GeneralJournal', '2024-07-01', { number: 'JB13', lines: [ln('A-AR', '100.00', { contactRef: 'C13' }),
          ln('A-BOTH', '-60.00'), ln('A-AP', '-40.00', { contactRef: 'V1' })] }),
        pay('PB13', 'C13', '2024-08-01', '100.00'),
        txn('BB13', 'bill_payment', 'BillPaymentCheck', '2024-08-05', { contactRef: 'V1', lines: [ln('A-AP', '40.00'), ln('A-CHK', '-40.00')] }),
      ],
      links: [
        { kind: 'ar', fromRef: 'CM10', toRef: 'RC10', amount: '50.00', date: '2024-09-15' },
        { kind: 'ar', fromRef: 'CM11', toRef: 'JM11', amount: '70.00', date: '2024-10-05' },
        { kind: 'ar', fromRef: 'CM12', toRef: 'IN12', amount: '70.00', date: '2024-10-05' },
        { kind: 'ar', fromRef: 'PB13', toRef: 'JB13', amount: '100.00', date: '2024-08-01' },
        { kind: 'ap', fromRef: 'BB13', toRef: 'JB13', amount: '40.00', date: '2024-08-05' },
      ],
    };
    await importPackage(parts);
    const fy24 = await cash('2024-01-01', '2024-12-31');
    // The refund check's bank line on its date: the cash-basis bank balance is the register's at every date.
    for (const d of ['2024-09-14', '2024-09-15', '2024-12-31']) {
      expect((await cash(null, d))['JE Refund Bank'], d).toBe(await gl('JE Refund Bank', d));
      expect((await cash(null, d))['JE Checking'], d).toBe(await gl('JE Checking', d));
      expect(await balances(d), d).toBe('0.00');
    }
    expect((await cash('2024-09-15', '2024-09-15'))['JE Refund Bank']).toBe('-50.00');
    // Credit memo applications are not cash: the memos' returns and what they settled stay off, for the entry
    // (JM11) exactly as for the invoice (IN12). Before this fix the refund check's bank line vanished with JM11's.
    expect(fy24['JE Returns'] ?? '0.00').toBe('0.00');
    expect(fy24['JE Misc Income'] ?? '0.00').toBe('0.00');
    // A/R and A/P on one entry: 60.00 once, A/P back to 0.00 after its payment.
    expect(fy24['JE Both Income']).toBe('60.00');
    expect((await cash('2024-08-01', '2024-08-01'))['JE Both Income']).toBe('60.00');
    expect((await cash(null, '2024-12-31'))['Accounts Payable'] ?? '0.00').toBe('0.00');
    expect((await cash(null, '2024-07-31'))['Accounts Payable']).toBe('40.00');
  }, 120_000);
});
