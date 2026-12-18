// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Group items (item-groups-v1; ClientLedger U-339, P47 §2.2 and §6), through
// the HTTP routes: group items and their members (kinds, limits, guards, the
// audit row); every golden group case posted as an invoice, sales receipt or
// credit memo (GET and PUT keep the figures); the golden errors; groups on
// other types; the fail-closed edit (409 GROUP_LINES_MISSING on PUT
// /invoices, /sales-receipts, /credit-memos and /transactions/:id); copies
// (invoice and transaction duplicate, recurring lines); the PDF layouts;
// Sales by Item; and a void.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
import { db } from '../db/index.js';
import { companies, contacts, items, itemGroupMembers, journalLines, auditLog, priceLevels, priceLevelItems } from '../db/schema/index.js';
import { invoicesRouter } from './invoices.routes.js';
import { itemsRouter } from './items.routes.js';
import { creditMemosRouter } from './credit-memos.routes.js';
import { salesReceiptsRouter } from './sales-receipts.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { priceLevelsRouter } from './price-levels.routes.js';
import { contactsRouter } from './contacts.routes.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { getInvoiceHtml } from '../services/pdf.service.js';
import { buildSalesByItem } from '../services/report.service.js';
import { recurringInvoiceLines } from '../services/recurring.service.js';
import * as ledger from '../services/ledger.service.js';
import { getOrCreateSystemAccount } from '../services/system-accounts.service.js';
import { Harness, type Co } from './receivables.test-support.js';

const Decimal = DecimalLib.default || DecimalLib;
const here = path.dirname(fileURLToPath(import.meta.url));

interface GItem { id: string; type: string; unitPrice: string | null; discountPercent: string | null }
interface GLine {
  item?: GItem; group?: { key: number; role: 'header' | 'member' }; groupQuantity?: string; printMembers?: boolean;
  quantity?: string; unitPrice?: string; discountPercent?: string; isTaxable: boolean; taxRate?: string;
}
interface GCase {
  name: string; docType: 'invoice' | 'credit_memo' | 'sales_receipt'; defaultTaxRate: string; lines: GLine[];
  priceLevel?: { percent: string; itemPrices: Record<string, string> };
  expect: { lines: Array<Record<string, string | null>>; subtotal: string; taxTotal: string; total: string };
}
const golden = JSON.parse(readFileSync(path.resolve(here, '../../../shared/fixtures/invoice-golden.json'), 'utf8')) as {
  groupCases: GCase[];
  groupErrors: Array<{ name: string; lines: GLine[]; repeatLastLine?: number; error: string; reason: string }>;
};

const h = new Harness();
let c: Co;
const req = (method: string, p: string, body?: unknown) => h.request(method, `/api/v1${p}`, c.token, body);
const same = (a: string | number, b: string | number) => new Decimal(a).equals(b);
let n = 0;

beforeEach(async () => {
  h.extraCleanup = [async (tid) => {
    await db.delete(itemGroupMembers).where(eq(itemGroupMembers.tenantId, tid));
    await db.update(contacts).set({ priceLevelId: null }).where(eq(contacts.tenantId, tid));
    await db.delete(priceLevelItems).where(eq(priceLevelItems.tenantId, tid));
    await db.delete(priceLevels).where(eq(priceLevels.tenantId, tid));
  }];
  await h.start([
    ['/api/v1/invoices', invoicesRouter], ['/api/v1/items', itemsRouter], ['/api/v1/credit-memos', creditMemosRouter],
    ['/api/v1/sales-receipts', salesReceiptsRouter], ['/api/v1/transactions', transactionsRouter],
    ['/api/v1/price-levels', priceLevelsRouter], ['/api/v1/contacts', contactsRouter],
  ]);
  c = await h.company('0');
  c.roles['sales_tax_payable'] = await getOrCreateSystemAccount(c.tenantId, 'sales_tax_payable', c.companyId);
});
afterEach(async () => { await h.stop(); });

async function makeItem(body: Record<string, unknown>) {
  const r = await req('POST', '/items', { incomeAccountId: c.roles['sales'], ...body, name: `${String(body['name'] ?? 'item')}-${++n}` });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json['item'] as { id: string; members: Array<{ itemId: string; quantity: string }>; printMembers: boolean | null; updatedAt: string };
}

/** The items of a golden case: members, discounts and subtotals first, then each group with its first member. */
async function caseItems(lines: GLine[]) {
  const made = new Map<string, string>();
  for (const l of lines) {
    if (!l.item || made.has(l.item.id) || l.item.type === 'group') continue;
    made.set(l.item.id, (await makeItem({ name: l.item.id, itemType: l.item.type, unitPrice: l.item.unitPrice, discountPercent: l.item.discountPercent })).id);
  }
  for (const [i, l] of lines.entries()) {
    if (!l.item || made.has(l.item.id) || l.item.type !== 'group') continue;
    const member = lines.slice(i + 1).find((m) => m.item && ['service', 'non_inventory'].includes(m.item.type) && made.has(m.item.id));
    // A case with no plain item (the nested-group error) still needs a member for its group item.
    const memberId = member ? made.get(member.item!.id)! : (await makeItem({ name: 'filler', itemType: 'service', unitPrice: '1.00' })).id;
    made.set(l.item.id, (await makeItem({ name: l.item.id, itemType: 'group', members: [{ itemId: memberId, quantity: '1' }] })).id);
  }
  return made;
}

function wireLines(lines: GLine[], made: Map<string, string>) {
  return lines.map((l) => ({
    ...(l.item ? { itemId: made.get(l.item.id) } : { accountId: c.roles['sales'] }),
    ...(l.group ? { group: l.group } : {}),
    ...(l.groupQuantity !== undefined ? { groupQuantity: l.groupQuantity } : {}),
    ...(l.printMembers !== undefined ? { printMembers: l.printMembers } : {}),
    ...(l.quantity !== undefined ? { quantity: l.quantity } : {}),
    ...(l.unitPrice !== undefined ? { unitPrice: l.unitPrice } : {}),
    ...(l.discountPercent !== undefined ? { discountPercent: l.discountPercent } : {}),
    ...(l.taxRate !== undefined ? { taxRate: l.taxRate } : {}),
    isTaxable: l.isTaxable,
  }));
}

const docPath = { invoice: '/invoices', credit_memo: '/credit-memos', sales_receipt: '/sales-receipts' } as const;
const docKey = { invoice: 'invoice', credit_memo: 'creditMemo', sales_receipt: 'salesReceipt' } as const;

function docBody(docType: GCase['docType'], lines: unknown[]) {
  const base = { contactId: c.customer, txnDate: '2026-11-03', lines };
  return docType === 'sales_receipt' ? { ...base, depositToAccountId: c.roles['payments_clearing'] } : base;
}

const docTotal = (d: Record<string, any>) => String(d['totals']?.total ?? d['total']);
const headers = (d: Record<string, any>) => (d['lines'] as Array<Record<string, any>>).filter((l) => l['group']?.role === 'header');

async function post(docType: GCase['docType'], lines: unknown[], extra: Record<string, unknown> = {}) {
  const r = await req('POST', docPath[docType], { ...docBody(docType, lines), ...extra });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json[docKey[docType]] as Record<string, any>;
}

async function getDoc(docType: GCase['docType'], id: string) {
  const r = await req('GET', `${docPath[docType]}/${id}`);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json[docKey[docType]] as Record<string, any>;
}

/** A simple kit: labor 4 x 65.00 and mulch 2 x 48.00 under key 1 (356.00). */
async function kit(printMembers = true) {
  const labor = await makeItem({ name: 'labor', itemType: 'service', unitPrice: '65.00' });
  const mulch = await makeItem({ name: 'mulch', itemType: 'non_inventory', unitPrice: '48.00' });
  const group = await makeItem({
    name: 'kit', itemType: 'group', printMembers, members: [{ itemId: labor.id, quantity: '4' }, { itemId: mulch.id, quantity: '2' }],
  });
  const lines = [
    { itemId: group.id, group: { key: 1, role: 'header' }, groupQuantity: '2', description: 'Spring kit' },
    { itemId: labor.id, group: { key: 1, role: 'member' }, quantity: '4', description: 'Labor' },
    { itemId: mulch.id, group: { key: 1, role: 'member' }, quantity: '2', description: 'Mulch' },
  ];
  return { labor, mulch, group, lines };
}

it('advertises item-groups-v1', () => {
  expect(DESKTOP_CAPABILITIES).toContain('item-groups-v1');
});

describe('group items', () => {
  it('creates a group with members; kinds, limits and guards are checked; the audit row holds the members', async () => {
    const a = await makeItem({ name: 'a', itemType: 'service', unitPrice: '10.00' });
    const b = await makeItem({ name: 'b', itemType: 'non_inventory', unitPrice: '5.00' });
    const d = await makeItem({ name: 'd', itemType: 'discount', discountPercent: '10' });
    const g = await makeItem({ name: 'g', itemType: 'group', printMembers: false, members: [{ itemId: a.id, quantity: '2' }, { itemId: b.id, quantity: '1.5' }] });
    expect(g.printMembers).toBe(false);
    expect(g.members.map((m) => [m.itemId, new Decimal(m.quantity).toString()])).toEqual([[a.id, '2'], [b.id, '1.5']]);
    expect((await req('GET', `/items/${a.id}`)).json['item'].members).toEqual([]);
    const audit = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityId, g.id)));
    expect(JSON.stringify(audit.map((x) => x.afterData))).toContain(b.id);

    const bad = async (body: Record<string, unknown>) => {
      const r = await req('POST', '/items', { incomeAccountId: c.roles['sales'], name: `x-${++n}`, ...body });
      expect(r.status, JSON.stringify(r.json)).toBe(400);
    };
    await bad({ itemType: 'group', unitPrice: '3.00', members: [{ itemId: a.id, quantity: '1' }] });
    await bad({ itemType: 'group', members: [] });
    await bad({ itemType: 'group', members: [{ itemId: d.id, quantity: '1' }] });
    await bad({ itemType: 'group', members: [{ itemId: g.id, quantity: '1' }] });
    await bad({ itemType: 'group', members: [{ itemId: a.id, quantity: '0' }] });
    await bad({ itemType: 'group', members: Array.from({ length: 51 }, () => ({ itemId: a.id, quantity: '1' })) });
    await bad({ itemType: 'service', members: [{ itemId: a.id, quantity: '1' }] });
    await bad({ itemType: 'group', members: [{ itemId: '00000000-0000-4000-8000-000000000001', quantity: '1' }] });

    // Not its own member; the list replaces.
    expect((await req('PUT', `/items/${g.id}`, { members: [{ itemId: g.id, quantity: '1' }] })).status).toBe(400);
    const put = await req('PUT', `/items/${g.id}`, { members: [{ itemId: b.id, quantity: '3' }], printMembers: true });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json['item'].members.map((m: any) => m.itemId)).toEqual([b.id]);
    expect(put.json['item'].printMembers).toBe(true);
    // A member is held by its group (FK RESTRICT): no delete under it.
    await expect(db.delete(items).where(eq(items.id, b.id))).rejects.toThrow();

    // A member can't become a discount; a group with no lines may change kind, with lines it can't.
    const mv = await req('PUT', `/items/${b.id}`, { itemType: 'discount', discountPercent: '5' });
    expect([mv.status, mv.json['error']?.code]).toEqual([409, 'ITEM_IN_USE']);
    const inv = await post('invoice', [
      { itemId: g.id, group: { key: 1, role: 'header' } }, { itemId: b.id, group: { key: 1, role: 'member' }, quantity: '3' },
    ]);
    expect(same(inv['total'], '15.00')).toBe(true);
    const back = await req('PUT', `/items/${g.id}`, { itemType: 'service', unitPrice: '1.00' });
    expect([back.status, back.json['error']?.code]).toEqual([409, 'ITEM_IN_USE']);
    const toGroup = await req('PUT', `/items/${a.id}`, { itemType: 'group', unitPrice: null, members: [{ itemId: b.id, quantity: '1' }] });
    expect(toGroup.status, JSON.stringify(toGroup.json)).toBe(200);
  });
});

describe('golden group cases through the routes', () => {
  it.each(golden.groupCases)('$docType: $name', async (gc) => {
    await db.update(companies).set({ defaultSalesTaxRate: gc.defaultTaxRate }).where(eq(companies.id, c.companyId));
    const made = await caseItems(gc.lines);
    if (gc.priceLevel) {
      const lvl = await req('POST', '/price-levels', {
        name: `L-${++n}`, percent: gc.priceLevel.percent,
        itemPrices: Object.entries(gc.priceLevel.itemPrices).map(([id, unitPrice]) => ({ itemId: made.get(id), unitPrice })),
      });
      expect(lvl.status, JSON.stringify(lvl.json)).toBe(201);
      expect((await req('PUT', `/contacts/${c.customer}`, { priceLevelId: lvl.json['priceLevel'].id })).status).toBe(200);
    }
    const lines = wireLines(gc.lines, made);
    if (gc.docType === 'invoice') {
      const pv = await req('POST', '/invoices/preview', docBody('invoice', lines));
      expect(pv.status, JSON.stringify(pv.json)).toBe(200);
      expect(pv.json['total']).toBe(gc.expect.total);
      const ph = (pv.json['lines'] as any[]).filter((l) => l.group?.role === 'header');
      const eh = gc.expect.lines.filter((l) => l['itemType'] === 'group');
      expect(ph.map((l) => [l.groupAmount, l.groupRate])).toEqual(eh.map((l) => [l['groupAmount'], l['groupRate']]));
    }
    const doc = await post(gc.docType, lines);
    expect(same(docTotal(doc), gc.expect.total), `${docTotal(doc)} vs ${gc.expect.total}`).toBe(true);
    const got = await getDoc(gc.docType, doc['id']);
    expect(same(docTotal(got), gc.expect.total)).toBe(true);
    const eh = gc.expect.lines.filter((l) => l['itemType'] === 'group');
    expect(headers(got).map((l) => [new Decimal(l['groupQuantity']).toString(), l['groupAmount'], l['groupRate']]))
      .toEqual(eh.map((l) => [new Decimal(l['groupQuantity']!).toString(), l['groupAmount'], l['groupRate']]));
    // Headers post $0 with unitPriceSource group (the CHECK ties the two).
    const stored = await db.select().from(journalLines).where(eq(journalLines.transactionId, doc['id']));
    for (const l of stored.filter((x) => x.groupRole === 'header')) {
      expect([l.unitPriceSource, same(l.debit, 0), same(l.credit, 0)]).toEqual(['group', true, true]);
    }
    // PUT with the same lines keeps the figures.
    const put = await req('PUT', `${docPath[gc.docType]}/${doc['id']}`, { ...docBody(gc.docType, lines), expectedUpdatedAt: got['updatedAt'] });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(same(docTotal(await getDoc(gc.docType, doc['id'])), gc.expect.total)).toBe(true);
  });

  it.each(golden.groupErrors)('400 $error ($reason): $name', async (ge) => {
    const all = ge.repeatLastLine ? [...ge.lines, ...Array.from({ length: ge.repeatLastLine }, () => ge.lines[ge.lines.length - 1]!)] : ge.lines;
    const made = await caseItems(all);
    const r = await req('POST', '/invoices', docBody('invoice', wireLines(all, made)));
    expect([r.status, r.json['error']?.code, r.json['error']?.details?.reason], JSON.stringify(r.json)).toEqual([400, ge.error, ge.reason]);
  });

  it('a group on any other type is 400 GROUP_NOT_ALLOWED; the legacy cash sale sends no groups (GROUP_INVALID)', async () => {
    const k = await kit();
    // Every writer posts through the ledger, so the gate holds for any type and route.
    for (const txnType of ['expense', 'bill', 'journal_entry'] as const) {
      for (const line of [{ itemId: k.group.id }, { itemId: k.labor.id, group: { key: 1, role: 'member' as const } }]) {
        await expect(ledger.postTransaction(c.tenantId, {
          txnType, txnDate: '2026-11-03',
          lines: [{ accountId: c.roles['expense']!, debit: '10.00', credit: '0', ...line }, { accountId: c.roles['checking']!, debit: '0', credit: '10.00' }],
        } as never, c.userId, c.companyId)).rejects.toMatchObject({ code: 'GROUP_NOT_ALLOWED' });
      }
    }
    const cash = await req('POST', '/transactions', {
      txnType: 'cash_sale', txnDate: '2026-11-03', contactId: c.customer, depositToAccountId: c.roles['payments_clearing'],
      lines: [{ accountId: c.roles['sales'], itemId: k.group.id, quantity: '1', unitPrice: '0' }],
    });
    expect([cash.status, cash.json['error']?.code], JSON.stringify(cash.json)).toEqual([400, 'GROUP_INVALID']);
  });
});

describe('fail-closed edits (GROUP_LINES_MISSING)', () => {
  it.each(['invoice', 'sales_receipt', 'credit_memo'] as const)('%s: a PUT that sends no group is 409 unless groupLinesComplete', async (docType) => {
    const k = await kit();
    const doc = await post(docType, k.lines);
    const got = await getDoc(docType, doc['id']);
    const flat = k.lines.slice(1).map(({ group: _g, ...l }) => l);
    const old = await req('PUT', `${docPath[docType]}/${doc['id']}`, { ...docBody(docType, flat), expectedUpdatedAt: got['updatedAt'] });
    expect([old.status, old.json['error']?.code, old.json['error']?.details?.keys], JSON.stringify(old.json)).toEqual([409, 'GROUP_LINES_MISSING', [1]]);
    expect((await getDoc(docType, doc['id']))['updatedAt']).toBe(got['updatedAt']);
    const ok = await req('PUT', `${docPath[docType]}/${doc['id']}`, { ...docBody(docType, flat), expectedUpdatedAt: got['updatedAt'], groupLinesComplete: true });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const after = await getDoc(docType, doc['id']);
    expect(headers(after)).toEqual([]);
    expect(same(docTotal(after), '356.00')).toBe(true);
  });

  it('PUT /transactions/:id on a grouped sales receipt (the legacy cash-sale edit) is 409', async () => {
    const k = await kit();
    const doc = await post('sales_receipt', k.lines);
    const legacy = {
      txnType: 'cash_sale', txnDate: '2026-11-03', contactId: c.customer, depositToAccountId: c.roles['payments_clearing'],
      lines: [{ accountId: c.roles['sales'], quantity: '1', unitPrice: '356.00' }],
    };
    const r = await req('PUT', `/transactions/${doc['id']}`, legacy);
    expect([r.status, r.json['error']?.code], JSON.stringify(r.json)).toEqual([409, 'GROUP_LINES_MISSING']);
    const ok = await req('PUT', `/transactions/${doc['id']}`, { ...legacy, groupLinesComplete: true });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  });
});

describe('copies, print, reports and void', () => {
  it('invoice and transaction duplicates and recurring lines keep the groups', async () => {
    const k = await kit(false);
    const inv = await post('invoice', [...k.lines, { itemId: (await makeItem({ name: 'd10', itemType: 'discount', discountPercent: '10' })).id }]);
    const want = (d: Record<string, any>) => headers(d).map((l) => [l['group'].key, l['printMembers'], new Decimal(l['groupQuantity']).toString(), l['groupAmount']]);
    expect(want(inv)).toEqual([[1, false, '2', '356.00']]);

    const dup = await req('POST', `/invoices/${inv['id']}/duplicate`);
    expect(dup.status, JSON.stringify(dup.json)).toBe(201);
    const dupDoc = await getDoc('invoice', dup.json['invoice'].id);
    expect(want(dupDoc)).toEqual(want(inv));
    expect(dupDoc['total']).toBe(inv['total']);

    const tdup = await req('POST', `/transactions/${inv['id']}/duplicate`);
    expect(tdup.status, JSON.stringify(tdup.json)).toBe(201);
    const copy = await ledger.getTransaction(c.tenantId, tdup.json['transaction'].id, c.companyId);
    expect(copy.lines.filter((l: any) => l.group).map((l: any) => [l.group.key, l.group.role, l.printMembers ?? null]))
      .toEqual([[1, 'header', false], [1, 'member', null], [1, 'member', null]]);
    expect(same(copy.total!, inv['total'])).toBe(true);

    const stored = await ledger.getTransaction(c.tenantId, inv['id'], c.companyId);
    const rec = recurringInvoiceLines(stored.lines, c.roles['accounts_receivable']);
    expect(rec.filter((l: any) => l.group).map((l: any) => [l.group.key, l.group.role, l.printMembers ?? null]))
      .toEqual([[1, 'header', false], [1, 'member', null], [1, 'member', null]]);
  });

  it('prints expanded (header, members, total) or collapsed (one row)', async () => {
    const k = await kit(true);
    const expanded = await post('invoice', k.lines);
    const html = await getInvoiceHtml(c.tenantId, expanded['id']);
    expect(html).toContain('Labor');
    expect(html).toContain('Mulch');
    expect(html).toContain('Total Spring kit');

    const collapsed = await post('invoice', k.lines.map((l, i) => (i === 0 ? { ...l, printMembers: false } : l)));
    const html2 = await getInvoiceHtml(c.tenantId, collapsed['id']);
    expect(html2).toContain('Spring kit');
    expect(html2).not.toContain('Labor');
    expect(html2).not.toContain('Mulch');
    expect(html2).toContain('$178.00');
    expect(html2).toContain('$356.00');

    // Back-to-back groups, both orders: each expanded group's total follows its own members.
    const second = (print: boolean, desc: string) => [
      { ...k.lines[0]!, group: { key: 2, role: 'header' }, groupQuantity: '1', printMembers: print, description: desc },
      { ...k.lines[2]!, group: { key: 2, role: 'member' }, description: 'Bark' },
    ];
    const order = (html: string, words: string[]) => words.map((w) => html.indexOf(w));
    const both = await getInvoiceHtml(c.tenantId, (await post('invoice', [...k.lines, ...second(true, 'Fall kit')]))['id']);
    const at = order(both, ['Spring kit', 'Labor', 'Mulch', 'Total Spring kit', 'Fall kit', 'Bark', 'Total Fall kit']);
    expect(at.every((x) => x >= 0), String(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const mixed = await getInvoiceHtml(c.tenantId, (await post('invoice', [...k.lines, ...second(false, 'Fall kit')]))['id']);
    const at2 = order(mixed, ['Labor', 'Mulch', 'Total Spring kit', 'Fall kit']);
    expect(at2.every((x) => x >= 0), String(at2)).toBe(true);
    expect([...at2].sort((a, b) => a - b)).toEqual(at2);
    expect(mixed).not.toContain('Bark');
  });

  it('Sales by Item leaves the header out; a void keeps the CHECK', async () => {
    const k = await kit();
    const inv = await post('invoice', k.lines);
    const report = await buildSalesByItem(c.tenantId, '2026-11-01', '2026-11-30', c.companyId);
    const ids = (report.data as Array<Record<string, unknown>>).map((r) => r['item_id']);
    expect(ids).toContain(k.labor.id);
    expect(ids).not.toContain(k.group.id);
    // Cash basis: a paid sales receipt, the same rows.
    await post('sales_receipt', k.lines);
    const cash = await buildSalesByItem(c.tenantId, '2026-11-01', '2026-11-30', c.companyId, null, 'cash');
    const cashIds = (cash.data as Array<Record<string, unknown>>).map((r) => r['item_id']);
    expect(cashIds).toContain(k.labor.id);
    expect(cashIds).not.toContain(k.group.id);

    const v = await req('POST', `/invoices/${inv['id']}/void`, { reason: 'test' });
    expect(v.status, JSON.stringify(v.json)).toBe(200);
    const after = await ledger.getTransaction(c.tenantId, inv['id'], c.companyId);
    expect(after.status).toBe('void');
  });
});
