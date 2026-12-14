// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// transaction-dimensions-v1 (ClientLedger U-342, P47 §2.6 and §6): the
// dimension-only edit, PATCH /transactions/:id/dimensions, through the real
// routes. It changes tags and custom line values in place and nothing that
// posts: a paid invoice with an inventory part and a billed cost, in a closed
// period, keeps every amount, account, date, tax row, movement, application,
// billable link and balance. Every refusal, the audit row, the imported
// history rule (RS9), the derived-line rule (RS5) and permissions.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import bcrypt from 'bcrypt';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  accounts, auditLog, billableCostLinks, companies, contacts, customFields, inventoryMovements, journalLines, reconciliationLines,
  reconciliations, tags, transactionTags, transactions,
} from '../db/schema/index.js';
import { itemsRouter } from './items.routes.js';
import { companyRouter } from './company.routes.js';
import { billsRouter } from './bills.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { paymentsRouter } from './payments.routes.js';
import * as ledger from '../services/ledger.service.js';
import * as dimensionEdit from '../services/dimension-edit.service.js';
import { runWithPrincipal } from '../services/principal-context.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const h = new Harness();
let c: Co;

beforeEach(async () => {
  h.extraCleanup = [async (tid) => {
    await db.delete(billableCostLinks).where(eq(billableCostLinks.tenantId, tid));
    await db.delete(inventoryMovements).where(eq(inventoryMovements.tenantId, tid));
    const recs = await db.select({ id: reconciliations.id }).from(reconciliations).where(eq(reconciliations.tenantId, tid));
    for (const r of recs) await db.delete(reconciliationLines).where(eq(reconciliationLines.reconciliationId, r.id));
    await db.delete(reconciliations).where(eq(reconciliations.tenantId, tid));
    await db.execute(sql`DELETE FROM transaction_tax_lines WHERE tenant_id = ${tid}`);
    await db.delete(customFields).where(eq(customFields.tenantId, tid));
    await db.update(companies).set({ billableMarkupAccountId: null }).where(eq(companies.tenantId, tid));
  }];
  await h.start([['/api/v1/items', itemsRouter], ['/api/v1/company', companyRouter], ['/api/v1/bills', billsRouter],
    ['/api/v1/invoices', invoicesRouter], ['/api/v1/transactions', transactionsRouter], ['/api/v1/payments', paymentsRouter]]);
  c = await h.company();
});
afterEach(async () => {
  for (const tid of h.tenantIds) expect((await ledger.validateBalance(tid)).valid, 'trial balance').toBe(true);
  await h.stop();
});

const call = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}, token = c.token) =>
  h.request(method, `/api/v1${p}`, token, body, method === 'GET' ? headers : { 'Idempotency-Key': key(), ...headers });
const err = (r: { status: number; json: Body }) => [r.status, r.json['error']?.code];

async function stamp(id: string): Promise<string> {
  const [t] = await db.select({ u: transactions.updatedAt }).from(transactions).where(eq(transactions.id, id));
  return t!.u!.toISOString();
}

/** PATCH with the current stamp unless the body names one. */
async function patch(id: string, body: Body, headers: Record<string, string> = {}, token = c.token) {
  return call('PATCH', `/transactions/${id}/dimensions`, { expectedUpdatedAt: await stamp(id), ...body }, headers, token);
}

async function tag(name: string, companyId: string | null = c.companyId): Promise<string> {
  const [t] = await db.insert(tags).values({ tenantId: c.tenantId, companyId, name: `${name} ${key().slice(0, 6)}` }).returning();
  return t!.id;
}

async function lineField(name = 'Job code', extra: Record<string, unknown> = {}): Promise<string> {
  const [f] = await db.insert(customFields).values({ tenantId: c.tenantId, companyId: c.companyId, appliesTo: 'line', name, kind: 'text', ...extra }).returning();
  return f!.id;
}

async function linesOf(txnId: string) {
  return db.select().from(journalLines).where(eq(journalLines.transactionId, txnId)).orderBy(journalLines.lineOrder, journalLines.id);
}

/** Everything that posts, around a transaction and the whole tenant: must never move. */
async function money(txnId: string) {
  const lines = await db.execute(sql`SELECT id::text, account_id::text, debit::text, credit::text, line_order, line_role, contact_id::text,
      item_id::text, quantity::text, unit_price::text, description, is_void_reversal, inventory_movement_id::text, billable_source_line_id::text,
      tax_amount::text, is_billable, billed_status
    FROM journal_lines WHERE tenant_id = ${c.tenantId} ORDER BY id`);
  const [t] = await db.select({
    txnDate: transactions.txnDate, contactId: transactions.contactId, total: transactions.total, subtotal: transactions.subtotal,
    taxAmount: transactions.taxAmount, balanceDue: transactions.balanceDue, amountPaid: transactions.amountPaid, status: transactions.status,
    invoiceStatus: transactions.invoiceStatus,
  }).from(transactions).where(eq(transactions.id, txnId));
  const q = async (s: ReturnType<typeof sql>) => (await db.execute(s)).rows;
  return {
    header: t,
    lines: lines.rows,
    tax: await q(sql`SELECT * FROM transaction_tax_lines WHERE tenant_id = ${c.tenantId} ORDER BY id`),
    movements: await q(sql`SELECT * FROM inventory_movements WHERE tenant_id = ${c.tenantId} ORDER BY id`),
    apps: await q(sql`SELECT payment_id::text, invoice_id::text, amount::text FROM payment_applications WHERE tenant_id = ${c.tenantId} ORDER BY id`),
    links: await q(sql`SELECT * FROM billable_cost_links WHERE tenant_id = ${c.tenantId} ORDER BY id`),
    recon: await q(sql`SELECT rl.journal_line_id::text, rl.is_cleared FROM reconciliation_lines rl JOIN reconciliations r ON r.id = rl.reconciliation_id WHERE r.tenant_id = ${c.tenantId} ORDER BY rl.id`),
    balances: await q(sql`SELECT id::text, balance::text FROM accounts WHERE tenant_id = ${c.tenantId} ORDER BY id`),
  };
}

async function auditRows(txnId: string) {
  return (await db.select().from(auditLog).where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityId, txnId))))
    .filter((r) => (r.afterData as Body | null)?.['via'] === 'dimension_edit');
}

interface World { asset: string; cogs: string; vendor: string; part: string; markup: string }

async function inventoryWorld(): Promise<World> {
  const on = await call('PUT', '/company/settings', { inventoryEnabled: true });
  expect(on.status, JSON.stringify(on.json)).toBe(200);
  const [asset] = await db.select().from(accounts).where(and(eq(accounts.tenantId, c.tenantId), eq(accounts.systemTag, 'inventory_asset')));
  const [cogs] = await db.select().from(accounts).where(and(eq(accounts.tenantId, c.tenantId), eq(accounts.accountType, 'cogs'), eq(accounts.isActive, true)));
  const [vendor] = await db.insert(contacts).values({ tenantId: c.tenantId, companyId: c.companyId, contactType: 'vendor', displayName: 'Cedar Supply' }).returning();
  const [markup] = await db.insert(accounts).values({ tenantId: c.tenantId, companyId: null, name: 'Markup income', accountType: 'revenue' }).returning();
  await db.update(companies).set({ billableMarkupAccountId: markup!.id }).where(eq(companies.id, c.companyId));
  const r = await call('POST', '/items', { name: 'Widget', itemType: 'inventory_part', unitPrice: '10.00', incomeAccountId: c.roles['income'],
    assetAccountId: asset!.id, cogsAccountId: cogs!.id });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { asset: asset!.id, cogs: cogs!.id, vendor: vendor!.id, part: String(r.json['item'].id), markup: markup!.id };
}

async function stockBill(w: World, date: string, quantity: string, amount: string) {
  const r = await call('POST', '/bills', { contactId: w.vendor, txnDate: date,
    lines: [{ accountId: w.asset, amount, itemId: w.part, quantity, unitPrice: (Number(amount) / Number(quantity)).toFixed(4) }] });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return String(r.json['bill']?.id ?? r.json['id']);
}

/** A billable cost for the customer (an expense line), returning its line id. */
async function billableCost(amount: string) {
  const txn = await ledger.postTransaction(c.tenantId, {
    txnType: 'expense', txnDate: '2026-01-04', total: amount, memo: 'job costs',
    lines: [
      { accountId: c.roles['expense']!, debit: amount, credit: '0', description: 'Mulch', contactId: c.customer, isBillable: true },
      { accountId: c.roles['checking']!, debit: '0', credit: amount, description: 'paid' },
    ],
  } as never, undefined, c.companyId);
  return txn.lines.find((l) => l.isBillable)!.id;
}

/** A paid invoice with a part (2 x 10.00), a service line and a billed cost marked up 10%. */
async function paidInventoryInvoice(w: World) {
  await stockBill(w, '2026-01-02', '10', '40.00');
  const costLine = await billableCost('50.00');
  const r = await call('POST', '/invoices', { contactId: c.customer, txnDate: '2026-01-10', lines: [
    { itemId: w.part, quantity: '2', unitPrice: '10.00', isTaxable: false },
    { accountId: c.roles['income'], description: 'Labor', quantity: '1', unitPrice: '30.00', isTaxable: false },
    { billableSourceLineId: costLine, accountId: c.roles['income'], markupPercent: '10', isTaxable: false },
  ] });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const inv = String(r.json['invoice']?.id ?? r.json['id']);
  const [t] = await db.select().from(transactions).where(eq(transactions.id, inv));
  const pay = await h.receive(c, { date: '2026-01-15', amount: t!.total, applications: [{ invoiceId: inv, amount: t!.total }] });
  expect(pay.status, JSON.stringify(pay.json)).toBe(201);
  const lines = await linesOf(inv);
  const item = lines.find((l) => l.itemId === w.part && l.lineRole === null)!;
  const labor = lines.find((l) => l.description === 'Labor')!;
  const cost = lines.find((l) => l.lineRole === 'billable_cost')!;
  const markup = lines.find((l) => l.lineRole === 'billable_markup')!;
  const derived = lines.filter((l) => l.lineRole === 'cogs' || l.lineRole === 'inventory_relief');
  const ar = lines.find((l) => l.accountId === c.roles['accounts_receivable'])!;
  expect(derived.length).toBeGreaterThan(0);
  expect(markup).toBeTruthy();
  return { inv, item, labor, cost, markup, derived, ar };
}

describe('dimension-only edit (transaction-dimensions-v1, U-342)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('transaction-dimensions-v1');
  });

  it('moves no money: a paid invoice with a part and a billed cost, in a closed period, with the password', async () => {
    const w = await inventoryWorld();
    const d = await paidInventoryInvoice(w);
    const field = await lineField();
    const t1 = await tag('Region');
    const t2 = await tag('Crew');
    await db.update(companies).set({ lockDate: '2026-01-31', closingPasswordHash: await bcrypt.hash('close sesame', 4) })
      .where(eq(companies.id, c.companyId));
    const before = await money(d.inv);
    const stampBefore = await stamp(d.inv);
    const body = { lines: [
      { lineId: d.item.id, tagId: t1, customValues: { [field]: 'J-100' } },
      { lineId: d.cost.id, tagId: t2, customValues: { [field]: 'J-200' } },
    ] };

    // Closed: no password is refused, a wrong one is 403; nothing changes.
    const none = await patch(d.inv, body);
    expect(none.status, JSON.stringify(none.json)).toBeGreaterThanOrEqual(400);
    const wrong = await patch(d.inv, { ...body, closingPassword: 'nope' });
    expect(wrong.status, JSON.stringify(wrong.json)).toBe(403);
    expect(await money(d.inv)).toEqual(before);
    expect(await stamp(d.inv)).toBe(stampBefore);
    expect((await linesOf(d.inv)).find((l) => l.id === d.item.id)!.tagId).toBeNull();

    const ok = await patch(d.inv, { ...body, closingPassword: 'close sesame' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json['transaction']['id']).toBe(d.inv);
    expect(await money(d.inv)).toEqual(before);
    expect(await stamp(d.inv)).not.toBe(stampBefore);

    const after = new Map((await linesOf(d.inv)).map((l) => [l.id, l]));
    expect(after.get(d.item.id)).toMatchObject({ tagId: t1, customValues: { [field]: 'J-100' } });
    expect(after.get(d.cost.id)).toMatchObject({ tagId: t2, customValues: { [field]: 'J-200' } });
    // The markup line follows its cost line (RS4); derived lines take the item line's tag, never its values (RS5).
    expect(after.get(d.markup.id)).toMatchObject({ tagId: t2, customValues: { [field]: 'J-200' } });
    for (const x of d.derived) expect(after.get(x.id)).toMatchObject({ tagId: t1, customValues: null });
    // Lines not sent are untouched.
    expect(after.get(d.labor.id)).toMatchObject({ tagId: null, customValues: null });
    expect(after.get(d.ar.id)!.tagId).toBeNull();

    const audit = await auditRows(d.inv);
    expect(audit).toHaveLength(1);
    expect((audit[0]!.beforeData as Body)['lines']).toEqual(expect.arrayContaining([expect.objectContaining({ lineId: d.item.id, tagId: null, customValues: null })]));
    expect((audit[0]!.afterData as Body)['lines']).toEqual(expect.arrayContaining([
      // projects-v1 (U-35): the line's project and name are in the row too.
      expect.objectContaining({ lineId: d.item.id, tagId: t1, customValues: { [field]: 'J-100' }, projectId: null }),
      expect.objectContaining({ lineId: d.markup.id, tagId: t2, customValues: { [field]: 'J-200' }, projectId: null }),
    ]));
    // The closing-date override is audited too.
    const overrides = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityId, d.inv)));
    expect(overrides.length).toBeGreaterThan(audit.length);

    // Clearing works the same way, and still moves no money.
    const clear = await patch(d.inv, { lines: [{ lineId: d.item.id, tagId: null, customValues: null }], closingPassword: 'close sesame' });
    expect(clear.status, JSON.stringify(clear.json)).toBe(200);
    expect((await linesOf(d.inv)).find((l) => l.id === d.item.id)).toMatchObject({ tagId: null, customValues: null });
    expect(await money(d.inv)).toEqual(before);
  });

  it('refuses every field but tags and values (400), and line ids outside the form lines (400)', async () => {
    const w = await inventoryWorld();
    const d = await paidInventoryInvoice(w);
    for (const extra of [{ memo: 'x' }, { txnDate: '2026-01-11' }, { contactId: c.other }]) {
      expect(err(await patch(d.inv, { lines: [], ...extra }))).toEqual([400, 'VALIDATION_ERROR']);
    }
    for (const lineExtra of [{ amount: '1.00' }, { accountId: c.roles['income'] }, { description: 'x' }]) {
      expect(err(await patch(d.inv, { lines: [{ lineId: d.labor.id, ...lineExtra }] }))).toEqual([400, 'VALIDATION_ERROR']);
    }
    // A/R, a derived line, a markup line and another transaction's line.
    const other = await h.invoice(c, { date: '2026-01-12', total: '5.00' });
    const otherLine = (await linesOf(other)).find((l) => l.description === 'Work')!;
    for (const lineId of [d.ar.id, d.derived[0]!.id, d.markup.id, otherLine.id]) {
      const r = await patch(d.inv, { lines: [{ lineId, tagId: null }] });
      expect(err(r), lineId).toEqual([400, 'VALIDATION_ERROR']);
    }
    // The same line twice.
    expect(err(await patch(d.inv, { lines: [{ lineId: d.labor.id }, { lineId: d.labor.id }] }))).toEqual([400, 'VALIDATION_ERROR']);
    // expectedUpdatedAt is required; a stale one is 409 STALE.
    expect(err(await call('PATCH', `/transactions/${d.inv}/dimensions`, { lines: [] }))).toEqual([400, 'VALIDATION_ERROR']);
    expect(err(await patch(d.inv, { expectedUpdatedAt: '2020-01-01T00:00:00.000Z', lines: [{ lineId: d.labor.id, tagId: await tag('S') }] })))
      .toEqual([409, 'STALE']);
    // A tag of another company or tenant, an unknown or archived field.
    const [second] = await db.insert(companies).values({ tenantId: c.tenantId, businessName: 'Second Books', setupComplete: true }).returning();
    expect(err(await patch(d.inv, { lines: [{ lineId: d.labor.id, tagId: await tag('Other co', second!.id) }] }))).toEqual([400, 'VALIDATION_ERROR']);
    expect(err(await patch(d.inv, { lines: [{ lineId: d.labor.id, customValues: { [crypto.randomUUID()]: 'x' } }] }))).toEqual([400, 'VALIDATION_ERROR']);
    const archived = await lineField('Old', { isArchived: true });
    expect(err(await patch(d.inv, { lines: [{ lineId: d.labor.id, customValues: { [archived]: 'x' } }] }))).toEqual([400, 'VALIDATION_ERROR']);
    expect(await auditRows(d.inv)).toHaveLength(0);
  });

  it('header tags: replaced on an invoice; a bill takes its tags from its lines (400)', async () => {
    const inv = await h.invoice(c, { date: '2026-02-01', total: '20.00' });
    const t = await tag('Header');
    const r = await patch(inv, { tagIds: [t] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await db.select().from(transactionTags).where(eq(transactionTags.transactionId, inv))).map((x) => x.tagId)).toEqual([t]);
    const cleared = await patch(inv, { tagIds: [] });
    expect(cleared.status).toBe(200);
    expect(await db.select().from(transactionTags).where(eq(transactionTags.transactionId, inv))).toEqual([]);

    const w = await inventoryWorld();
    const bill = await stockBill(w, '2026-02-02', '1', '4.00');
    expect(err(await patch(bill, { tagIds: [t] }))).toEqual([400, 'DIMENSION_EDIT_UNSUPPORTED']);
    const billLine = (await linesOf(bill)).find((l) => l.itemId === w.part)!;
    const ap = (await linesOf(bill)).find((l) => l.id !== billLine.id)!;
    const ok = await patch(bill, { lines: [{ lineId: billLine.id, tagId: t }] });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(err(await patch(bill, { lines: [{ lineId: ap.id, tagId: t }] }))).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('types: transfers 400 DIMENSION_EDIT_UNSUPPORTED, values on a deposit 400, an AJE 400 TB_AJE_ROUTE, void 400, deleted 404', async () => {
    const transfer = await ledger.postTransaction(c.tenantId, { txnType: 'transfer', txnDate: '2026-02-01', total: '5.00',
      lines: [{ accountId: c.roles['checking']!, debit: '5.00', credit: '0' }, { accountId: c.roles['payments_clearing']!, debit: '0', credit: '5.00' }] } as never,
    undefined, c.companyId);
    expect(err(await patch(transfer.id, { lines: [] }))).toEqual([400, 'DIMENSION_EDIT_UNSUPPORTED']);

    const deposit = await ledger.postTransaction(c.tenantId, { txnType: 'deposit', txnDate: '2026-02-01', total: '7.00',
      lines: [{ accountId: c.roles['checking']!, debit: '7.00', credit: '0' }, { accountId: c.roles['income']!, debit: '0', credit: '7.00' }] } as never,
    undefined, c.companyId);
    const depLine = deposit.lines.find((l) => l.accountId === c.roles['income'])!;
    const field = await lineField();
    expect(err(await patch(deposit.id, { lines: [{ lineId: depLine.id, customValues: { [field]: 'x' } }] }))).toEqual([400, 'DIMENSION_EDIT_UNSUPPORTED']);
    const t = await tag('Dep');
    const ok = await patch(deposit.id, { lines: [{ lineId: depLine.id, tagId: t }] });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    // The deposit's head (bank) line is not a form line.
    const head = deposit.lines.find((l) => l.accountId === c.roles['checking'])!;
    expect(err(await patch(deposit.id, { lines: [{ lineId: head.id, tagId: t }] }))).toEqual([400, 'VALIDATION_ERROR']);

    const je = await ledger.postTransaction(c.tenantId, { txnType: 'journal_entry', txnDate: '2026-02-01', total: '3.00',
      lines: [{ accountId: c.roles['expense']!, debit: '3.00', credit: '0' }, { accountId: c.roles['checking']!, debit: '0', credit: '3.00' }] } as never,
    undefined, c.companyId);
    const jeOk = await patch(je.id, { lines: [{ lineId: je.lines[1]!.id, tagId: t, customValues: { [field]: 'JE' } }] });
    expect(jeOk.status, JSON.stringify(jeOk.json)).toBe(200);
    await db.update(transactions).set({ txnType: 'aje' }).where(eq(transactions.id, je.id));
    expect(err(await patch(je.id, { lines: [] }))).toEqual([400, 'TB_AJE_ROUTE']);
    await db.update(transactions).set({ txnType: 'journal_entry' }).where(eq(transactions.id, je.id));

    const inv = await h.invoice(c, { date: '2026-02-03', total: '9.00' });
    const invLine = (await linesOf(inv)).find((l) => l.description === 'Work')!;
    await ledger.voidTransaction(c.tenantId, inv, 'mistake', c.userId, { companyId: c.companyId });
    expect(err(await patch(inv, { lines: [{ lineId: invLine.id, tagId: t }] }))).toEqual([400, 'VALIDATION_ERROR']);
    const reversal = (await linesOf(inv)).find((l) => l.isVoidReversal)!;
    expect(err(await patch(inv, { lines: [{ lineId: reversal.id, tagId: t }] }))[0]).toBe(400);

    await db.update(transactions).set({ status: 'deleted' }).where(eq(transactions.id, je.id));
    expect((await patch(je.id, { lines: [] })).status).toBe(404);
  });

  it('a check or card charge: its lines take tags and values; its pay-from line is refused', async () => {
    const field = await lineField();
    const t = await tag('Exp');
    const exp = await ledger.postTransaction(c.tenantId, { txnType: 'expense', txnDate: '2026-02-01', total: '12.00',
      lines: [{ accountId: c.roles['expense']!, debit: '12.00', credit: '0', description: 'Fuel' }, { accountId: c.roles['checking']!, debit: '0', credit: '12.00' }] } as never,
    undefined, c.companyId);
    const fuel = exp.lines.find((l) => l.description === 'Fuel')!;
    const payFrom = exp.lines.find((l) => l.accountId === c.roles['checking'])!;
    const ok = await patch(exp.id, { lines: [{ lineId: fuel.id, tagId: t, customValues: { [field]: 'truck 4' } }] });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(err(await patch(exp.id, { lines: [{ lineId: payFrom.id, tagId: t }] }))).toEqual([400, 'VALIDATION_ERROR']);
    // A card charge takes no header tags; a printed check does.
    expect(err(await patch(exp.id, { tagIds: [t] }))).toEqual([400, 'DIMENSION_EDIT_UNSUPPORTED']);
    await db.update(transactions).set({ printStatus: 'printed' }).where(eq(transactions.id, exp.id));
    expect((await patch(exp.id, { tagIds: [t] })).status).toBe(200);
  });

  it('imported history: a tag-only change saves and is audited; custom values are 409 IMPORT_HISTORICAL_LOCKED (RS9)', async () => {
    const inv = await h.invoice(c, { date: '2026-02-01', total: '20.00' });
    await db.update(transactions).set({ source: 'import_historical' }).where(eq(transactions.id, inv));
    const line = (await linesOf(inv)).find((l) => l.description === 'Work')!;
    const t = await tag('Hist');
    const ok = await patch(inv, { lines: [{ lineId: line.id, tagId: t }] });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect((await linesOf(inv)).find((l) => l.id === line.id)!.tagId).toBe(t);
    expect(await auditRows(inv)).toHaveLength(1);

    const field = await lineField();
    const before = await money(inv);
    for (const cv of [{ [field]: 'x' }, null]) {
      const r = await patch(inv, { lines: [{ lineId: line.id, tagId: null, customValues: cv }] });
      expect(err(r)).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);
      expect(r.json['error']['details']['changed']).toEqual(['lines.0.customValues']);
    }
    expect((await linesOf(inv)).find((l) => l.id === line.id)!.tagId).toBe(t);
    expect(await money(inv)).toEqual(before);
    expect(await auditRows(inv)).toHaveLength(1);
  });

  it('retries: the same idempotency key twice writes once and audits once', async () => {
    const inv = await h.invoice(c, { date: '2026-02-01', total: '20.00' });
    const line = (await linesOf(inv)).find((l) => l.description === 'Work')!;
    const t = await tag('Retry');
    const k = key();
    const body = { expectedUpdatedAt: await stamp(inv), lines: [{ lineId: line.id, tagId: t }] };
    const a = await h.request('PATCH', `/api/v1/transactions/${inv}/dimensions`, c.token, body, { 'Idempotency-Key': k });
    const b = await h.request('PATCH', `/api/v1/transactions/${inv}/dimensions`, c.token, body, { 'Idempotency-Key': k });
    expect([a.status, b.status], JSON.stringify(b.json)).toEqual([200, 200]);
    expect(await auditRows(inv)).toHaveLength(1);
  });

  it('an AI connection in a closed period is 423, whatever it sends (U-298)', async () => {
    const inv = await h.invoice(c, { date: '2026-01-05', total: '20.00' });
    const line = (await linesOf(inv)).find((l) => l.description === 'Work')!;
    await db.update(companies).set({ lockDate: '2026-01-31' }).where(eq(companies.id, c.companyId));
    const t = await tag('Agent');
    await expect(runWithPrincipal({ kind: 'agent', userId: c.userId, origin: `mcp:${c.userId}`, actionId: null },
      () => dimensionEdit.editDimensions(c.tenantId, inv, { lines: [{ lineId: line.id, tagId: t }] }, c.userId, c.companyId)))
      .rejects.toMatchObject({ statusCode: 423 });
    expect((await linesOf(inv)).find((l) => l.id === line.id)!.tagId).toBeNull();
  });

  it('permissions: the stored type\'s own screen; a transaction on a hidden account is 403 for a bookkeeper', async () => {
    const inv = await h.invoice(c, { date: '2026-02-01', total: '20.00' });
    const line = (await linesOf(inv)).find((l) => l.description === 'Work')!;
    const t = await tag('Perm');
    const txOnly = await h.staffToken(c, { transactions: 'full' });
    expect(err(await patch(inv, { lines: [{ lineId: line.id, tagId: t }] }, {}, txOnly))).toEqual([403, 'PERMISSION_DENIED']);
    const invOnly = await h.staffToken(c, { invoices: 'full' });
    expect(err(await patch(inv, { lines: [{ lineId: line.id, tagId: t }] }, {}, invOnly))).toEqual([403, 'PERMISSION_DENIED']);
    const both = await h.staffToken(c, { transactions: 'full', invoices: 'full' });
    const ok = await patch(inv, { lines: [{ lineId: line.id, tagId: t }] }, {}, both);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);

    // Sensitive accounts (U-33): the invoice's income account hidden from the bookkeeper.
    await db.update(accounts).set({ isSensitive: true }).where(eq(accounts.id, line.accountId));
    const hidden = await patch(inv, { lines: [{ lineId: line.id, tagId: null }] }, {}, both);
    expect(hidden.status, JSON.stringify(hidden.json)).toBe(403);
    expect(['SENSITIVE_ACCOUNT', 'SENSITIVE_HIDDEN']).toContain(hidden.json['error']['code']);
    expect((await linesOf(inv)).find((l) => l.id === line.id)!.tagId).toBe(t);
    await db.update(accounts).set({ isSensitive: false }).where(eq(accounts.id, line.accountId));
  });

  it('derived lines follow the movement\'s lowest line_order item line, and keep its tag after a costing re-walk (RS5)', async () => {
    const w = await inventoryWorld();
    await stockBill(w, '2026-03-05', '10', '40.00');
    const tA = await tag('A');
    const tB = await tag('B');
    const tC = await tag('C');
    const r = await call('POST', '/invoices', { contactId: c.customer, txnDate: '2026-03-10', lines: [
      { itemId: w.part, quantity: '1', unitPrice: '10.00', isTaxable: false, tagId: tA },
      { itemId: w.part, quantity: '2', unitPrice: '10.00', isTaxable: false, tagId: tB },
    ] });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const inv = String(r.json['invoice']?.id ?? r.json['id']);
    const derivedTags = async () => (await linesOf(inv)).filter((l) => l.lineRole === 'cogs' || l.lineRole === 'inventory_relief').map((l) => l.tagId);
    const items = (await linesOf(inv)).filter((l) => l.itemId === w.part && l.lineRole === null);
    expect(items).toHaveLength(2);
    expect(new Set(await derivedTags())).toEqual(new Set([tA]));

    // The second line's tag changes: derived lines stay on the first line's.
    expect((await patch(inv, { lines: [{ lineId: items[1]!.id, tagId: tC }] })).status).toBe(200);
    expect(new Set(await derivedTags())).toEqual(new Set([tA]));
    // The first line's tag changes: derived lines follow.
    expect((await patch(inv, { lines: [{ lineId: items[0]!.id, tagId: tC }] })).status).toBe(200);
    expect(new Set(await derivedTags())).toEqual(new Set([tC]));
    // A backdated bill at another cost re-walks the sale: amounts move, tags stay.
    const before = (await linesOf(inv)).filter((l) => l.lineRole === 'cogs').map((l) => l.debit);
    await stockBill(w, '2026-03-01', '10', '90.00');
    const after = (await linesOf(inv)).filter((l) => l.lineRole === 'cogs').map((l) => l.debit);
    expect(after).not.toEqual(before);
    expect(new Set(await derivedTags())).toEqual(new Set([tC]));
  });
});
