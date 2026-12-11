// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// imports-inventory-history-v1 (U-332; ClientLedger P35.1c E3): a qbd_sdk
// batch with options.inventoryHistory turns the source's inventory movements
// into stock-ledger rows on their posted transactions (value given, running
// figures in position order), checks them against the valuation at every date
// it is given, and posts the opening stock at the last date as a GL-only
// journal entry. The ledger is the same as without history; costing after the
// last date starts from its state; history stays frozen.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies, inventoryMovements, transactions } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import { inventoryRouter } from './inventory.routes.js';
import { creditMemosRouter } from './credit-memos.routes.js';
import * as batchService from '../services/imports/import-batch.service.js';
import * as ledger from '../services/ledger.service.js';
import { valuationSummary } from '../services/inventory-report.service.js';
import { rewalkCompany } from '../services/inventory-costing.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runChecks } from '../services/integrity.service.js';
import { reinstateTransaction } from '../services/txn-reinstate.service.js';
import { runExport } from '../services/tenant-portability/export.service.js';
import { runImport } from '../services/tenant-portability/import.service.js';
import { buildPortabilityPlan, scopeSql } from '../services/tenant-portability/plan.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { cleanImports, batchRow } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;

async function cleanHistorical(tenantId: string): Promise<void> {
  await db.execute(sql`DELETE FROM reconciliation_lines WHERE reconciliation_id IN (SELECT id FROM reconciliations WHERE tenant_id = ${tenantId})`);
  await db.execute(sql`DELETE FROM reconciliations WHERE tenant_id = ${tenantId}`);
  for (const t of ['sales_tax_payment_lines', 'transaction_tax_lines', 'sales_tax_group_members', 'sales_tax_items', 'sales_tax_agencies',
    'sales_tax_codes', 'bill_payment_applications', 'vendor_credit_applications', 'inventory_movements', 'import_external_ids',
    'spoiled_check_numbers']) {
    await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE tenant_id = ${tenantId}`);
  }
}

beforeEach(async () => {
  h.extraCleanup = [cleanImports, cleanHistorical];
  await h.start([['/api/v1/imports', importsRouter], ['/api/v1/inventory', inventoryRouter], ['/api/v1/credit-memos', creditMemosRouter]],
    { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

type Row = Record<string, unknown>;
interface Pkg { lists: Row[]; txns: Row[]; links: Row[]; controls: Row[] }

const FYE = '2023-12-31';
const L = '2024-03-31';
const acc = (sourceId: string, name: string, accountType: string, extra: Row = {}): Row => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true, ...extra,
});
const ln = (accountRef: string, amount: string, extra: Row = {}): Row => ({ accountRef, amount, ...extra });
const txn = (sourceId: string, type: string, origType: string, date: string, extra: Row = {}): Row => ({
  sourceId, type, origType, date, voided: false, lines: [], ...extra,
});
const part = (sourceId: string, name: string): Row => ({ kind: 'item', sourceType: 'Item', sourceId, name, itemType: 'inventory_part',
  qbType: 'ItemInventory', incomeAccountRef: 'A-SALES', assetAccountRef: 'A-INV', cogsAccountRef: 'A-COGS', expenseAccountRef: 'A-COGS',
  purchaseCost: '10', active: true });
const mv = (txnRef: string, item: string, asOf: string, quantity: string, amount: string): Row =>
  ({ kind: 'inventory_movement', asOf, key: item, parentKey: txnRef, quantity, amount });
const val = (asOf: string, item: string, quantity: string, amount: string): Row => ({ kind: 'inventory_valuation', asOf, key: item, quantity, amount });

function pkg(): Pkg {
  return {
    lists: [
      acc('A-AR', 'Accounts Receivable', 'asset', { qbType: 'AccountsReceivable', systemRole: 'accounts_receivable' }),
      acc('A-AP', 'Accounts Payable', 'liability', { qbType: 'AccountsPayable', systemRole: 'accounts_payable' }),
      acc('A-CHK', 'IH Checking', 'asset', { qbType: 'Bank' }),
      acc('A-INV', 'IH Inventory Asset', 'asset'),
      acc('A-COGS', 'IH COGS', 'cogs'),
      acc('A-SALES', 'IH Sales', 'revenue'),
      acc('A-SHRINK', 'IH Shrinkage', 'expense'),
      acc('A-EQ', 'IH Equity', 'equity'),
      { kind: 'contact', sourceType: 'Vendor', sourceId: 'V1', contactType: 'vendor', displayName: 'IH Vendor', taxAgency: false, active: true },
      { kind: 'contact', sourceType: 'Customer', sourceId: 'C1', contactType: 'customer', displayName: 'IH Customer', taxAgency: false, active: true },
      part('I-PART', 'IH Widget'), part('I-GAD', 'IH Gadget'),
    ],
    txns: [
      txn('E0', 'journal_entry', 'GeneralJournal', '2023-01-02', { lines: [ln('A-CHK', '5000.00'), ln('A-EQ', '-5000.00')] }),
      txn('BILL1', 'bill', 'Bill', '2023-02-01', { contactRef: 'V1', lines: [ln('A-INV', '100.00', { itemRef: 'I-PART', qty: '10', rate: '10' }), ln('A-AP', '-100.00')] }),
      txn('INV1', 'invoice', 'Invoice', '2023-06-01', { contactRef: 'C1', number: '1', lines: [ln('A-AR', '90.00'),
        ln('A-SALES', '-90.00', { itemRef: 'I-PART', qty: '3', rate: '30' }),
        ln('A-COGS', '30.00', { itemRef: 'I-PART', lineRole: 'cogs' }), ln('A-INV', '-30.00', { itemRef: 'I-PART', lineRole: 'inventory_relief' })] }),
      txn('ADJ1', 'inventory_adjustment', 'InventoryAdjustment', '2023-09-01', { lines: [ln('A-INV', '-10.00', { itemRef: 'I-PART', qty: '-1' }), ln('A-SHRINK', '10.00')] }),
      txn('BILL2', 'bill', 'Bill', '2024-01-15', { contactRef: 'V1', lines: [ln('A-INV', '33.00', { itemRef: 'I-PART', qty: '3', rate: '11' }), ln('A-AP', '-33.00')] }),
      // Sold short: the gadget goes below zero, as QuickBooks allowed.
      txn('INV2', 'invoice', 'Invoice', '2024-02-01', { contactRef: 'C1', number: '2', lines: [ln('A-AR', '50.00'),
        ln('A-SALES', '-50.00', { itemRef: 'I-GAD', qty: '2', rate: '25' }),
        ln('A-COGS', '16.00', { itemRef: 'I-GAD', lineRole: 'cogs' }), ln('A-INV', '-16.00', { itemRef: 'I-GAD', lineRole: 'inventory_relief' })] }),
      // A fallback journal entry (a build) that moved one unit in at a negative value: opposite signs, as given.
      txn('JEX', 'journal_entry', 'BuildAssembly', '2024-03-01', { lines: [ln('A-SHRINK', '1.00'), ln('A-INV', '-1.00')] }),
      txn('E1', 'journal_entry', 'GeneralJournal', L, { lines: [ln('A-CHK', '1.00'), ln('A-EQ', '-1.00')] }),
    ],
    links: [],
    controls: [
      mv('BILL1', 'I-PART', '2023-02-01', '10', '100.00'), mv('INV1', 'I-PART', '2023-06-01', '-3', '-30.00'),
      mv('ADJ1', 'I-PART', '2023-09-01', '-1', '-10.00'), mv('BILL2', 'I-PART', '2024-01-15', '2', '22.00'),
      // Two source rows of one (transaction, item) are summed.
      mv('BILL2', 'I-PART', '2024-01-15', '1', '11.00'),
      mv('INV2', 'I-GAD', '2024-02-01', '-2', '-16.00'), mv('JEX', 'I-GAD', '2024-03-01', '1', '-1.00'),
      val(FYE, 'I-PART', '6', '60.00'),
      val(L, 'I-PART', '9', '93.00'), val(L, 'I-GAD', '-1', '-17.00'),
    ],
  };
}

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});
const call = (method: string, path: string, body?: unknown) =>
  h.request(method, `/api/v1${path}`, c.token, body, method === 'GET' ? {} : { 'Idempotency-Key': key() });

async function importPackage(p: Pkg, options: Row = { inventoryHistory: true }) {
  await db.update(companies).set({ inventoryEnabled: true }).where(eq(companies.id, c.companyId));
  const created = await post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}`, ...options },
  }, null);
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const batchId = created.json['batch']['id'] as string;
  let seq = 0;
  for (const type of ['lists', 'txns', 'links', 'controls'] as const) {
    if (p[type].length === 0) continue;
    const part2 = { type, rows: p[type] };
    const sha256 = crypto.createHash('sha256').update(JSON.stringify(part2)).digest('hex');
    const r = await post(`/batches/${batchId}/stage`, { seq: seq++, sha256, part: part2 });
    expect(r.status, JSON.stringify(r.json).slice(0, 2000)).toBe(200);
  }
  const r = await post(`/batches/${batchId}/commit`, { backupRef: 'before-history.clb' });
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  await batchService.__batchJobs.last;
  return { batchId, row: await batchRow(batchId) };
}

async function extIds(): Promise<Map<string, string>> {
  const r = await db.execute(sql`SELECT source_id, entity_id::text AS id FROM import_external_ids WHERE tenant_id = ${c.tenantId} AND company_id = ${c.companyId}`);
  return new Map((r.rows as Array<{ source_id: string; id: string }>).map((x) => [x.source_id, x.id]));
}

/** Every account's posted balance by name, at each date. */
async function balances(dates: string[]) {
  const out: Record<string, Record<string, string>> = {};
  for (const d of dates) {
    const r = await db.execute(sql`SELECT a.name, SUM(jl.debit - jl.credit)::text AS b FROM journal_lines jl
      JOIN transactions t ON t.id = jl.transaction_id JOIN accounts a ON a.id = jl.account_id
      WHERE jl.tenant_id = ${c.tenantId} AND t.company_id = ${c.companyId} AND t.status = 'posted' AND t.txn_date <= ${d}::date
      GROUP BY a.name HAVING SUM(jl.debit - jl.credit) <> 0 ORDER BY a.name`);
    out[d] = Object.fromEntries((r.rows as Array<{ name: string; b: string }>).map((x) => [x.name, x.b]));
  }
  return out;
}

describe('imports-inventory-history-v1', () => {
  it('posts the history as stock-ledger rows that tie at every date; the ledger is the same as without it', async () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-inventory-history-v1');
    const { batchId, row } = await importPackage(pkg());
    expect([row.status, row.error], JSON.stringify(row.error)).toEqual(['committed', null]);
    const ids = await extIds();
    const id = (k: string) => ids.get(k)!;

    const rows = await db.select().from(inventoryMovements).where(eq(inventoryMovements.companyId, c.companyId));
    const of = (t: string, i: string) => rows.find((m) => m.transactionId === id(t) && m.itemId === id(i))!;
    expect(rows).toHaveLength(6);
    expect([of('BILL1', 'I-PART').kind, of('INV1', 'I-PART').kind, of('ADJ1', 'I-PART').kind, of('INV2', 'I-GAD').kind, of('JEX', 'I-GAD').kind])
      .toEqual(['receipt', 'sale', 'adjust_qty', 'sale', 'adjust_qty']);
    expect(of('BILL2', 'I-PART')).toMatchObject({ quantity: '3.0000', value: '33.0000', runningQty: '9.0000', runningValue: '93.0000' });
    expect(of('JEX', 'I-GAD')).toMatchObject({ quantity: '1.0000', value: '-1.0000', runningQty: '-1.0000', runningValue: '-17.0000' });
    expect(rows.every((m) => m.valueMode === 'given' && m.correction === '0.0000' && m.residual === '0.0000')).toBe(true);
    // Running figures are the sums in the engine's position order.
    const off = await db.execute(sql`SELECT id FROM (SELECT id, running_qty, running_value,
        SUM(quantity) OVER w AS q, SUM(value) OVER w AS v FROM inventory_movements WHERE company_id = ${c.companyId}
        WINDOW w AS (PARTITION BY item_id ORDER BY movement_date, txn_created_at, transaction_id ROWS UNBOUNDED PRECEDING)) x
      WHERE running_qty <> q OR running_value <> v`);
    expect(off.rows).toEqual([]);

    // The valuation at the fiscal year-end and at L is QuickBooks'; before the freeze date the asset accounts and
    // "Inventory before conversion" are compared together.
    const fye = await valuationSummary(c.tenantId, FYE, c.companyId);
    expect(fye.rows.filter((r) => r.value !== '0.00').map((r) => [r.itemId, r.onHand, r.value])).toEqual([[id('I-PART'), '6.0000', '60.00']]);
    expect(fye.accounts.map((a) => a.difference)).toEqual(['0.00']);
    const atL = await valuationSummary(c.tenantId, L, c.companyId);
    expect(atL.rows.filter((r) => r.value !== '0.00').map((r) => [r.itemId, r.onHand, r.value]).sort())
      .toEqual([[id('I-GAD'), '-1.0000', '-17.00'], [id('I-PART'), '9.0000', '93.00']].sort());
    expect(atL.accounts.every((a) => a.difference === '0.00')).toBe(true);

    // The tie-out compares inventory at every control date.
    const t = await post(`/batches/${batchId}/tieout`, {});
    expect(t.status, JSON.stringify(t.json).slice(0, 2000)).toBe(200);
    const inv = (t.json['checks'] as Array<Record<string, any>>).find((x) => x['check'] === 'inventory')!; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(inv['dates'].map((d: Record<string, string>) => [d['asOf'], d['status']])).toEqual([[FYE, 'match'], [L, 'match']]);

    // The opening entry is GL only, and frozen as the opening stock was.
    const [opening] = await db.select().from(transactions).where(and(eq(transactions.companyId, c.companyId), sql`${transactions.memo} LIKE 'Opening inventory%'`));
    expect(opening).toMatchObject({ txnType: 'journal_entry', txnDate: L, sourceId: null });
    expect(rows.some((m) => m.transactionId === opening!.id)).toBe(false);
    await expect(ledger.voidTransaction(c.tenantId, opening!.id, 'test', c.userId)).rejects.toMatchObject({ code: 'INVENTORY_FROZEN_BEFORE' });

    // The ledger is the same as an import of the same package without history.
    const withHistory = await balances([FYE, L]);
    c = await h.company();
    const plain = await importPackage(pkg(), {});
    expect(plain.row.status, JSON.stringify(plain.row.error)).toBe('committed');
    expect(await balances([FYE, L])).toEqual(withHistory);
  }, 120_000);

  it('after the last date: costing starts from its state, history stays frozen, an imported sale can not be returned', async () => {
    const { row } = await importPackage(pkg());
    expect(row.status, JSON.stringify(row.error)).toBe('committed');
    const ids = await extIds();
    const id = (k: string) => ids.get(k)!;
    const before = await db.select().from(inventoryMovements).where(eq(inventoryMovements.companyId, c.companyId));

    // One widget out after L costs at L's average: 93.00 / 9.
    let r = await call('POST', '/inventory/adjustments', { txnDate: '2024-04-02', adjustmentAccountId: id('A-SHRINK'), lines: [{ itemId: id('I-PART'), quantityChange: '-1' }] });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json['adjustment']['lines'][0]['value']).toBe('-10.33');
    // A receipt while the gadget is below zero at L (the walk replays the history rows as given).
    r = await call('POST', '/inventory/adjustments', { txnDate: '2024-04-03', adjustmentAccountId: id('A-SHRINK'),
      lines: [{ itemId: id('I-GAD'), quantityChange: '2', valueChange: '20.00' }] });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    // Dated on or before L: refused.
    r = await call('POST', '/inventory/adjustments', { txnDate: L, adjustmentAccountId: id('A-SHRINK'), lines: [{ itemId: id('I-PART'), quantityChange: '1', valueChange: '10.00' }] });
    expect([r.status, r.json['error']?.['code']]).toEqual([409, 'INVENTORY_FROZEN_BEFORE']);
    // A return linked to an imported sale stays refused (costing from a given history row is not made).
    r = await call('POST', '/credit-memos', { contactId: id('C1'), txnDate: '2024-04-05',
      lines: [{ itemId: id('I-PART'), quantity: '1', unitPrice: '30', isTaxable: false, returnOf: { transactionId: id('INV1') } }] });
    expect([r.status, r.json['error']?.['code']], JSON.stringify(r.json)).toEqual([409, 'INVENTORY_RETURN_IMPORTED']);
    // A header edit of an imported adjustment with a history row runs no costing; a change is refused by the freeze.
    const adj = (await call('GET', `/inventory/adjustments/${id('ADJ1')}`)).json['adjustment'] as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const adjBody = { txnDate: adj['date'], adjustmentAccountId: adj['adjustmentAccountId'], memo: 'Dropped',
      lines: (adj['lines'] as Array<Record<string, unknown>>).map((l) => ({ itemId: l['itemId'], quantityChange: l['quantityChange'], valueChange: l['valueChange'] })) };
    r = await call('PUT', `/inventory/adjustments/${id('ADJ1')}`, adjBody);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    r = await call('PUT', `/inventory/adjustments/${id('ADJ1')}`, { ...adjBody, lines: [{ ...adjBody.lines[0], quantityChange: '-2' }] });
    expect([r.status, r.json['error']?.['code']]).toEqual([409, 'INVENTORY_FROZEN_BEFORE']);
    // A history document with movement rows is not voided either (its stock is frozen).
    await expect(ledger.voidTransaction(c.tenantId, id('INV1'), 'test', c.userId)).rejects.toMatchObject({ code: 'INVENTORY_FROZEN_BEFORE' });
    // The history rows are untouched, and a full re-walk (tenant import, U-311) keeps them.
    const keep = (m: typeof before[number]) => [m.id, m.runningQty, m.runningValue, m.lastCost, m.value];
    const after = await db.select().from(inventoryMovements).where(eq(inventoryMovements.companyId, c.companyId));
    expect(after.filter((m) => before.some((b) => b.id === m.id)).map(keep).sort()).toEqual(before.map(keep).sort());
    const rewalk = await db.transaction((tx) => rewalkCompany(tx, c.tenantId, c.companyId, 'test'));
    expect(rewalk.changedDocuments).toBe(0);
  }, 120_000);

  it('refuses a movement that does not tie at a date, or names an unknown transaction, and inventory history with a cutoff', async () => {
    const bad = pkg();
    bad.controls = bad.controls.map((x) => (x['kind'] === 'inventory_valuation' && x['asOf'] === FYE ? { ...x, amount: '61.00' } : x));
    let res = await importPackage(bad);
    expect(res.row.status).toBe('failed');
    expect(res.row.error).toMatchObject({ code: 'IMPORT_VALUATION_MISMATCH', details: expect.objectContaining({ part: 'controls', asOf: FYE }) });

    const unknown = pkg();
    unknown.controls.push(mv('NOPE', 'I-PART', '2023-03-01', '1', '10.00'));
    res = await importPackage(unknown);
    expect(res.row.error).toMatchObject({ code: 'IMPORT_MOVEMENT_UNRESOLVED', details: expect.objectContaining({ part: 'controls', field: 'parentKey' }) });
    const n = await db.select({ id: inventoryMovements.id }).from(inventoryMovements).where(eq(inventoryMovements.companyId, c.companyId));
    expect(n).toEqual([]);

    const cut = await post('/batches', { sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
      options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: 'qbw-cut', cutoffDate: '2024-01-01', inventoryHistory: true } }, null);
    expect(cut.status, JSON.stringify(cut.json)).toBe(400);
  }, 120_000);
  // U-332 review: the readers of the history rows. The valuation finds "Inventory before conversion" by the id the
  // batch stored, not its name; Verify Data and reinstate leave the frozen rows alone; a tenant archive (export and
  // import) keeps the history rows and the freeze.
  it('valuation by the stored account, Verify Data, reinstate, and a tenant archive keep the history', async () => {
    const { row } = await importPackage(pkg());
    expect(row.status, JSON.stringify(row.error)).toBe('committed');
    const ids = await extIds();
    const id = (k: string) => ids.get(k)!;
    const histId = (row.result as { historyAccounts: { inventory: string } }).historyAccounts.inventory;
    expect(histId).toBeTruthy();
    // Renamed by the owner, and another account named as it was: the valuation still uses the stored one.
    await db.execute(sql`UPDATE accounts SET name = 'IH Stock history' WHERE id = ${histId}`);
    await db.execute(sql`INSERT INTO accounts (tenant_id, company_id, name, account_type, detail_type)
      VALUES (${c.tenantId}, ${c.companyId}, 'Inventory before conversion', 'asset', 'other_current_asset')`);
    const fye = await valuationSummary(c.tenantId, FYE, c.companyId);
    expect(fye.accounts.map((a) => [a.accountId, a.name, a.difference])).toEqual([[histId, 'IH Stock history and the inventory asset accounts', '0.00']]);

    const shape = async (tid: string) => (await db.execute(sql`SELECT i.name AS item, m.kind, m.movement_date::text AS d, m.quantity::text AS q,
        m.value::text AS v, m.running_qty::text AS rq, m.running_value::text AS rv, m.value_mode AS mode, m.voided
      FROM inventory_movements m JOIN items i ON i.id = m.item_id WHERE m.tenant_id = ${tid}
      ORDER BY i.name, m.movement_date, m.quantity`)).rows;
    const before = await shape(c.tenantId);
    expect(before).toHaveLength(6);

    // Verify Data (full): no inventory difference, and it changes no row.
    const run = await runChecks({ tenantId: c.tenantId, companyId: c.companyId }, 'full', c.userId);
    expect(run.checks.find((x) => x.code === 'INVENTORY_VALUE_DIFFERENCE')).toMatchObject({ status: 'ok', found: 0 });
    // Reinstate: a history document can't be voided (frozen), so there is nothing to put back, and nothing moves.
    await expect(ledger.voidTransaction(c.tenantId, id('BILL1'), 'test', c.userId)).rejects.toMatchObject({ code: 'INVENTORY_FROZEN_BEFORE' });
    await expect(reinstateTransaction(c.tenantId, id('BILL1'), { companyId: c.companyId, userId: c.userId })).rejects.toMatchObject({ code: 'REINSTATE_CONFLICT' });
    expect(await shape(c.tenantId)).toEqual(before);

    // A tenant archive round trip keeps the history rows, the freeze and the stored history account.
    const plan = await buildPortabilityPlan(db);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-archives-ih-'));
    process.env['CL_ARCHIVE_DIR'] = root;
    const callerId = crypto.randomUUID();
    let importedId = '';
    try {
      await db.execute(sql`INSERT INTO users (id, tenant_id, email, password_hash, display_name, role, is_super_admin, is_active)
        VALUES (${callerId}, ${c.tenantId}, ${`ih-caller-${callerId.slice(0, 8)}@example.test`}, '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'Caller', 'owner', true, true)`);
      const pass = 'inventory history round trip 2026!';
      const archive = await runExport(c.tenantId, callerId, { passphrase: pass, host: { app: 'ClientLedger', kind: 'backup' } });
      const imported = await runImport({ filePath: archive.path!, passphrase: pass, callerUserId: callerId });
      importedId = imported.tenantId;
      expect(imported.verification).toMatchObject({ contentEqual: true, trialBalanceEqual: true });
      expect(await shape(importedId)).toEqual(before);
      const [co] = (await db.execute(sql`SELECT id::text AS id, inventory_frozen_through::text AS frozen FROM companies WHERE tenant_id = ${importedId}`)).rows as Array<{ id: string; frozen: string }>;
      expect(co!.frozen).toBe(L);
      const [b] = (await db.execute(sql`SELECT result->'historyAccounts'->>'inventory' AS inv FROM import_batches WHERE tenant_id = ${importedId}`)).rows as Array<{ inv: string }>;
      const [acct] = (await db.execute(sql`SELECT name FROM accounts WHERE tenant_id = ${importedId} AND id::text = ${b!.inv}`)).rows as Array<{ name: string }>;
      expect(acct?.name).toBe('IH Stock history');
      const fye2 = await valuationSummary(importedId, FYE, co!.id);
      expect(fye2.accounts.map((a) => [a.accountId, a.difference])).toEqual([[b!.inv, '0.00']]);
      const run2 = await runChecks({ tenantId: importedId, companyId: co!.id }, 'full', null);
      expect(run2.checks.find((x) => x.code === 'INVENTORY_VALUE_DIFFERENCE')).toMatchObject({ status: 'ok', found: 0 });
    } finally {
      if (importedId) {
        for (const t of [...plan.scoped].reverse()) {
          const where = scopeSql(plan, t, 'a').replace('$1', `'${importedId}'::uuid`);
          await db.execute(sql.raw(`DELETE FROM "${t}" a WHERE ${where}`)).catch(() => undefined);
        }
        for (const q of [`DELETE FROM tenant_archive_imports WHERE tenant_id = '${importedId}'`,
          `DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = '${importedId}')`,
          `DELETE FROM user_tenant_access WHERE tenant_id = '${importedId}'`, `DELETE FROM users WHERE tenant_id = '${importedId}'`,
          `DELETE FROM tenants WHERE id = '${importedId}'`]) await db.execute(sql.raw(q)).catch(() => undefined);
      }
      await db.execute(sql`DELETE FROM user_tenant_access WHERE user_id = ${callerId}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM users WHERE id = ${callerId}`).catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
      delete process.env['CL_ARCHIVE_DIR'];
    }
  }, 180_000);
});
