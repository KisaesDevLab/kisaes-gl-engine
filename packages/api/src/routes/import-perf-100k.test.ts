// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// U-319 (ClientLedger P35.1b E6): the 100,000-transaction staged import, end to end: stage, commit, and the tie-out
// v2 with its digest check. Gated by IMPORT_PERF=1 (never in the normal suite); the scheduled workflow
// .github/workflows/import-perf.yml runs it weekly. IMPORT_PERF_N scales the package down for a local try (a multiple
// of 4). Budgets: stage <= 10 min, commit <= 30 min, tie-out <= 2 min; the peak resident set of this process (the
// engine runs in it) is logged.
//
// The package is generated deterministically (no randomness): four years of history (2021-01-01 .. 2024-12-31), in
// turn an invoice (5 lines, a sales tax row), its payment (2 lines, an A/R link), a bill left open (4 lines) and a
// journal entry (5 lines, its bank lines reconciled through mid-2024): N transactions, 4 N lines. Its controls are
// computed from the source rows as the desktop builds them (trial balance, agings and counts at every fiscal
// year-end and the last date; open documents, sales tax, reconciled and the version 1 digest at the last date), so
// the tie-out matches everywhere.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Decimal } from 'decimal.js';
import { importDigestCanonical, type ImportDigestLine } from '@kis-books/shared';
import { db } from '../db/index.js';
import { companies, transactions } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import * as batchService from '../services/imports/import-batch.service.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports, batchRow } from './imports-batch.test-support.js';

const PERF = process.env['IMPORT_PERF'] === '1';
const N = Number(process.env['IMPORT_PERF_N'] ?? 100_000);
const BUDGET = { stageMs: 10 * 60_000, commitMs: 30 * 60_000, tieoutMs: 2 * 60_000 };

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
  if (!PERF) return;
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter]], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => { if (PERF) await h.stop(); });

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});

type Row = Record<string, unknown>;
interface Pkg { lists: Row[]; txns: Row[]; links: Row[]; controls: Row[] }

// ── The package ───────────────────────────────────────────────────

const L = '2024-12-31';
const DATES = ['2021-12-31', '2022-12-31', '2023-12-31', L];
/** Bank lines dated on or before this are reconciled in the source. */
const RECONCILED_THROUGH = '2024-06-30';
const CUSTOMERS = 200;
const VENDORS = 50;
const DAY0 = Date.UTC(2021, 0, 1);
const D = (x: unknown) => new Decimal(String(x ?? '0'));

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
    acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
    acc('A-STP', 'Sales Tax Payable', 'liability', { qbType: 'OtherCurrentLiability', systemRole: 'sales_tax_payable' }),
    acc('A-UF', 'Undeposited Funds', 'asset', { qbType: 'OtherCurrentAsset', systemRole: 'payments_clearing' }),
    acc('A-RE', 'Retained Earnings', 'equity', { qbType: 'Equity', systemRole: 'retained_earnings' }),
    acc('A-CHK', 'Perf Checking', 'asset', { qbType: 'Bank' }),
    acc('A-SALES', 'Perf Sales', 'revenue'),
    acc('A-SVC', 'Perf Service Income', 'revenue'),
    acc('A-OTH', 'Perf Other Income', 'revenue'),
    acc('A-EXP', 'Perf Expense', 'expense'),
    acc('A-EXP2', 'Perf Supplies', 'expense'),
    acc('A-EXP3', 'Perf Freight', 'expense'),
    acc('A-EQ', 'Perf Owner Equity', 'equity'),
    ...Array.from({ length: CUSTOMERS }, (_, k) => (
      { kind: 'contact', sourceType: 'Customer', sourceId: `C${k}`, contactType: 'customer', displayName: `Perf Customer ${k}`, taxAgency: false, active: true })),
    ...Array.from({ length: VENDORS }, (_, k) => (
      { kind: 'contact', sourceType: 'Vendor', sourceId: `V${k}`, contactType: 'vendor', displayName: `Perf Vendor ${k}`, taxAgency: false, active: true })),
    { kind: 'contact', sourceType: 'Vendor', sourceId: 'AG1', contactType: 'vendor', displayName: 'Perf State DOR', taxAgency: true, active: true },
    { kind: 'tax_rate', sourceType: 'Item', sourceId: 'TR1', name: 'Perf State 6', ratePercent: '6', agencyRef: 'AG1', active: true },
  ];
}

/** The i-th transaction's date: N spread evenly over 2021-01-01 .. 2024-12-31 (1,461 days), the first on 2021-01-01 and the last on L. */
const dateOf = (i: number) => new Date(DAY0 + Math.floor((i * 1460) / (N - 1)) * 86_400_000).toISOString().slice(0, 10);

function generate(): Pkg {
  const txns: Row[] = [];
  const links: Row[] = [];
  for (let i = 0; i < N; i++) {
    const d = dateOf(i);
    const g = Math.floor(i / 4);
    switch (i % 4) {
      case 0:
        txns.push(txn(`INV${g}`, 'invoice', 'Invoice', d, {
          contactRef: `C${g % CUSTOMERS}`, number: `${10_000 + g}`,
          lines: [ln('A-AR', '106.00'), ln('A-SALES', '-50.00'), ln('A-SVC', '-30.00'), ln('A-OTH', '-20.00'), ln('A-STP', '-6.00')],
          tax: [{ kind: 'sale', taxItemRef: 'TR1', amount: '6.00', base: '100.00' }],
        }));
        break;
      case 1:
        txns.push(txn(`PAY${g}`, 'customer_payment', 'ReceivePayment', d, {
          contactRef: `C${g % CUSTOMERS}`, lines: [ln('A-UF', '106.00'), ln('A-AR', '-106.00')],
        }));
        links.push({ kind: 'ar', fromRef: `PAY${g}`, toRef: `INV${g}`, amount: '106.00', date: d });
        break;
      case 2:
        txns.push(txn(`BILL${g}`, 'bill', 'Bill', d, {
          contactRef: `V${g % VENDORS}`, number: `B-${g}`,
          lines: [ln('A-EXP', '30.00'), ln('A-EXP2', '15.00'), ln('A-EXP3', '5.00'), ln('A-AP', '-50.00')],
        }));
        break;
      default: {
        const rec = d <= RECONCILED_THROUGH;
        txns.push(txn(`JE${g}`, 'journal_entry', 'GeneralJournal', d, {
          number: `J-${g}`,
          lines: [ln('A-CHK', '100.00', { reconciled: rec }), ln('A-EQ', '-100.00'), ln('A-EXP', '7.00'), ln('A-EXP2', '3.00'),
            ln('A-CHK', '-10.00', { reconciled: rec })],
        }));
      }
    }
  }
  const p: Pkg = { lists: lists(), txns, links, controls: [] };
  p.controls = controlsOf(p);
  return p;
}

// ── Controls from the source rows ─────────────────────────────────

const BS = new Set(['asset', 'liability', 'equity']);

function controlsOf(p: Pkg): Row[] {
  const acct = new Map(p.lists.filter((r) => r['kind'] === 'account').map((r) => [r['sourceId'] as string, r]));
  const out: Row[] = [];
  for (const asOf of DATES) {
    const fy = `${asOf.slice(0, 4)}-01-01`;
    const tb = new Map<string, Decimal>(), ar = new Map<string, Decimal>(), ap = new Map<string, Decimal>(), cnt = new Map<string, number>();
    for (const t of p.txns) {
      const td = t['date'] as string;
      if (td > asOf) continue;
      cnt.set(t['origType'] as string, (cnt.get(t['origType'] as string) ?? 0) + 1);
      for (const l of t['lines'] as Row[]) {
        const a = l['accountRef'] as string;
        const row = acct.get(a)!;
        // QuickBooks' trial balance: P&L fiscal year to date, earlier income in retained earnings.
        const k = !BS.has(row['accountType'] as string) && td < fy ? 'A-RE' : a;
        tb.set(k, (tb.get(k) ?? D(0)).plus(D(l['amount'])));
        const who = (l['contactRef'] ?? t['contactRef']) as string;
        if (row['systemRole'] === 'accounts_receivable') ar.set(who, (ar.get(who) ?? D(0)).plus(D(l['amount'])));
        if (row['systemRole'] === 'accounts_payable') ap.set(who, (ap.get(who) ?? D(0)).minus(D(l['amount'])));
      }
    }
    const nz = (m: Map<string, Decimal>) => [...m].filter(([, v]) => !v.isZero());
    out.push(...nz(tb).map(([k, v]) => ({ kind: 'trial_balance', asOf, key: k, amount: v.toFixed(2) })));
    out.push(...nz(ar).map(([k, v]) => ({ kind: 'ar_aging', asOf, key: k, amount: v.toFixed(2) })));
    out.push(...nz(ap).map(([k, v]) => ({ kind: 'ap_aging', asOf, key: k, amount: v.toFixed(2) })));
    out.push(...[...cnt].map(([k, n]) => ({ kind: 'txn_count', asOf, key: k, count: n })));
  }
  // The bills stay open; every invoice is paid by the payment after it.
  out.push(...p.txns.filter((t) => t['type'] === 'bill').map((t) => ({ kind: 'open_doc', asOf: L, key: t['sourceId'], amount: '50.00' })));
  const invoices = p.txns.filter((t) => t['type'] === 'invoice').length;
  out.push({ kind: 'sales_tax_liability', asOf: L, key: 'TR1', parentKey: 'AG1', amount: D(6).times(invoices).toFixed(2) });
  // Reconciled bank lines: their sum and count, as of the latest one.
  let recSum = D(0), recN = 0, recDate = '';
  for (const t of p.txns) {
    for (const l of t['lines'] as Row[]) {
      if (l['reconciled'] !== true) continue;
      recSum = recSum.plus(D(l['amount']));
      recN++;
      if ((t['date'] as string) > recDate) recDate = t['date'] as string;
    }
  }
  if (recN > 0) out.push({ kind: 'reconciled', asOf: recDate, key: 'A-CHK', amount: recSum.toFixed(2), count: recN });
  // Version 1 digests (packages/shared import-digest): every account its own key set, names from the typed head.
  for (const t of p.txns) {
    const lines: ImportDigestLine[] = (t['lines'] as Row[]).map((l) => {
      const a = l['accountRef'] as string;
      const role = acct.get(a)!['systemRole'];
      const name = (role === 'accounts_receivable' || role === 'accounts_payable') && t['type'] !== 'journal_entry' ? t['contactRef'] as string : undefined;
      return { account: [a], name: name ? [name] : [], tag: [], amount: l['amount'] as string, reconciled: l['reconciled'] === true && a === 'A-CHK' };
    });
    const canonical = importDigestCanonical({
      sourceId: t['sourceId'] as string, sourceType: t['origType'] as string, date: t['date'] as string,
      number: (t['number'] as string | undefined) ?? null, voided: false, lines,
    });
    out.push({ kind: 'digest', asOf: L, key: t['sourceId'], sha256: crypto.createHash('sha256').update(canonical, 'utf8').digest('hex') });
  }
  return out;
}

// ── Peak memory ───────────────────────────────────────────────────

function rssSampler() {
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 500);
  timer.unref();
  return { stop: () => { clearInterval(timer); return Math.max(peak, process.resourceUsage().maxRSS * 1024); } };
}
const mib = (b: number) => `${(b / 1024 / 1024).toFixed(0)} MiB`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

describe.runIf(PERF)('100,000-transaction staged import (U-319, IMPORT_PERF=1)', () => {
  it(`stages, commits and ties out ${N} transactions within budget`, async () => {
    expect(N % 4).toBe(0);
    const rss = rssSampler();
    const tg = Date.now();
    const p = generate();
    const lines = p.txns.reduce((s, t) => s + (t['lines'] as Row[]).length, 0);
    const genMs = Date.now() - tg;
    expect(p.txns.length).toBe(N);

    await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
    const created = await post('/batches', {
      sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
      options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-perf-${N}` },
    }, null);
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const batchId = created.json['batch']['id'] as string;

    // Stage: 500-row chunks (IMPORT_STAGE_MAX_ROWS), in seq order.
    const t0 = Date.now();
    let seq = 0;
    for (const type of ['lists', 'txns', 'links', 'controls'] as const) {
      for (let i = 0; i < p[type].length; i += 500) {
        const part = { type, rows: p[type].slice(i, i + 500) };
        const sha256 = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
        const r = await post(`/batches/${batchId}/stage`, { seq: seq++, sha256, part });
        expect(r.status, JSON.stringify(r.json).slice(0, 2000)).toBe(200);
      }
    }
    const stageMs = Date.now() - t0;

    // Commit.
    const t1 = Date.now();
    const cm = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
    expect(cm.status, JSON.stringify(cm.json)).toBe(202);
    await batchService.__batchJobs.last;
    const row = await batchRow(batchId);
    const commitMs = Date.now() - t1;
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const posted = await db.select({ n: sql<number>`count(*)::int` }).from(transactions)
      .where(and(eq(transactions.companyId, c.companyId), eq(transactions.importBatchId, batchId)));
    expect(posted[0]!.n).toBe(N);

    // Tie-out with the digest check, then verify.
    const t2 = Date.now();
    const to = await post(`/batches/${batchId}/tieout`, {});
    const tieoutMs = Date.now() - t2;
    expect(to.status, JSON.stringify(to.json).slice(0, 3000)).toBe(200);
    const checks = to.json['checks'] as Array<{ check: string; status: string; required: boolean }>;
    const statuses = Object.fromEntries(checks.map((x) => [x.check, x.status]));
    const v = await post(`/batches/${batchId}/verify`, {});
    const peak = rss.stop();

    // eslint-disable-next-line no-console
    console.log(`U-319 perf: ${N} transactions, ${lines} lines, ${p.links.length} links, ${p.controls.length} controls, ${seq} chunks: `
      + `generate ${secs(genMs)}, stage ${secs(stageMs)} (budget ${secs(BUDGET.stageMs)}), commit ${secs(commitMs)} (budget ${secs(BUDGET.commitMs)}), `
      + `tie-out ${secs(tieoutMs)} (budget ${secs(BUDGET.tieoutMs)}), peak RSS ${mib(peak)}\n statuses ${JSON.stringify(statuses)}`);

    expect(checks.filter((x) => x.required && x.status !== 'match').map((x) => [x.check, x.status])).toEqual([]);
    expect(statuses['digest']).toBe('match');
    expect(v.status, JSON.stringify(v.json).slice(0, 2000)).toBe(200);
    expect(stageMs).toBeLessThanOrEqual(BUDGET.stageMs);
    expect(commitMs).toBeLessThanOrEqual(BUDGET.commitMs);
    expect(tieoutMs).toBeLessThanOrEqual(BUDGET.tieoutMs);
  }, 3 * 3_600_000);
});
