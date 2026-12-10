// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-309 (imports-tieout-v2; ClientLedger P35.1): the tie-out of a staged
// package at every control date (two fiscal year-ends and the last date). A
// clean import matches every check and verifies; then one seeded defect per
// check is caught and named: a wrong trial balance control at an early
// year-end, a payment applied to the wrong invoice (A/R per customer still
// ties; the open-document check names both invoices), a date, a class, a
// reconciled flag and a number the mapper got wrong (four digest mismatches,
// the four original checks still zero), a wrong per-agency sales tax control,
// a wrong reconciled control, a missing required control, a job's row, merged
// accounts, entries not from the import; verify refuses each and accepts the
// clean one. The controls are built here from the package (as the desktop
// builds them from QuickBooks), never from the books.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Decimal } from 'decimal.js';
import { importDigestCanonical, importDigestCanonicalV2, importDigestCanonicalV3, type ImportDigestLine } from '@kis-books/shared';
import { db } from '../db/index.js';
import { companies, importRows, importSessions } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import * as batchService from '../services/imports/import-batch.service.js';
import * as ledger from '../services/ledger.service.js';
import { __tieoutV2Timings } from '../services/imports/import-tieout-v2.service.js';
import { buildSalesTaxLiabilityV2 } from '../services/sales-tax-report.service.js';
import { cashBasisLinesWith, executeCashBasis } from '../services/report.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports, batchRow } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;

async function cleanHistorical(tenantId: string): Promise<void> {
  await db.execute(sql`DELETE FROM reconciliation_lines WHERE reconciliation_id IN (SELECT id FROM reconciliations WHERE tenant_id = ${tenantId})`);
  await db.execute(sql`DELETE FROM reconciliations WHERE tenant_id = ${tenantId}`);
  for (const t of ['sales_tax_payment_lines', 'transaction_tax_lines', 'sales_tax_group_members', 'sales_tax_items', 'sales_tax_agencies',
    'sales_tax_codes', 'bill_payment_applications', 'vendor_credit_applications', 'inventory_movements', 'import_external_ids']) {
    await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE tenant_id = ${tenantId}`);
  }
}

beforeEach(async () => {
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter]], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});
const get = (p: string) => h.request('GET', `/api/v1/imports${p}`, c.token);

type Row = Record<string, unknown>;
interface Pkg { lists: Row[]; txns: Row[]; links: Row[]; controls: Row[] }

// ── The package ───────────────────────────────────────────────────

const L = '2024-06-30';
const DATES = ['2022-12-31', '2023-12-31', L];
const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});
const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});

function lists(): Row[] {
  return [
    acc('A-AR', 'Accounts Receivable', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    // A second A/R account: merges into the company's one A/R account (compared as one row with both ids).
    acc('A-AR2', 'Retail Receivables', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
    acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
    acc('A-STP', 'Sales Tax Payable', 'liability', { qbType: 'OtherCurrentLiability', systemRole: 'sales_tax_payable' }),
    acc('A-UF', 'Undeposited Funds', 'asset', { qbType: 'OtherCurrentAsset', systemRole: 'payments_clearing' }),
    acc('A-RE', 'Retained Earnings', 'equity', { qbType: 'Equity', systemRole: 'retained_earnings' }),
    acc('A-CHK', 'Tie Checking', 'asset', { qbType: 'Bank' }),
    acc('A-SALES', 'Tie Sales', 'revenue'),
    acc('A-EXP', 'Tie Expense', 'expense'),
    acc('A-INV', 'Tie Inventory Asset', 'asset'),
    acc('A-COGS', 'Tie COGS', 'cogs'),
    acc('A-EQ', 'Tie Owner Equity', 'equity'),
    { kind: 'tag_group', sourceType: 'ClassGroup', sourceId: 'Class', name: 'Class', active: true },
    { kind: 'tag', sourceType: 'Class', sourceId: 'T-EAST', name: 'Tie East', groupRef: 'Class', active: true },
    { kind: 'tag', sourceType: 'Class', sourceId: 'T-WEST', name: 'Tie West', groupRef: 'Class', active: true },
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C1', contactType: 'customer', displayName: 'Tie Acme', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Customer', sourceId: 'C2', contactType: 'customer', displayName: 'Tie Birch', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'Tie Vendor', taxAgency: false, active: true },
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'AG1', contactType: 'vendor', displayName: 'Tie State DOR', taxAgency: true, active: true },
    { kind: 'job', sourceType: 'Customer', sourceId: 'J1', customerRef: 'C1', name: 'Tie Acme:Kitchen', active: true },
    { kind: 'name', sourceType: 'Employee', sourceId: 'EMP1', displayName: 'Tie Employee', active: true },
    { kind: 'tax_rate', sourceType: 'Item', sourceId: 'TR1', name: 'Tie State 6', ratePercent: '6', agencyRef: 'AG1', active: true },
    { kind: 'item', sourceType: 'Item', sourceId: 'I-PART', name: 'Tie Widget', itemType: 'inventory_part', qbType: 'ItemInventory',
      incomeAccountRef: 'A-SALES', assetAccountRef: 'A-INV', cogsAccountRef: 'A-COGS', expenseAccountRef: 'A-COGS', purchaseCost: '10', active: true },
  ];
}

/** The source books: 2022-01-02 to 2024-06-30, calendar fiscal years (control dates 2022-12-31, 2023-12-31, L). */
function sourceTxns(): Row[] {
  return [
    txn('E0', 'journal_entry', 'GeneralJournal', '2022-01-02', { lines: [ln('A-CHK', '1000.00'), ln('A-EQ', '-1000.00')] }),
    txn('INV1', 'invoice', 'Invoice', '2022-03-01', {
      contactRef: 'C1', number: '1001', lines: [ln('A-AR', '106.00'), ln('A-SALES', '-100.00', { tagRef: 'T-EAST' }), ln('A-STP', '-6.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '6.00', base: '100.00' }],
    }),
    txn('PAY1', 'customer_payment', 'ReceivePayment', '2022-04-01', { contactRef: 'C1', lines: [ln('A-UF', '106.00'), ln('A-AR', '-106.00')] }),
    txn('DEP1', 'deposit', 'Deposit', '2022-04-02', { lines: [ln('A-CHK', '106.00', { reconciled: true }), ln('A-UF', '-106.00')] }),
    txn('BILL1', 'bill', 'Bill', '2022-05-01', {
      contactRef: 'V1', number: 'V-1', lines: [ln('A-INV', '50.00', { itemRef: 'I-PART', qty: '5', rate: '10' }), ln('A-AP', '-50.00')],
    }),
    txn('INV2', 'invoice', 'Invoice', '2022-11-15', { contactRef: 'J1', number: '1002', lines: [ln('A-AR', '200.00'), ln('A-SALES', '-200.00')] }),
    txn('INV3', 'invoice', 'Invoice', '2023-02-01', { contactRef: 'C1', number: '1003', lines: [ln('A-AR', '100.00'), ln('A-SALES', '-100.00')] }),
    txn('INV4', 'invoice', 'Invoice', '2023-02-15', { contactRef: 'C1', number: '1004', lines: [ln('A-AR', '100.00'), ln('A-SALES', '-100.00')] }),
    txn('PAY2', 'customer_payment', 'ReceivePayment', '2023-03-01', { contactRef: 'C1', lines: [ln('A-UF', '60.00'), ln('A-AR', '-60.00')] }),
    // Separators and a non-ASCII letter in the number: the SQL form escapes exactly as the shared serializer.
    txn('CHK1', 'journal_entry', 'Check', '2023-03-10', {
      contactRef: 'V1', number: 'A|1,2;3+4%5 ü', lines: [ln('A-EXP', '30.00', { tagRef: 'T-WEST', contactRef: 'V1' }), ln('A-CHK', '-30.00', { reconciled: true })],
    }),
    txn('JE2', 'journal_entry', 'GeneralJournal', '2023-04-01', { number: 'J-2', lines: [ln('A-AR2', '20.00', { contactRef: 'C2' }), ln('A-SALES', '-20.00')] }),
    txn('STP1', 'journal_entry', 'SalesTaxPaymentCheck', '2023-05-01', {
      contactRef: 'AG1', lines: [ln('A-STP', '6.00'), ln('A-CHK', '-6.00')], tax: [{ kind: 'paid', taxItemRef: 'TR1', agencyRef: 'AG1', amount: '6.00' }],
    }),
    txn('INV5', 'invoice', 'Invoice', '2023-06-01', {
      contactRef: 'C2', number: '1005', lines: [ln('A-AR', '53.00'), ln('A-SALES', '-50.00'), ln('A-STP', '-3.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '3.00', base: '50.00' }],
    }),
    txn('BP1', 'bill_payment', 'BillPaymentCheck', '2023-06-15', {
      contactRef: 'V1', number: '5001', lines: [ln('A-AP', '50.00'), ln('A-CHK', '-50.00', { reconciled: true })],
    }),
    txn('PR1', 'journal_entry', 'Paycheck', '2023-07-01', { lines: [ln('A-EXP', '40.00', { contactRef: 'EMP1' }), ln('A-CHK', '-40.00')] }),
    // A journal entry to Sales Tax Payable with no tax rows (U-276 review M1): unassigned, counted.
    txn('JEM1', 'journal_entry', 'GeneralJournal', '2023-08-01', { lines: [ln('A-EXP', '2.00'), ln('A-STP', '-2.00')] }),
    txn('VOID1', 'invoice', 'Invoice', '2023-09-01', { contactRef: 'C2', number: '1006', voided: true, lines: [ln('A-AR', '0.00'), ln('A-SALES', '0.00')] }),
    txn('INV6', 'invoice', 'Invoice', '2024-02-01', {
      contactRef: 'C2', number: '1007', lines: [ln('A-AR', '80.00'), ln('A-SALES', '-80.00', { tagRef: 'T-EAST', itemRef: 'I-PART', qty: '3', rate: '26.6667' }),
        ln('A-COGS', '30.00', { itemRef: 'I-PART' }), ln('A-INV', '-30.00', { itemRef: 'I-PART' })],
    }),
    txn('BILL2', 'bill', 'Bill', '2024-03-01', { contactRef: 'V1', number: 'V-2', lines: [ln('A-EXP', '70.00'), ln('A-AP', '-70.00')] }),
    // QuickBooks' own gap between the inventory asset and its valuation.
    txn('JEINV', 'journal_entry', 'GeneralJournal', L, { lines: [ln('A-INV', '5.00'), ln('A-EQ', '-5.00')] }),
  ];
}

function sourceLinks(payTo = 'INV3'): Row[] {
  return [
    { kind: 'ar', fromRef: 'PAY1', toRef: 'INV1', amount: '106.00', date: '2022-04-01' },
    { kind: 'deposit', fromRef: 'PAY1', toRef: 'DEP1', amount: '106.00', date: '2022-04-02' },
    { kind: 'ar', fromRef: 'PAY2', toRef: payTo, amount: '60.00', date: '2023-03-01' },
    { kind: 'ap', fromRef: 'BP1', toRef: 'BILL1', amount: '50.00', date: '2023-06-15' },
  ];
}

// ── Controls, as the desktop builds them (from the source, never from the books) ──

const D = (x: unknown) => new Decimal(String(x ?? '0'));
const BS = new Set(['asset', 'liability', 'equity']);
const fyStart = (d: string) => `${d.slice(0, 4)}-01-01`;

function accountsOf(p: Pkg) { return new Map(p.lists.filter((r) => r['kind'] === 'account').map((r) => [r['sourceId'] as string, r])); }

/** Trial balance per source account on a date as QuickBooks reports it: P&L fiscal year to date, earlier income in retained earnings. */
function tbControls(p: Pkg, asOf: string): Row[] {
  const acct = accountsOf(p);
  const by = new Map<string, Decimal>();
  const re = [...acct.values()].find((a) => a['systemRole'] === 'retained_earnings')!['sourceId'] as string;
  for (const t of p.txns) {
    if ((t['date'] as string) > asOf || t['voided']) continue;
    for (const l of t['lines'] as Row[]) {
      const a = l['accountRef'] as string;
      const pl = !BS.has(acct.get(a)!['accountType'] as string);
      const k = pl && (t['date'] as string) < fyStart(asOf) ? re : a;
      by.set(k, (by.get(k) ?? D(0)).plus(D(l['amount'])));
    }
  }
  return [...by].filter(([, v]) => !v.isZero()).map(([k, v]) => ({ kind: 'trial_balance', asOf, key: k, amount: v.toFixed(2) }));
}

/** A/R per customer or job (job rows carry the customer as parentKey) and A/P per vendor: the aging totals. */
function agingControls(p: Pkg, asOf: string): Row[] {
  const acct = accountsOf(p);
  const job = new Map(p.lists.filter((r) => r['kind'] === 'job').map((r) => [r['sourceId'] as string, r['customerRef'] as string]));
  const ar = new Map<string, Decimal>(), ap = new Map<string, Decimal>();
  for (const t of p.txns) {
    if ((t['date'] as string) > asOf || t['voided']) continue;
    for (const l of t['lines'] as Row[]) {
      const role = acct.get(l['accountRef'] as string)!['systemRole'];
      const name = (l['contactRef'] ?? t['contactRef']) as string;
      if (role === 'accounts_receivable') ar.set(name, (ar.get(name) ?? D(0)).plus(D(l['amount'])));
      if (role === 'accounts_payable') ap.set(name, (ap.get(name) ?? D(0)).minus(D(l['amount'])));
    }
  }
  const rows = (kind: string, m: Map<string, Decimal>) => [...m].filter(([, v]) => !v.isZero())
    .map(([k, v]) => ({ kind, asOf, key: k, ...(job.has(k) ? { parentKey: job.get(k) } : {}), amount: v.toFixed(2) }));
  return [...rows('ar_aging', ar), ...rows('ap_aging', ap)];
}

function txnCountControls(p: Pkg, asOf: string): Row[] {
  const by = new Map<string, number>();
  for (const t of p.txns) if ((t['date'] as string) <= asOf) by.set(t['origType'] as string, (by.get(t['origType'] as string) ?? 0) + 1);
  return [...by].map(([k, n]) => ({ kind: 'txn_count', asOf, key: k, count: n }));
}

/** Document types whose form lines keep an inventory part (inventory-costing INVENTORY_DOCUMENT_TYPES). */
const STOCK_DOC_TYPES = new Set(['bill', 'expense', 'vendor_credit', 'invoice', 'cash_sale', 'credit_memo', 'inventory_adjustment']);

/**
 * The per-transaction digests from the source books (packages/shared import-digest; key sets as the desktop derives
 * them). Version 2 (U-315) adds each line's item and quantity where the engine keeps the item.
 */
function digestControls(p: Pkg, version: 1 | 2 | 3 = 1): Row[] {
  const acct = accountsOf(p);
  const sets = new Map<string, string[]>();
  const byRole = new Map<string, string[]>();
  for (const a of acct.values()) if (a['systemRole']) byRole.set(a['systemRole'] as string, [...(byRole.get(a['systemRole'] as string) ?? []), a['sourceId'] as string]);
  const invAccts = p.lists.filter((r) => r['kind'] === 'item' && r['itemType'] === 'inventory_part').map((r) => r['assetAccountRef'] as string);
  for (const a of acct.values()) {
    const id = a['sourceId'] as string;
    sets.set(`a:${id}`, invAccts.includes(id) ? invAccts : a['systemRole'] ? byRole.get(a['systemRole'] as string)! : [id]);
  }
  for (const r of p.lists) {
    if (r['kind'] === 'contact') {
      const jobs = p.lists.filter((j) => j['kind'] === 'job' && j['customerRef'] === r['sourceId']).map((j) => j['sourceId'] as string);
      sets.set(`c:${r['sourceId']}`, [r['sourceId'] as string, ...jobs]);
      for (const j of jobs) sets.set(`c:${j}`, [r['sourceId'] as string, ...jobs]);
    }
    if (r['kind'] === 'name') sets.set(`c:${r['sourceId']}`, []);
    if (r['kind'] === 'tag') sets.set(`t:${r['sourceId']}`, [r['sourceId'] as string]);
  }
  const bank = (a: string) => ['Bank', 'CreditCard'].includes(acct.get(a)!['qbType'] as string);
  return p.txns.map((t) => {
    const lines: ImportDigestLine[] = (t['lines'] as Row[]).map((l) => {
      const a = l['accountRef'] as string;
      const role = acct.get(a)!['systemRole'];
      // An A/R or A/P line with no name takes the transaction's (typed documents).
      const arAp = role === 'accounts_receivable' || role === 'accounts_payable';
      // U-331 (version 3): a purchase line naming the transaction's own vendor or payee (same source id) posts with no name.
      const own = version === 3 && !arAp && l['contactRef'] !== undefined && l['contactRef'] === t['contactRef']
        && ['bill', 'vendor_credit', 'expense'].includes(t['type'] as string);
      const name = own ? undefined : (l['contactRef'] as string | undefined)
        ?? (arAp && t['type'] !== 'journal_entry' ? t['contactRef'] as string : undefined);
      const item = l['itemRef'] ? p.lists.find((r) => r['kind'] === 'item' && r['sourceId'] === l['itemRef']) : undefined;
      const kept = !!item && (item['itemType'] !== 'inventory_part' || (STOCK_DOC_TYPES.has(t['type'] as string) && !l['lineRole']));
      return {
        account: sets.get(`a:${a}`)!, name: name ? sets.get(`c:${name}`)! : [], tag: l['tagRef'] ? sets.get(`t:${l['tagRef']}`)! : [],
        amount: l['amount'] as string, reconciled: l['reconciled'] === true && bank(a),
        ...(version !== 1 ? { item: kept ? [item['sourceId'] as string] : [], qty: kept ? (l['qty'] as string | undefined) ?? null : null } : {}),
      };
    });
    const canonical = (version === 3 ? importDigestCanonicalV3 : version === 2 ? importDigestCanonicalV2 : importDigestCanonical)({
      sourceId: t['sourceId'] as string, sourceType: t['origType'] as string, date: t['date'] as string,
      number: (t['number'] as string | undefined) ?? null, voided: t['voided'] === true, lines,
    });
    return { kind: 'digest', asOf: L, key: t['sourceId'], sha256: crypto.createHash('sha256').update(canonical, 'utf8').digest('hex') };
  });
}

function reconciledControls(p: Pkg): Row[] {
  const acct = accountsOf(p);
  const by = new Map<string, { date: string; sum: Decimal; n: number }>();
  for (const t of p.txns) {
    for (const l of t['lines'] as Row[]) {
      const a = l['accountRef'] as string;
      if (l['reconciled'] !== true || !['Bank', 'CreditCard'].includes(acct.get(a)!['qbType'] as string)) continue;
      const e = by.get(a) ?? { date: '', sum: D(0), n: 0 };
      by.set(a, { date: (t['date'] as string) > e.date ? t['date'] as string : e.date, sum: e.sum.plus(D(l['amount'])), n: e.n + 1 });
    }
  }
  return [...by].map(([k, v]) => ({ kind: 'reconciled', asOf: v.date, key: k, amount: v.sum.toFixed(2), count: v.n }));
}

/** Every control of the source books. Hand figures: open documents, valuation and the sales tax liability at L. */
function controlsOf(p: Pkg, openTo: { INV3: string; INV4: string } = { INV3: '40.00', INV4: '100.00' }): Row[] {
  return [
    ...DATES.flatMap((d) => [...tbControls(p, d), ...agingControls(p, d), ...txnCountControls(p, d)]),
    { kind: 'inventory_valuation', asOf: L, key: 'I-PART', quantity: '2', amount: '20.00' },
    { kind: 'open_doc', asOf: L, key: 'INV2', amount: '200.00' },
    { kind: 'open_doc', asOf: L, key: 'INV3', amount: openTo.INV3 },
    { kind: 'open_doc', asOf: L, key: 'INV4', amount: openTo.INV4 },
    { kind: 'open_doc', asOf: L, key: 'INV5', amount: '53.00' },
    { kind: 'open_doc', asOf: L, key: 'INV6', amount: '80.00' },
    { kind: 'open_doc', asOf: L, key: 'BILL2', amount: '70.00' },
    // Per tax item, the agency as parentKey: collected 6 + 3, paid 6.
    { kind: 'sales_tax_liability', asOf: L, key: 'TR1', parentKey: 'AG1', amount: '3.00' },
    ...reconciledControls(p),
    ...digestControls(p),
  ];
}

function cleanPackage(): Pkg {
  const p: Pkg = { lists: lists(), txns: sourceTxns(), links: sourceLinks(), controls: [] };
  p.controls = controlsOf(p);
  return p;
}

// ── Staging, committing, tie-out ──────────────────────────────────

async function stage(batchId: string, p: Pkg, size = 500): Promise<void> {
  let seq = 0;
  for (const type of ['lists', 'txns', 'links', 'controls'] as const) {
    for (let i = 0; i < p[type].length; i += size) {
      const part = { type, rows: p[type].slice(i, i + size) };
      const sha256 = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
      const r = await post(`/batches/${batchId}/stage`, { seq: seq++, sha256, part });
      expect(r.status, JSON.stringify(r.json).slice(0, 2000)).toBe(200);
    }
  }
}

async function importPackage(p: Pkg, options: Row = {}): Promise<string> {
  await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  const r = await post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}`, ...options },
  }, null);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const batchId = r.json['batch']['id'] as string;
  await stage(batchId, p);
  const cm = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
  expect(cm.status, JSON.stringify(cm.json)).toBe(202);
  await batchService.__batchJobs.last;
  const row = await batchRow(batchId);
  expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
  return batchId;
}

type Check = { check: string; required: boolean; status: string; code: string | null; differenceCount: number; dates: Array<{ asOf: string; status: string }>; differences: Array<Record<string, unknown>> };

async function tieout(batchId: string) {
  const r = await post(`/batches/${batchId}/tieout`, {});
  expect(r.status, JSON.stringify(r.json).slice(0, 3000)).toBe(200);
  const t = r.json as { version: number; allZero: boolean; checks: Check[]; differenceCount: number; missingCount: number } & Record<string, unknown>;
  const check = (name: string) => t.checks.find((x) => x.check === name)!;
  const statuses = Object.fromEntries(t.checks.map((x) => [x.check, x.status]));
  return { t, check, statuses };
}

const ALL_MATCH = {
  whole_company: 'match', trial_balance: 'match', ar_aging: 'match', ap_aging: 'match', inventory: 'match', open_doc: 'match',
  sales_tax_owed: 'match', sales_tax_unassigned: 'match', reconciled: 'match', digest: 'match', outside_entries: 'match', txn_count: 'match',
  cash_pl: 'not_supplied',
};

/** sourceId -> engine id. */
async function extIds(): Promise<Map<string, string>> {
  const r = await db.execute(sql`SELECT source_id, entity_id::text AS id FROM import_external_ids WHERE tenant_id = ${c.tenantId} AND company_id = ${c.companyId}`);
  return new Map((r.rows as Array<{ source_id: string; id: string }>).map((x) => [x.source_id, x.id]));
}

/** Rewrites staged controls (a control a commit check would refuse can only be wrong after the commit). */
async function editControls(batchId: string, edit: (r: Row) => Row | null): Promise<void> {
  const [s] = await db.select({ id: importSessions.id }).from(importSessions).where(eq(importSessions.batchId, batchId));
  const chunks = await db.select({ rowNo: importRows.rowNo, data: importRows.data }).from(importRows).where(eq(importRows.sessionId, s!.id));
  for (const ch of chunks) {
    const d = ch.data as { type: string; rows: Row[] };
    if (d.type !== 'controls') continue;
    const rows = d.rows.map(edit).filter((x): x is Row => x !== null);
    await db.execute(sql`UPDATE import_rows SET data = ${JSON.stringify({ ...d, rows })}::jsonb WHERE session_id = ${s!.id}::uuid AND row_no = ${ch.rowNo}`);
  }
}

async function verify(batchId: string) { return post(`/batches/${batchId}/verify`, {}); }

// ── Tests ─────────────────────────────────────────────────────────

describe('import tie-out v2 at every control date (U-309)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-tieout-v2');
  });

  it('a clean import matches every required check at both year-ends and the last date, and verifies', async () => {
    const batchId = await importPackage(cleanPackage());
    const { t, check, statuses } = await tieout(batchId);
    expect(t.version).toBe(2);
    expect(t['controlDates']).toEqual([
      { asOf: '2022-12-31', fiscalYearEnd: true }, { asOf: '2023-12-31', fiscalYearEnd: true }, { asOf: L, fiscalYearEnd: false },
    ]);
    expect(statuses).toEqual(ALL_MATCH);
    expect([t.allZero, t.differenceCount, t.missingCount, t['books']]).toEqual([true, 0, 0, 'company']);
    for (const name of ['trial_balance', 'ar_aging', 'ap_aging']) expect(check(name).dates.map((d) => d.asOf), name).toEqual(DATES);
    expect(check('cash_pl').required).toBe(false);
    expect(check('txn_count').required).toBe(false);
    const ids = await extIds();
    const info = t['info'] as Record<string, unknown>;
    // M1: the journal entry to Sales Tax Payable with no tax rows is counted (and is the unassigned 2.00).
    expect(info['salesTaxPayableWithoutTaxRows']).toEqual({ count: 1, amountExact: '2.00' });
    expect(check('sales_tax_unassigned').dates[0]).toMatchObject({ sourceTotalExact: '2.00', booksTotalExact: '2.00' });
    // Owed per agency is the Sales Tax Liability report's (accrual, as of L).
    const liab = await buildSalesTaxLiabilityV2(c.tenantId, L, L, c.companyId, { basis: 'accrual' });
    expect(liab.agencies.map((a) => a.totals.owedAtEnd)).toEqual(['3.00']);
    expect(liab.balanceCheck?.stpBalance).toBe('5.00');
    expect(check('sales_tax_owed').dates[0]).toMatchObject({ status: 'match', sourceTotalExact: '3.00', booksTotalExact: '3.00' });
    expect(info['historyInventoryAtLast']).toMatchObject({ booksExact: '5.00' });
    expect(info['entriesNotFromImport']).toBe(0);
    expect(info['openingReconciliations']).toEqual({ accounts: 1, lines: 3, otherAccountLines: 0 });
    // The key sets: the merged A/R accounts, the customer with its job, the inventory group.
    const sets = (info['keySets'] as Array<{ entityKind: string; entityId: string; group: string | null; sourceKeys: string[] }>);
    expect(sets).toEqual(expect.arrayContaining([
      { entityKind: 'account', entityId: ids.get('A-AR'), group: null, sourceKeys: ['A-AR', 'A-AR2'] },
      { entityKind: 'contact', entityId: ids.get('C1'), group: null, sourceKeys: ['C1', 'J1'] },
      expect.objectContaining({ entityKind: 'account', group: 'inventory', sourceKeys: ['A-INV'] }),
    ]));

    // GET shows the summary; verify accepts and keeps it; the controls are gone; verify again answers the same.
    const g = await get(`/batches/${batchId}`);
    expect(g.json['batch']['tieout']).toMatchObject({ version: 2, allZero: true, differenceCount: 0 });
    const v = await verify(batchId);
    expect(v.status, JSON.stringify(v.json).slice(0, 2000)).toBe(200);
    expect(v.json['tieout']).toMatchObject({ version: 2, allZero: true, verifiedAt: expect.any(String) });
    const left = await db.execute(sql`SELECT count(*)::int AS n FROM import_rows r JOIN import_sessions s ON s.id = r.session_id WHERE s.batch_id = ${batchId}::uuid`);
    expect((left.rows[0] as { n: number }).n).toBe(0);
    expect((await verify(batchId)).status).toBe(200);
  }, 120_000);

  it('imports-historical-expense-v1: typed checks and card charges keep their parts and tie to the cent; verify accepts', async () => {
    const p = cleanPackage();
    p.lists = [...p.lists, acc('A-CC', 'Tie Visa', 'liability', { qbType: 'CreditCard' })];
    p.txns = [...p.txns,
      // A check that buys 2 parts, takes a 5.00 refund line, and was reconciled (its bank line joins the opening reconciliation).
      txn('CHK9', 'expense', 'Check', '2024-03-05', {
        contactRef: 'V1', number: '2001', header: { isCheck: true, checkNumber: 2001, total: '15.00' },
        lines: [ln('A-CHK', '-15.00', { reconciled: true }), ln('A-INV', '20.00', { itemRef: 'I-PART', qty: '2', rate: '10', tagRef: 'T-WEST' }), ln('A-EXP', '-5.00')],
      }),
      // A duplicate check number (QuickBooks allows it) and a card charge.
      txn('CHK10', 'expense', 'Check', '2024-03-06', { number: '2001', header: { isCheck: true, checkNumber: 2001 }, lines: [ln('A-EXP', '7.00'), ln('A-CHK', '-7.00')] }),
      txn('CC9', 'expense', 'CreditCardCharge', '2024-03-07', { contactRef: 'V1', lines: [ln('A-EXP', '12.34', { contactRef: 'C1' }), ln('A-CC', '-12.34')] }),
      // Paid from two accounts, so its pay-from line can not be told: it posts as a journal entry and still ties.
      txn('CHKJ', 'expense', 'Check', '2024-03-08', { number: '3001', header: { isCheck: true, checkNumber: 3001 },
        lines: [ln('A-EXP', '9.00'), ln('A-CHK', '-4.00'), ln('A-CC', '-5.00')] }),
    ];
    p.controls = controlsOf(p).map((x) => (x['kind'] === 'inventory_valuation' ? { ...x, quantity: '4', amount: '40.00' } : x));
    const batchId = await importPackage(p);
    const { t, statuses } = await tieout(batchId);
    expect(statuses).toEqual(ALL_MATCH);
    expect([t.allZero, t.differenceCount, t.missingCount]).toEqual([true, 0, 0]);
    expect((t['info'] as Record<string, unknown>)['openingReconciliations']).toEqual({ accounts: 1, lines: 4, otherAccountLines: 0 });
    const ids = await extIds();
    const r = await db.execute(sql`SELECT t.txn_type, t.is_check, t.check_number, jl.item_id::text AS item_id, jl.quantity::text AS quantity
      FROM transactions t JOIN journal_lines jl ON jl.transaction_id = t.id AND jl.item_id IS NOT NULL WHERE t.id = ${ids.get('CHK9')}::uuid`);
    expect(r.rows).toEqual([{ txn_type: 'expense', is_check: true, check_number: 2001, item_id: ids.get('I-PART'), quantity: '2.0000' }]);
    const j = await db.execute(sql`SELECT txn_type, txn_number, is_check FROM transactions WHERE id = ${ids.get('CHKJ')}::uuid`);
    expect(j.rows).toEqual([{ txn_type: 'journal_entry', txn_number: '3001', is_check: false }]);
    expect((await verify(batchId)).status).toBe(200);
  }, 120_000);

  it('a wrong trial balance control at the early year-end only differs there, naming the account; verify refuses', async () => {
    const p = cleanPackage();
    p.controls = p.controls.map((x) => (x['kind'] === 'trial_balance' && x['asOf'] === '2022-12-31' && x['key'] === 'A-EQ'
      ? { ...x, amount: D(x['amount']).plus('-0.01').toFixed(2) } : x));
    const batchId = await importPackage(p);
    const { check, statuses } = await tieout(batchId);
    expect(statuses).toEqual({ ...ALL_MATCH, trial_balance: 'differs' });
    expect(check('trial_balance').dates.map((d) => d.status)).toEqual(['differs', 'match', 'match']);
    const ids = await extIds();
    expect(check('trial_balance').differences).toEqual([expect.objectContaining({
      check: 'trial_balance', asOf: '2022-12-31', sourceKeys: ['A-EQ'], entityKind: 'account', entityId: ids.get('A-EQ'), reason: 'differs',
      sourceExact: '-1000.01', booksExact: '-1000.00', diffExact: '0.01',
    })]);
    const v = await verify(batchId);
    expect([v.status, v.json['error']?.code]).toEqual([409, 'TIEOUT_NOT_ZERO']);
    expect(v.json['error']?.details).toMatchObject({
      differenceCount: 1, missingCount: 0, checks: [{ check: 'trial_balance', status: 'differs', differenceCount: 1 }],
      firstDifferences: [{ check: 'trial_balance', asOf: '2022-12-31', sourceKeys: ['A-EQ'], entityId: ids.get('A-EQ'), diffExact: '0.01' }],
    });
    expect((await batchRow(batchId)).verifiedAt).toBeNull();
  }, 120_000);

  it('merged accounts are one row with both ids; the inventory asset accounts one group with Inventory before conversion', async () => {
    const p = cleanPackage();
    p.controls = p.controls.map((x) => {
      if (x['kind'] !== 'trial_balance' || x['asOf'] !== L) return x;
      if (x['key'] === 'A-AR2') return { ...x, amount: '21.00' };
      if (x['key'] === 'A-INV') return { ...x, amount: '24.00' };
      return x;
    });
    const batchId = await importPackage(p);
    const { check } = await tieout(batchId);
    const ids = await extIds();
    const diffs = check('trial_balance').differences;
    expect(diffs).toHaveLength(2);
    expect(diffs).toEqual(expect.arrayContaining([
      expect.objectContaining({ asOf: L, sourceKeys: ['A-AR', 'A-AR2'], entityKind: 'account', entityId: ids.get('A-AR'), diffExact: '-1.00' }),
      expect.objectContaining({ asOf: L, sourceKeys: ['A-INV'], entityKind: 'account_group', entityId: null, group: 'inventory', sourceExact: '24.00', booksExact: '25.00' }),
    ]));
  }, 120_000);

  it('a payment applied to the wrong invoice of the same customer: A/R per customer ties, the open-document check names both invoices', async () => {
    // The mapper linked PAY2 to INV4; QuickBooks applied it to INV3 (its remaining balances say so).
    const p = cleanPackage();
    p.links = sourceLinks('INV4');
    const batchId = await importPackage(p);
    const { check, statuses } = await tieout(batchId);
    expect(statuses).toEqual({ ...ALL_MATCH, open_doc: 'differs' });
    const ids = await extIds();
    expect(check('open_doc').differences.map((d) => [d['sourceKeys'], d['entityId'], d['sourceExact'], d['booksExact']])).toEqual([
      [['INV3'], ids.get('INV3'), '40.00', '100.00'],
      [['INV4'], ids.get('INV4'), '100.00', '40.00'],
    ]);
    // The drill-down lists both.
    const dd = await get(`/batches/${batchId}/transactions?check=open_doc`);
    expect(dd.json['transactions'].map((x: { sourceId: string }) => x.sourceId)).toEqual(['INV3', 'INV4']);
    expect((await verify(batchId)).json['error']?.code).toBe('TIEOUT_NOT_ZERO');
  }, 120_000);

  it('a date, a class, a reconciled flag and a number the mapper got wrong: four digest differences, the original four checks zero', async () => {
    const truth = cleanPackage();
    const p: Pkg = JSON.parse(JSON.stringify(truth)) as Pkg;
    const t = (id: string) => p.txns.find((x) => x['sourceId'] === id)!;
    t('INV3')['date'] = '2023-05-01';
    ((t('INV6')['lines'] as Row[])[1]!)['tagRef'] = 'T-WEST';
    ((t('BP1')['lines'] as Row[])[1]!)['reconciled'] = false;
    t('INV5')['number'] = '1500';
    // What the commit checks follows the mapped rows (the reconciled control is computed from them); the digests are QuickBooks'.
    p.controls = [...truth.controls.filter((x) => x['kind'] !== 'reconciled'), ...reconciledControls(p)];
    const batchId = await importPackage(p);
    const { check, statuses } = await tieout(batchId);
    expect(statuses).toEqual({ ...ALL_MATCH, digest: 'differs' });
    const ids = await extIds();
    const diffs = check('digest').differences;
    // By date in the books, then source id.
    expect(diffs.map((d) => [d['sourceKeys'], d['entityId'], d['reason'], d['date']])).toEqual([
      [['INV3'], ids.get('INV3'), 'differs', '2023-05-01'], [['INV5'], ids.get('INV5'), 'differs', '2023-06-01'],
      [['BP1'], ids.get('BP1'), 'differs', '2023-06-15'], [['INV6'], ids.get('INV6'), 'differs', '2024-02-01'],
    ]);
    // The books' canonical form shows what posted: the client compares it with its own to name the field.
    const canon = Object.fromEntries(diffs.map((d) => [(d['sourceKeys'] as string[])[0], d['booksCanonical'] as string]));
    expect(canon['INV3']).toContain('|2023-05-01|1003|P|');
    expect(canon['INV5']).toContain('|2023-06-01|1500|P|');
    expect(canon['INV6']).toContain('A-SALES,,T-WEST,-80.00,0');
    expect(canon['BP1']).toContain('A-CHK,,,-50.00,0');
    expect(canon['INV3']!.startsWith('v1|INV3|Invoice|')).toBe(true);
    const dd = await get(`/batches/${batchId}/transactions?check=digest`);
    expect(dd.json['transactions'].map((x: { sourceId: string }) => x.sourceId).sort()).toEqual(['BP1', 'INV3', 'INV5', 'INV6']);
    expect(dd.json['total']).toBe(4);
    const v = await verify(batchId);
    expect([v.status, v.json['error']?.code, v.json['error']?.details?.checks]).toEqual([409, 'TIEOUT_NOT_ZERO', [{ check: 'digest', status: 'differs', differenceCount: 4 }]]);
  }, 120_000);

  it('imports-digest-v2: a version 2 batch ties with items and quantities; a changed item or quantity is named; no marker is version 1', async () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-digest-v2');
    const truth = cleanPackage();
    const v2 = (p: Pkg): Pkg => ({ ...p, controls: [...p.controls.filter((x) => x['kind'] !== 'digest'), ...digestControls(p, 2)] });
    const batchId = await importPackage(v2(truth), { digestVersion: 2 });
    const { t, statuses } = await tieout(batchId);
    expect(statuses).toEqual(ALL_MATCH);
    expect(t['digestVersion']).toBe(2);
    const g = await get(`/batches/${batchId}`);
    expect(g.json['batch']['options']).toMatchObject({ digestVersion: 2 });
    // A record whose external id this batch did not stamp (kept from an earlier batch of the scope) keeps its key.
    await db.execute(sql`UPDATE import_external_ids SET import_batch_id = NULL
      WHERE tenant_id = ${c.tenantId} AND company_id = ${c.companyId} AND entity_kind = 'account' AND source_id = 'A-EXP'`);
    expect((await tieout(batchId)).statuses).toEqual(ALL_MATCH);
    expect((await verify(batchId)).status).toBe(200);
  }, 120_000);

  it('imports-digest-v2: a version 2 batch staged with version 1 digests differs on every transaction', async () => {
    const p = cleanPackage();
    const batchId = await importPackage(p, { digestVersion: 2 });
    const { t, check, statuses } = await tieout(batchId);
    expect(t['digestVersion']).toBe(2);
    expect(statuses).toEqual({ ...ALL_MATCH, digest: 'differs' });
    expect(check('digest').differenceCount).toBe(p.txns.length);
    const v = await verify(batchId);
    expect([v.status, v.json['error']?.code]).toEqual([409, 'TIEOUT_NOT_ZERO']);
  }, 120_000);

  it('imports-digest-v2: the mapper\'s item or quantity differs from QuickBooks: 409 on verify naming the transaction; v1 would not see it', async () => {
    const truth = cleanPackage();
    const sourceDigests = digestControls(truth, 2);
    const p: Pkg = JSON.parse(JSON.stringify(truth)) as Pkg;
    const t = (id: string) => p.txns.find((x) => x['sourceId'] === id)!;
    ((t('BILL1')['lines'] as Row[])[0]!)['qty'] = '6';
    ((t('INV6')['lines'] as Row[])[1]!)['itemRef'] = undefined;
    p.controls = [...truth.controls.filter((x) => x['kind'] !== 'digest'), ...sourceDigests];
    const batchId = await importPackage(p, { digestVersion: 2 });
    const { check, statuses } = await tieout(batchId);
    expect(statuses).toEqual({ ...ALL_MATCH, digest: 'differs' });
    const ids = await extIds();
    const diffs = check('digest').differences;
    expect(diffs.map((d) => [d['sourceKeys'], d['entityId'], d['reason']])).toEqual([
      [['BILL1'], ids.get('BILL1'), 'differs'], [['INV6'], ids.get('INV6'), 'differs'],
    ]);
    const canon = Object.fromEntries(diffs.map((d) => [(d['sourceKeys'] as string[])[0], d['booksCanonical'] as string]));
    expect(canon['BILL1']).toContain('A-INV,,,I-PART,6,50.00,0');
    expect(canon['INV6']!.startsWith('v2|INV6|Invoice|')).toBe(true);
    const v = await verify(batchId);
    expect([v.status, v.json['error']?.code]).toEqual([409, 'TIEOUT_NOT_ZERO']);
  }, 120_000);

  it('imports-digest-v2: a batch with no digestVersion (as staged before it) compares version 1 exactly as before', async () => {
    const truth = cleanPackage();
    const p: Pkg = JSON.parse(JSON.stringify(truth)) as Pkg;
    ((p.txns.find((x) => x['sourceId'] === 'BILL1')!['lines'] as Row[])[0]!)['qty'] = '6';
    const batchId = await importPackage(p);
    const { t, statuses } = await tieout(batchId);
    expect(t['digestVersion']).toBe(1);
    // Version 1 has no quantity: the same mapper output ties.
    expect(statuses).toEqual(ALL_MATCH);
    const g = await get(`/batches/${batchId}`);
    expect(g.json['batch']['options']['digestVersion']).toBeUndefined();
    // The books' canonical string is version 1's, exactly (no v2 prefix, no item or quantity fields).
    await editControls(batchId, (x) => (x['kind'] === 'digest' && x['key'] === 'BILL1' ? { ...x, sha256: '0'.repeat(64) } : x));
    const r = await tieout(batchId);
    expect(r.check('digest').differences.map((d) => d['booksCanonical'])).toEqual(['v1|BILL1|Bill|2022-05-01|V-1|P|A-AP,V1,,-50.00,0;A-INV,,,50.00,0']);
  }, 120_000);

  /** U-331: the clean package plus a bill naming its own vendor on its expense line, a check naming a job, and a check to a customer naming it. */
  function v3Package(version: 2 | 3): Pkg {
    const p = cleanPackage();
    p.txns.push(
      txn('BILL3', 'bill', 'Bill', '2024-04-01', { contactRef: 'V1', number: 'B-200', lines: [ln('A-EXP', '25.00', { contactRef: 'V1' }), ln('A-AP', '-25.00')] }),
      txn('CHK3', 'expense', 'Check', '2024-04-02', { contactRef: 'V1', number: '3001', header: { isCheck: true, checkNumber: 3001 },
        lines: [ln('A-EXP', '45.00', { contactRef: 'J1' }), ln('A-CHK', '-45.00')] }),
      txn('CHK4', 'expense', 'Check', '2024-04-03', { contactRef: 'C1', number: '3002', header: { isCheck: true, checkNumber: 3002 },
        lines: [ln('A-EXP', '30.00', { contactRef: 'C1' }), ln('A-CHK', '-30.00')] }),
    );
    p.controls = [...controlsOf(p).filter((x) => x['kind'] !== 'digest'), { kind: 'open_doc', asOf: L, key: 'BILL3', amount: '25.00' },
      ...digestControls(p, version)];
    return p;
  }
  const lineContacts = async (txnId: string) => (await db.execute(sql`SELECT contact_id::text AS c FROM journal_lines
    WHERE tenant_id = ${c.tenantId} AND transaction_id = ${txnId}::uuid ORDER BY line_order`)).rows.map((x) => (x as { c: string | null }).c);

  it('imports-digest-v3: purchase lines naming their own vendor or payee post with no name, a job is kept, and it ties', async () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-digest-v3');
    const batchId = await importPackage(v3Package(3), { digestVersion: 3 });
    const { t, statuses } = await tieout(batchId);
    expect(statuses).toEqual(ALL_MATCH);
    expect(t['digestVersion']).toBe(3);
    const ids = await extIds();
    // The bill's expense line drops the vendor; its A/P line keeps it.
    expect(await lineContacts(ids.get('BILL3')!)).toEqual([null, ids.get('V1')]);
    // A job of a customer is another source id: kept (folded into its customer).
    expect(await lineContacts(ids.get('CHK3')!)).toEqual([ids.get('C1'), null]);
    // A check paid to a customer: its own line loses the customer.
    expect(await lineContacts(ids.get('CHK4')!)).toEqual([null, null]);
    // Journal entries keep their names (CHK1 is staged as one).
    expect(await lineContacts(ids.get('CHK1')!)).toContain(ids.get('V1'));
    expect((await verify(batchId)).status).toBe(200);
  }, 120_000);

  it('imports-digest-v3: a version 2 batch of the same package keeps the vendor on the line and ties as before', async () => {
    const batchId = await importPackage(v3Package(2), { digestVersion: 2 });
    const { t, statuses } = await tieout(batchId);
    expect(statuses).toEqual(ALL_MATCH);
    expect(t['digestVersion']).toBe(2);
    const ids = await extIds();
    expect(await lineContacts(ids.get('BILL3')!)).toEqual([ids.get('V1'), ids.get('V1')]);
    expect((await verify(batchId)).status).toBe(200);
  }, 120_000);

  it('imports-digest-v3: a line name that differs from QuickBooks is named on verify (409)', async () => {
    const truth = v3Package(3);
    const p: Pkg = JSON.parse(JSON.stringify(truth)) as Pkg;
    // The mapper sent the vendor where QuickBooks had the job: it posts with no name, QuickBooks' digest has the job.
    ((p.txns.find((x) => x['sourceId'] === 'CHK3')!['lines'] as Row[])[0]!)['contactRef'] = 'V1';
    const batchId = await importPackage(p, { digestVersion: 3 });
    const { check, statuses } = await tieout(batchId);
    expect(statuses).toEqual({ ...ALL_MATCH, digest: 'differs' });
    const diffs = check('digest').differences;
    expect(diffs.map((d) => d['sourceKeys'])).toEqual([['CHK3']]);
    expect((diffs[0]!['booksCanonical'] as string).startsWith('v3|CHK3|Check|2024-04-02|3001|P|')).toBe(true);
    const v = await verify(batchId);
    expect([v.status, v.json['error']?.code]).toEqual([409, 'TIEOUT_NOT_ZERO']);
  }, 120_000);

  it('a wrong per-agency sales tax control names the agency; a wrong reconciled control names the account', async () => {
    const batchId = await importPackage(cleanPackage());
    await editControls(batchId, (x) => {
      if (x['kind'] === 'sales_tax_liability') return { ...x, amount: '3.50' };
      if (x['kind'] === 'reconciled') return { ...x, amount: '25.00' };
      return x;
    });
    const { check, statuses } = await tieout(batchId);
    expect(statuses).toEqual({ ...ALL_MATCH, sales_tax_owed: 'differs', sales_tax_unassigned: 'differs', reconciled: 'differs' });
    const ids = await extIds();
    expect(check('sales_tax_owed').differences).toEqual([expect.objectContaining({
      sourceKeys: ['AG1'], entityKind: 'agency', sourceExact: '3.50', booksExact: '3.00', diffExact: '-0.50',
    })]);
    expect(check('sales_tax_owed').differences[0]!['entityId']).toEqual(expect.any(String));
    expect(check('reconciled').differences).toEqual([expect.objectContaining({
      sourceKeys: ['A-CHK'], entityKind: 'account', entityId: ids.get('A-CHK'), sourceExact: '25.00', booksExact: '26.00', sourceCount: 3, booksCount: 3,
    })]);
    expect((await verify(batchId)).json['error']?.code).toBe('TIEOUT_NOT_ZERO');
  }, 120_000);

  it('a job row rolls up to its customer: a wrong job figure names the customer with its job', async () => {
    const p = cleanPackage();
    p.controls = p.controls.map((x) => (x['kind'] === 'ar_aging' && x['key'] === 'J1' && x['asOf'] === '2023-12-31' ? { ...x, amount: '199.00' } : x));
    expect(p.controls.filter((x) => x['kind'] === 'ar_aging' && x['asOf'] === '2023-12-31' && ['C1', 'J1'].includes(x['key'] as string)))
      .toEqual([expect.objectContaining({ key: 'C1', amount: '140.00' }), expect.objectContaining({ key: 'J1', parentKey: 'C1', amount: '199.00' })]);
    const batchId = await importPackage(p);
    const { check, statuses } = await tieout(batchId);
    expect(statuses).toEqual({ ...ALL_MATCH, ar_aging: 'differs' });
    const ids = await extIds();
    expect(check('ar_aging').differences).toEqual([expect.objectContaining({
      asOf: '2023-12-31', sourceKeys: ['C1', 'J1'], entityKind: 'contact', entityId: ids.get('C1'), sourceExact: '339.00', booksExact: '340.00',
    })]);
  }, 120_000);

  it('a missing required control is not acceptable: not_supplied with TIEOUT_CONTROL_MISSING, verify refused', async () => {
    const p = cleanPackage();
    p.controls = p.controls.filter((x) => !(x['kind'] === 'ap_aging' && x['asOf'] === L) && x['kind'] !== 'digest');
    const batchId = await importPackage(p);
    const { t, check, statuses } = await tieout(batchId);
    expect(statuses).toEqual({ ...ALL_MATCH, ap_aging: 'not_supplied', digest: 'not_supplied' });
    expect([t.allZero, t.missingCount]).toEqual([false, 2]);
    expect(check('ap_aging')).toMatchObject({ code: 'TIEOUT_CONTROL_MISSING', dates: [{ status: 'match' }, { status: 'match' }, { asOf: L, status: 'not_supplied' }] });
    const v = await verify(batchId);
    expect([v.status, v.json['error']?.code]).toEqual([409, 'TIEOUT_CONTROL_MISSING']);
    expect(v.json['error']?.details?.missing).toEqual([{ check: 'ap_aging', asOf: L }, { check: 'digest', asOf: L }]);
  }, 120_000);

  it('a digest control for a transaction the books lack, and one transaction without its control, are both named', async () => {
    const batchId = await importPackage(cleanPackage());
    await editControls(batchId, (x) => (x['kind'] === 'digest' && x['key'] === 'JE2' ? { ...x, key: 'JE-GONE' } : x));
    const { check } = await tieout(batchId);
    const ids = await extIds();
    expect(check('digest').differences.map((d) => [d['sourceKeys'], d['entityId'], d['reason']])).toEqual([
      [['JE2'], ids.get('JE2'), 'books_only'], [['JE-GONE'], null, 'source_only'],
    ]);
  }, 120_000);

  it('an entry not from the import dated on or before the last date fails outside_entries; the drill-down lists it', async () => {
    const batchId = await importPackage(cleanPackage());
    const ids = await extIds();
    const posted = await ledger.postTransaction(c.tenantId, {
      txnType: 'journal_entry', txnDate: '2024-05-01', lines: [
        { accountId: ids.get('A-EXP')!, debit: '1.00', credit: '0' }, { accountId: ids.get('A-EQ')!, debit: '0', credit: '1.00' },
      ],
    } as never, c.userId, c.companyId);
    const { t, check, statuses } = await tieout(batchId);
    expect(statuses['outside_entries']).toBe('differs');
    expect(check('outside_entries').differences).toEqual([expect.objectContaining({ entityKind: 'transaction', entityId: posted.id, date: '2024-05-01' })]);
    expect((t['info'] as Record<string, unknown>)['entriesNotFromImport']).toBe(1);
    const dd = await get(`/batches/${batchId}/transactions?check=outside_entries`);
    expect(dd.json['transactions'].map((x: { id: string }) => x.id)).toEqual([posted.id]);
  }, 120_000);

  it('the drill-down filters by account, name, date and source id; an unknown batch is 404', async () => {
    const batchId = await importPackage(cleanPackage());
    const ids = await extIds();
    const q = async (s: string) => (await get(`/batches/${batchId}/transactions?limit=200&${s}`)).json['transactions'].map((x: { sourceId: string }) => x.sourceId);
    expect(await q('sourceId=INV5')).toEqual(['INV5']);
    expect(await q(`accountId=${ids.get('A-STP')}`)).toEqual(['INV1', 'STP1', 'INV5', 'JEM1']);
    expect(await q(`contactId=${ids.get('C1')}&dateFrom=2023-01-01&dateTo=2023-12-31`)).toEqual(['INV3', 'INV4', 'PAY2']);
    expect(await q(`accountId=${ids.get('A-CHK')}&dateTo=2022-12-31`)).toEqual(['E0', 'DEP1']);
    expect((await get(`/batches/${crypto.randomUUID()}/transactions?check=digest`)).status).toBe(404);
  }, 120_000);

  it('a check on a batch that is not a committed package import is 422 TIEOUT_CHECK_UNAVAILABLE', async () => {
    const draft = await post('/batches', {
      sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
      options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}` },
    }, null);
    expect(draft.status, JSON.stringify(draft.json)).toBe(201);
    const r = await get(`/batches/${draft.json['batch']['id']}/transactions?check=digest`);
    expect([r.status, r.json['error']?.code]).toEqual([422, 'TIEOUT_CHECK_UNAVAILABLE']);
    // Without a check, the list answers as before (nothing posted yet).
    expect((await get(`/batches/${draft.json['batch']['id']}/transactions`)).json).toEqual({ transactions: [], nextCursor: null, total: 0 });
  }, 120_000);
});

describe.runIf(process.env['TIEOUT_PERF'] === '1')('tie-out v2 performance (U-309, TIEOUT_PERF=1)', () => {
  it('10,000 transactions at three control dates', async () => {
    const N = 10_000;
    const base = cleanPackage();
    const txns: Row[] = [...base.txns];
    const links: Row[] = [...base.links];
    for (let i = 0; i < N / 2; i++) {
      const d = `${2022 + (i % 2)}-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`;
      const who = i % 3 === 0 ? 'J1' : i % 2 ? 'C1' : 'C2';
      txns.push(txn(`P-INV-${i}`, 'invoice', 'Invoice', d, {
        contactRef: who, number: `P${i}`,
        lines: [ln('A-AR', '106.00'), ln('A-SALES', '-100.00', { tagRef: i % 2 ? 'T-EAST' : 'T-WEST' }), ln('A-STP', '-6.00')],
        tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '6.00', base: '100.00' }],
      }));
      txns.push(txn(`P-PAY-${i}`, 'customer_payment', 'ReceivePayment', d, {
        contactRef: who === 'J1' ? 'C1' : who, lines: [ln('A-UF', '106.00'), ln('A-AR', '-106.00')],
      }));
      links.push({ kind: 'ar', fromRef: `P-PAY-${i}`, toRef: `P-INV-${i}`, amount: '106.00', date: d });
    }
    const p: Pkg = { lists: base.lists, txns, links, controls: [] };
    p.controls = controlsOf(p).map((x) => (x['kind'] === 'sales_tax_liability' ? { ...x, amount: D(x['amount']).plus(N / 2 * 6).toFixed(2) } : x));
    const t0 = Date.now();
    const batchId = await importPackage(p);
    const t1 = Date.now();
    const { t, statuses } = await tieout(batchId);
    const t2 = Date.now();
    const first = { ...__tieoutV2Timings };
    expect(statuses).toEqual(ALL_MATCH);
    expect(t.allZero).toBe(true);
    await tieout(batchId);
    const t3 = Date.now();
    const second = { ...__tieoutV2Timings };
    const v = await verify(batchId);
    const t4 = Date.now();
    expect(v.status).toBe(200);
    // eslint-disable-next-line no-console
    console.log(`U-309 perf: ${txns.length} transactions, ${p.controls.length} controls, ${DATES.length} control dates: `
      + `stage+commit ${((t1 - t0) / 1000).toFixed(1)} s, tie-out ${((t2 - t1) / 1000).toFixed(1)} s, again ${((t3 - t2) / 1000).toFixed(1)} s, `
      + `verify (tie-out + purge) ${((t4 - t3) / 1000).toFixed(1)} s\n first ${JSON.stringify(first)}\n second ${JSON.stringify(second)}`);
  }, 3_600_000);
});

// ── imports-cutoff-v1 (ClientLedger P35.1b E0) ────────────────────

/**
 * A package cut at the 2024 fiscal year start (C = 2024-01-01, C - 1 = 2023-12-31): opening journal entries on C - 1
 * (a synthetic source id each, digest staged; Sales Tax Payable with its adjustment row; the bank as one reconciled
 * line plus its uncleared items), the documents open at C - 1 under their own ids and dates (an invoice from 2022, a
 * credit memo, an unapplied payment, a bill and a vendor credit; each its remaining balance against Opening Balance
 * Equity), and the in-window history linked to them. QuickBooks' figures are given only from C - 1.
 */
const CUT = '2024-01-01';
/** The package's last date (its last in-window transaction). */
const LC = '2024-03-15';
const CUT_DATES = ['2023-12-31', LC];

function cutoffPackage(): Pkg {
  const lists2 = [...lists(), acc('A-OBE', 'Opening Balance Equity', 'equity', { qbType: 'Equity' })];
  const txns: Row[] = [
    // Carried documents: A/R or A/P = the remaining balance at C - 1, the offset on Opening Balance Equity.
    txn('INV-OLD', 'invoice', 'Invoice', '2022-11-10', { contactRef: 'C1', number: '900', lines: [ln('A-AR', '300.00'), ln('A-OBE', '-300.00')] }),
    txn('CM-OLD', 'credit_memo', 'CreditMemo', '2023-12-01', { contactRef: 'C1', number: 'CM-9', lines: [ln('A-AR', '-40.00'), ln('A-OBE', '40.00')] }),
    txn('PAY-OLD', 'customer_payment', 'ReceivePayment', '2023-12-15', { contactRef: 'C2', lines: [ln('A-OBE', '25.00'), ln('A-AR', '-25.00')] }),
    txn('BILL-OLD', 'bill', 'Bill', '2023-12-05', { contactRef: 'V1', number: 'V-9', lines: [ln('A-OBE', '200.00'), ln('A-AP', '-200.00')] }),
    txn('VC-OLD', 'vendor_credit', 'VendorCredit', '2023-12-10', { contactRef: 'V1', lines: [ln('A-AP', '30.00'), ln('A-OBE', '-30.00')] }),
    // Opening entries on C - 1: the bank (one reconciled line, two uncleared), then the rest of the trial balance.
    txn('CL-OPEN-A-CHK', 'journal_entry', 'OpeningBalance', '2023-12-31', {
      lines: [ln('A-CHK', '4800.00', { reconciled: true }), ln('A-CHK', '150.00'), ln('A-CHK', '50.00'), ln('A-OBE', '-5000.00')],
    }),
    txn('CL-OPEN-TB', 'journal_entry', 'OpeningBalance', '2023-12-31', {
      lines: [ln('A-OBE', '5065.00'), ln('A-SALES', '-1000.00'), ln('A-EXP', '400.00'), ln('A-STP', '-9.00'), ln('A-EQ', '-1000.00'), ln('A-RE', '-3456.00')],
      tax: [{ kind: 'adjustment', taxItemRef: 'TR1', agencyRef: 'AG1', amount: '9.00' }],
    }),
    // In the window: a payment of the carried invoice, its deposit, a sale, the old sales tax paid, the carried bill paid with the credit.
    txn('PAY-NEW', 'customer_payment', 'ReceivePayment', '2024-02-01', { contactRef: 'C1', lines: [ln('A-UF', '300.00'), ln('A-AR', '-300.00')] }),
    txn('DEP-NEW', 'deposit', 'Deposit', '2024-02-02', { lines: [ln('A-CHK', '300.00'), ln('A-UF', '-300.00')] }),
    txn('INV-NEW', 'invoice', 'Invoice', '2024-03-01', {
      contactRef: 'C2', number: '1001', lines: [ln('A-AR', '106.00'), ln('A-SALES', '-100.00'), ln('A-STP', '-6.00')],
      tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '6.00', base: '100.00' }],
    }),
    txn('STP-NEW', 'journal_entry', 'SalesTaxPaymentCheck', '2024-03-10', {
      contactRef: 'AG1', lines: [ln('A-STP', '9.00'), ln('A-CHK', '-9.00')], tax: [{ kind: 'paid', taxItemRef: 'TR1', agencyRef: 'AG1', amount: '9.00' }],
    }),
    txn('BP-NEW', 'bill_payment', 'BillPaymentCheck', '2024-03-15', { contactRef: 'V1', number: '5001', lines: [ln('A-AP', '170.00'), ln('A-CHK', '-170.00')] }),
  ];
  const links: Row[] = [
    { kind: 'ar', fromRef: 'PAY-NEW', toRef: 'INV-OLD', amount: '300.00', date: '2024-02-01' },
    { kind: 'deposit', fromRef: 'PAY-NEW', toRef: 'DEP-NEW', amount: '300.00', date: '2024-02-02' },
    { kind: 'ap', fromRef: 'BP-NEW', toRef: 'BILL-OLD', amount: '170.00', date: '2024-03-15' },
    { kind: 'vendor_credit', fromRef: 'VC-OLD', toRef: 'BILL-OLD', inRef: 'BP-NEW', amount: '30.00', date: '2024-03-15' },
  ];
  const p: Pkg = { lists: lists2, txns, links, controls: [] };
  p.controls = [
    ...CUT_DATES.flatMap((d) => [...tbControls(p, d), ...agingControls(p, d), ...txnCountControls(p, d)]),
    { kind: 'open_doc', asOf: LC, key: 'CM-OLD', amount: '-40.00' },
    { kind: 'open_doc', asOf: LC, key: 'INV-NEW', amount: '106.00' },
    // Collected 6 in the window, the 9 carried in paid.
    { kind: 'sales_tax_liability', asOf: LC, key: 'TR1', parentKey: 'AG1', amount: '6.00' },
    ...reconciledControls(p),
    ...digestControls(p),
  ];
  return p;
}

async function createCutoffBatch(options: Row): Promise<{ status: number; json: Record<string, any> }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  // The lists carry an inventory part (no stock in this package): inventory on, as for the other packages here.
  await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  return post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}`, ...options },
  }, null);
}

async function importCutoff(p: Pkg, cutoffDate: string | null): Promise<string> {
  const r = await createCutoffBatch(cutoffDate ? { cutoffDate } : {});
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const batchId = r.json['batch']['id'] as string;
  await stage(batchId, p);
  const cm = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
  expect(cm.status, JSON.stringify(cm.json)).toBe(202);
  await batchService.__batchJobs.last;
  const row = await batchRow(batchId);
  expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
  return batchId;
}

describe('history cutoff (imports-cutoff-v1)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-cutoff-v1');
  });

  it('a cutoff package: carried documents, opening entries and in-window links tie at every date from cutoff - 1, and verify', async () => {
    const p = cutoffPackage();
    const batchId = await importCutoff(p, CUT);
    const { t, check, statuses } = await tieout(batchId);
    expect([t['firstDate'], t['cutoffDate']]).toEqual(['2023-12-31', CUT]);
    expect(t['controlDates']).toEqual([{ asOf: '2023-12-31', fiscalYearEnd: true }, { asOf: LC, fiscalYearEnd: false }]);
    // cash_pl (information): the carried documents post at their own dates against Opening Balance Equity.
    expect(statuses).toEqual({ ...ALL_MATCH, inventory: 'match', cash_pl: 'not_comparable' });
    expect(check('cash_pl').dates.map((d) => d.status)).toEqual(['not_comparable', 'not_comparable']);
    expect([t.allZero, t.differenceCount, t.missingCount]).toEqual([true, 0, 0]);
    for (const name of ['trial_balance', 'ar_aging', 'ap_aging']) expect(check(name).dates.map((d) => d.asOf), name).toEqual(CUT_DATES);
    const ids = await extIds();
    // Opening Balance Equity at C - 1 is QuickBooks' (the carried offsets and the bank offset net out in the opening entry).
    const obe = check('trial_balance').dates[0];
    expect(obe).toMatchObject({ asOf: '2023-12-31', status: 'match' });
    const obeBooks = await db.execute(sql`SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS n FROM journal_lines jl
      JOIN transactions t ON t.id = jl.transaction_id WHERE jl.account_id = ${ids.get('A-OBE')}::uuid AND t.status = 'posted' AND t.txn_date <= '2023-12-31'`);
    expect((obeBooks.rows[0] as { n: string }).n).toBe('0.0000');
    // The carried invoice is settled by the in-window payment; the carried bill by the payment and the credit.
    const open = await db.execute(sql`SELECT t.id::text AS id, t.balance_due::text AS due FROM transactions t WHERE t.id IN (${ids.get('INV-OLD')}::uuid, ${ids.get('BILL-OLD')}::uuid) ORDER BY t.txn_date`);
    expect((open.rows as Array<{ due: string }>).map((x) => x.due)).toEqual(['0.0000', '0.0000']);
    expect((t['info'] as Record<string, unknown>)['openingReconciliations']).toEqual({ accounts: 1, lines: 1, otherAccountLines: 0 });
    expect((await verify(batchId)).status).toBe(200);
  }, 120_000);

  it('without the cutoff the same package is missing QuickBooks\' figures at the carried invoice\'s year-end', async () => {
    const batchId = await importCutoff(cutoffPackage(), null);
    const { t, check } = await tieout(batchId);
    expect([t['firstDate'], t['cutoffDate']]).toEqual(['2022-11-10', null]);
    expect(check('trial_balance').dates.map((d) => [d.asOf, d.status])).toEqual([['2022-12-31', 'not_supplied'], ['2023-12-31', 'match'], [LC, 'match']]);
    expect(t.allZero).toBe(false);
  }, 120_000);

  it('open_doc controls dated cutoff - 1 are compared there; cutoff - 1 stays a control date when the fiscal year start month changes', async () => {
    const p = cutoffPackage();
    const opening = [
      { kind: 'open_doc', asOf: '2023-12-31', key: 'INV-OLD', amount: '300.00' },
      { kind: 'open_doc', asOf: '2023-12-31', key: 'CM-OLD', amount: '-40.00' },
      { kind: 'open_doc', asOf: '2023-12-31', key: 'PAY-OLD', amount: '-25.00' },
      { kind: 'open_doc', asOf: '2023-12-31', key: 'BILL-OLD', amount: '200.00' },
      { kind: 'open_doc', asOf: '2023-12-31', key: 'VC-OLD', amount: '-30.00' },
    ];
    p.controls = [...p.controls, ...opening];
    const batchId = await importCutoff(p, CUT);
    let { t, check, statuses } = await tieout(batchId);
    expect(check('open_doc').dates.map((d) => [d.asOf, d.status])).toEqual([['2023-12-31', 'match'], [LC, 'match']]);
    expect(statuses['open_doc']).toBe('match');
    // The company's fiscal year now starts in July: cutoff - 1 is no longer a year-end, but stays a control date.
    await db.update(companies).set({ fiscalYearStartMonth: 7 }).where(eq(companies.id, c.companyId));
    ({ t, check } = await tieout(batchId));
    expect((t['controlDates'] as Array<{ asOf: string }>).map((d) => d.asOf)).toContain('2023-12-31');
    expect(check('trial_balance').dates.map((d) => d.asOf)).toContain('2023-12-31');
    await db.update(companies).set({ fiscalYearStartMonth: 1 }).where(eq(companies.id, c.companyId));

    // A carried document whose open balance at cutoff - 1 is wrong is named there (a new, empty company).
    c = await h.company();
    const q = cutoffPackage();
    q.controls = [...q.controls, ...opening.map((x) => (x.key === 'INV-OLD' ? { ...x, amount: '299.99' } : x))];
    const b2 = await importCutoff(q, CUT);
    const r2 = await tieout(b2);
    const ids = await extIds();
    expect(r2.check('open_doc').dates.map((d) => [d.asOf, d.status])).toEqual([['2023-12-31', 'differs'], [LC, 'match']]);
    expect(r2.check('open_doc').differences).toEqual([expect.objectContaining({
      asOf: '2023-12-31', sourceKeys: ['INV-OLD'], entityId: ids.get('INV-OLD'), sourceExact: '299.99', booksExact: '300.00', diffExact: '0.01',
    })]);
  }, 180_000);

  it('a trial balance figure 0.01 off at cutoff - 1 names the account; verify refuses', async () => {
    const p = cutoffPackage();
    p.controls = p.controls.map((x) => (x['kind'] === 'trial_balance' && x['asOf'] === '2023-12-31' && x['key'] === 'A-RE'
      ? { ...x, amount: D(x['amount']).plus('0.01').toFixed(2) } : x));
    const batchId = await importCutoff(p, CUT);
    const { check, statuses } = await tieout(batchId);
    expect(statuses['trial_balance']).toBe('differs');
    expect(check('trial_balance').dates.map((d) => [d.asOf, d.status])).toEqual([['2023-12-31', 'differs'], [LC, 'match']]);
    const ids = await extIds();
    expect(check('trial_balance').differences).toEqual([expect.objectContaining({
      check: 'trial_balance', asOf: '2023-12-31', sourceKeys: ['A-RE'], entityKind: 'account', entityId: ids.get('A-RE'), reason: 'differs', diffExact: '-0.01',
    })]);
    const v = await verify(batchId);
    expect([v.status, v.json['error']?.code]).toEqual([409, 'TIEOUT_NOT_ZERO']);
  }, 120_000);

  it('the cutoff is a fiscal year start of a qbd_sdk batch, on or before the day after the last date', async () => {
    const r = await createCutoffBatch({ cutoffDate: '2024-02-01' });
    expect([r.status, r.json['error']?.['code']]).toEqual([422, 'IMPORT_CUTOFF_NOT_FY_START']);
    expect(r.json['error']['details']).toMatchObject({ cutoffDate: '2024-02-01', fiscalYearStartMonth: 1 });
    // The batch's own fiscal year start month decides.
    const ok = await createCutoffBatch({ cutoffDate: '2024-07-01', fiscalYearStartMonth: 7 });
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    const bad = await createCutoffBatch({ cutoffDate: '2024-07-15', fiscalYearStartMonth: 7 });
    expect(bad.json['error']?.['code']).toBe('IMPORT_CUTOFF_NOT_FY_START');
    const notDate = await createCutoffBatch({ cutoffDate: '2024-02-30' });
    expect(notDate.status).toBe(400);
    // A cutoff after the package's last date + 1: refused at commit, the batch stays a draft.
    const late = await createCutoffBatch({ cutoffDate: '2025-01-01' });
    expect(late.status, JSON.stringify(late.json)).toBe(201);
    const batchId = late.json['batch']['id'] as string;
    await stage(batchId, cutoffPackage());
    const cm = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
    expect([cm.status, cm.json['error']?.['code']]).toEqual([422, 'IMPORT_CUTOFF_AFTER_LAST']);
    expect(cm.json['error']['details']).toMatchObject({ cutoffDate: '2025-01-01', lastDate: LC });
    expect((await batchRow(batchId)).status).toBe('draft');
  });
});

// ── U-318 (imports-staged-pii-v1): staged contact details after the commit ──

describe('staged contact details leave the package (U-318, imports-staged-pii-v1)', () => {
  const KEPT = ['kind', 'sourceType', 'sourceId', 'active', 'contactType', 'displayName', 'taxAgency', 'termsRef'];
  /** The clean package with a customer's and a vendor's details from the source. */
  const detailed = (): Pkg => {
    const p = cleanPackage();
    p.lists = p.lists.map((r) => r['sourceId'] === 'C1'
      ? { ...r, companyName: 'Tie Acme LLC', firstName: 'Ann', lastName: 'Lee', email: 'ann@example.test', phone: '555-0100',
        billingLine1: '1 Main St', billingCity: 'Springfield', billingState: 'IL', billingZip: '62701', notes: 'Prefers email' }
      : r['sourceId'] === 'V1' ? { ...r, vendorAccountNumber: 'ACCT-9', is1099Eligible: true } : r);
    return p;
  };
  const stagedContacts = async (batchId: string) => {
    const r = await db.execute(sql`SELECT e AS row FROM import_rows ir JOIN import_sessions s ON s.id = ir.session_id
      CROSS JOIN LATERAL jsonb_array_elements(ir.data->'rows') e
      WHERE s.batch_id = ${batchId}::uuid AND ir.data->>'type' = 'lists' AND e->>'kind' IN ('contact', 'job', 'name')
      ORDER BY e->>'sourceId'`);
    return (r.rows as Array<{ row: Row }>).map((x) => x.row);
  };
  const createDraft = async (p: Pkg): Promise<string> => {
    await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
    const r = await post('/batches', {
      sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
      options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}` },
    }, null);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const batchId = r.json['batch']['id'] as string;
    await stage(batchId, p);
    return batchId;
  };

  it('a successful commit clears them in its transaction: names and refs stay, the contacts keep their details, the tie-out still names people', async () => {
    const batchId = await importPackage(detailed());
    const rows = await stagedContacts(batchId);
    for (const r of rows.filter((x) => x['kind'] === 'contact')) expect(Object.keys(r).filter((k) => !KEPT.includes(k)), String(r['sourceId'])).toEqual([]);
    expect(rows.find((r) => r['sourceId'] === 'C1')).toEqual({
      kind: 'contact', sourceType: 'Customer', sourceId: 'C1', contactType: 'customer', displayName: 'Tie Acme', taxAgency: false, active: true,
    });
    // Jobs and names carry no details: as staged.
    expect(rows.find((r) => r['sourceId'] === 'J1')).toEqual({ kind: 'job', sourceType: 'Customer', sourceId: 'J1', customerRef: 'C1', name: 'Tie Acme:Kitchen', active: true });
    // The contact the commit created has them.
    const ids = await extIds();
    const acme = await db.execute(sql`SELECT email, phone, billing_line1, notes FROM contacts WHERE id = ${ids.get('C1')}::uuid`);
    expect(acme.rows).toEqual([{ email: 'ann@example.test', phone: '555-0100', billing_line1: '1 Main St', notes: 'Prefers email' }]);
    // The result and one audit row say how many (counts only).
    const result = (await batchRow(batchId)).result as { sessions: Record<string, { historical: Record<string, unknown> }> };
    expect(Object.values(result.sessions)[0]!.historical['stagedDetailsCleared']).toEqual({ contacts: 2, chunks: 1 });
    const audit = await db.execute(sql`SELECT after_data AS a FROM audit_log WHERE tenant_id = ${c.tenantId} AND entity_type = 'import_batch'
      AND entity_id = ${batchId}::uuid AND action = 'update'`);
    expect(audit.rows.length).toBe(1);
    expect(JSON.stringify(audit.rows[0])).not.toContain('ann@example.test');
    // The tie-out reads the package as before, and its drill-down names the customers.
    const { statuses } = await tieout(batchId);
    expect(statuses).toEqual(ALL_MATCH);
    expect((await verify(batchId)).status).toBe(200);
    const dd = await get(`/batches/${batchId}/transactions`);
    expect(dd.json['transactions'].map((x: { contactName: string | null }) => x.contactName)).toEqual(expect.arrayContaining(['Tie Acme', 'Tie Vendor']));
  }, 120_000);

  it('a failed commit clears nothing', async () => {
    const p = detailed();
    p.controls = p.controls.map((r) => (r['kind'] === 'reconciled' ? { ...r, amount: '1.23' } : r));
    const batchId = await createDraft(p);
    const cm = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
    expect(cm.status, JSON.stringify(cm.json)).toBe(202);
    await batchService.__batchJobs.last;
    expect((await batchRow(batchId)).status).toBe('failed');
    expect((await stagedContacts(batchId)).find((r) => r['sourceId'] === 'C1')).toMatchObject({ email: 'ann@example.test', notes: 'Prefers email' });
  }, 120_000);

  it('the recovery sweep deletes staged packages left uncommitted for 30 days, with an audit row; newer and committed ones stay', async () => {
    const old = await createDraft(detailed());
    const failed = await createDraft(detailed());
    const recent = await createDraft(detailed());
    const committed = await importPackage(detailed());
    await db.execute(sql`UPDATE import_batches SET status = 'failed' WHERE id = ${failed}::uuid`);
    await db.execute(sql`UPDATE import_batches SET updated_at = now() - interval '31 days' WHERE id IN (${old}::uuid, ${failed}::uuid, ${committed}::uuid)`);
    await db.execute(sql`UPDATE import_batches SET updated_at = now() - interval '29 days' WHERE id = ${recent}::uuid`);
    expect(await batchService.purgeStaleDrafts()).toBe(2);
    const left = await db.execute(sql`SELECT id::text AS id FROM import_batches WHERE tenant_id = ${c.tenantId} ORDER BY id`);
    expect((left.rows as Array<{ id: string }>).map((x) => x.id).sort()).toEqual([recent, committed].sort());
    const rows = await db.execute(sql`SELECT count(*)::int AS n FROM import_sessions WHERE batch_id IN (${old}::uuid, ${failed}::uuid)`);
    expect(rows.rows[0]!['n']).toBe(0);
    expect(await stagedContacts(old)).toEqual([]);
    const audit = await db.execute(sql`SELECT entity_id::text AS id, (after_data #>> '{}')::jsonb->>'reason' AS reason FROM audit_log
      WHERE tenant_id = ${c.tenantId} AND entity_type = 'import_batch' AND action = 'delete' ORDER BY entity_id`);
    expect(audit.rows).toEqual([old, failed].sort().map((id) => ({ id, reason: 'expired' })));
    // A second sweep finds nothing.
    expect(await batchService.purgeStaleDrafts()).toBe(0);
  }, 120_000);

  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-staged-pii-v1');
  });
});

describe('cash-basis check gates verify (U-333, imports-cash-check-v1)', () => {
  /** The books' cash-basis P&L per account (fiscal year to asOf), as source rows keyed by the account's sourceId. */
  async function cashRows(asOf: string): Promise<Row[]> {
    const ids = await extIds();
    const src = new Map([...ids].map(([k, v]) => [v, k]));
    const r = await executeCashBasis(sql`
      WITH ${cashBasisLinesWith(c.tenantId, `${asOf.slice(0, 4)}-01-01`, asOf, c.companyId)}
      SELECT a.id::text AS id,
        COALESCE(SUM(CASE WHEN a.account_type IN ('revenue', 'other_revenue') THEN cb.credit - cb.debit ELSE cb.debit - cb.credit END), 0)::numeric(19,2)::text AS amt
      FROM cb_lines cb JOIN accounts a ON a.id = cb.account_id AND a.tenant_id = ${c.tenantId}
      WHERE a.account_type NOT IN ('asset', 'liability', 'equity') GROUP BY a.id`);
    return (r.rows as Array<{ id: string; amt: string }>).filter((x) => x.amt !== '0.00')
      .map((x) => ({ kind: 'cash_pl', asOf, key: src.get(x.id)!, amount: x.amt }));
  }
  async function withCashRows(batchId: string, change?: (r: Row) => Row): Promise<void> {
    const rows: Row[] = [];
    for (const d of DATES) rows.push(...await cashRows(d));
    await editControls(batchId, (r) => (r['kind'] === 'cash_pl' ? null : r));
    // Append the rows to the first controls chunk.
    const [s] = await db.select({ id: importSessions.id }).from(importSessions).where(eq(importSessions.batchId, batchId));
    const chunks = await db.select({ rowNo: importRows.rowNo, data: importRows.data }).from(importRows).where(eq(importRows.sessionId, s!.id));
    const ch = chunks.find((x) => (x.data as { type: string }).type === 'controls')!;
    const d = ch.data as { type: string; rows: Row[] };
    const extra = change ? rows.map(change) : rows;
    await db.execute(sql`UPDATE import_rows SET data = ${JSON.stringify({ ...d, rows: [...d.rows, ...extra] })}::jsonb WHERE session_id = ${s!.id}::uuid AND row_no = ${ch.rowNo}`);
  }

  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-cash-check-v1');
  });

  it('with cashBasisCheck: required; missing rows are TIEOUT_CONTROL_MISSING; QuickBooks\' figures verify; one changed figure is 409', async () => {
    const batchId = await importPackage(cleanPackage(), { cashBasisCheck: true });
    let { t, check } = await tieout(batchId);
    expect(check('cash_pl')).toMatchObject({ required: true, status: 'not_supplied', code: 'TIEOUT_CONTROL_MISSING' });
    // Every date where the books have cash-basis income or expense is missing (a date with none on either side matches).
    const withFigures: string[] = [];
    for (const d of DATES) if ((await cashRows(d)).length > 0) withFigures.push(d);
    expect(withFigures.length).toBeGreaterThan(0);
    expect([t.allZero, t.missingCount]).toEqual([false, withFigures.length]);
    let v = await verify(batchId);
    expect([v.status, v.json['error']?.code]).toEqual([409, 'TIEOUT_CONTROL_MISSING']);
    expect(v.json['error']?.details?.missing).toEqual(withFigures.map((asOf) => ({ check: 'cash_pl', asOf })));

    // One figure 0.01 off at the middle year-end: differs there only, named; verify refuses.
    let changed = false;
    await withCashRows(batchId, (r) => {
      if (changed || r['asOf'] !== '2023-12-31') return r;
      changed = true;
      return { ...r, amount: new Decimal(r['amount'] as string).plus('0.01').toFixed(2) };
    });
    expect(changed).toBe(true);
    ({ t, check } = await tieout(batchId));
    expect(check('cash_pl').dates.map((d) => d.status)).toEqual(DATES.map((d) => (d === '2023-12-31' ? 'differs' : 'match')));
    expect(check('cash_pl').differences).toHaveLength(1);
    v = await verify(batchId);
    expect([v.status, v.json['error']?.code]).toEqual([409, 'TIEOUT_NOT_ZERO']);
    expect(v.json['error']?.details?.firstDifferences?.[0]).toMatchObject({ check: 'cash_pl', asOf: '2023-12-31', diffExact: '-0.01' });

    // QuickBooks' figures: match at every date and verify.
    await withCashRows(batchId);
    ({ t, check } = await tieout(batchId));
    expect(check('cash_pl')).toMatchObject({ required: true, status: 'match' });
    expect(t.allZero).toBe(true);
    expect((await verify(batchId)).status).toBe(200);
  }, 120_000);

  it('without the option a changed figure is information only and verify accepts', async () => {
    const batchId = await importPackage(cleanPackage());
    await withCashRows(batchId, (r) => ({ ...r, amount: new Decimal(r['amount'] as string).plus('1.00').toFixed(2) }));
    const { t, check } = await tieout(batchId);
    expect(check('cash_pl').required).toBe(false);
    expect(check('cash_pl').differenceCount).toBeGreaterThan(0);
    expect(t.allZero).toBe(true);
    expect((await verify(batchId)).status).toBe(200);
  }, 120_000);

  it('with a cutoff it stays not comparable and information only; only for kind qbd_sdk', async () => {
    const r = await createCutoffBatch({ cutoffDate: CUT, cashBasisCheck: true });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const batchId = r.json['batch']['id'] as string;
    await stage(batchId, cutoffPackage());
    expect((await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' })).status).toBe(202);
    await batchService.__batchJobs.last;
    expect((await batchRow(batchId)).status).toBe('committed');
    const { t, check } = await tieout(batchId);
    expect(check('cash_pl')).toMatchObject({ required: false, status: 'not_comparable' });
    expect(t.allZero).toBe(true);
    const bad = await post('/batches', { sourceSystem: 'quickbooks_desktop', kind: 'single', sessionIds: [crypto.randomUUID()], options: { cashBasisCheck: true } }, null);
    expect(bad.status).toBe(400);
  }, 120_000);
});
