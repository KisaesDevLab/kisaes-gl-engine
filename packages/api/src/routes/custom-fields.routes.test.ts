// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Custom fields (custom-fields-v1; ClientLedger U-338), through the HTTP
// routes: definitions (limit, names, archive, delete in use), values on
// contacts and items (merge, kinds, archived fields), line values on
// invoices, bills and journal entries (read back; an edit that sends none
// keeps matching lines' values and notes the rest; customValuesComplete;
// kept archived values; void reversal), and Report
// Builder filter and group-by (accrual; line fields 400 NOT_ON_CASH).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { customFields, journalLines, transactions } from '../db/schema/index.js';
import { customFieldsRouter } from './custom-fields.routes.js';
import { contactsRouter } from './contacts.routes.js';
import { itemsRouter } from './items.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { billsRouter } from './bills.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { reportBuilderRouter } from './report-builder.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import * as ledger from '../services/ledger.service.js';
import { makeCompany, cleanTenant, suffix, type Co } from '../services/templates/templates.test-helpers.js';

let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];
let c: Co;

interface Res { status: number; json: any }
function call(method: string, p: string, body?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path: `/api/v1${p}`, method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}`, 'X-Company-Id': c.companyId, ...(data ? { 'Content-Length': String(data.length) } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (x) => chunks.push(x));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = raw; }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function field(body: Record<string, unknown>) {
  const r = await call('POST', '/custom-fields', body);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.customField as { id: string; updatedAt: string };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1/custom-fields', customFieldsRouter);
  app.use('/api/v1/contacts', contactsRouter);
  app.use('/api/v1/items', itemsRouter);
  app.use('/api/v1/invoices', invoicesRouter);
  app.use('/api/v1/bills', billsRouter);
  app.use('/api/v1/transactions', transactionsRouter);
  app.use('/api/v1/report-builder', reportBuilderRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); }); });
  c = await makeCompany(`cf${suffix().slice(-4)}`, tenantIds);
}, 120_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  for (const t of tenantIds) await db.delete(customFields).where(eq(customFields.tenantId, t));
  while (tenantIds.length) await cleanTenant(tenantIds.pop()!);
});

it('advertises custom-fields-v1', () => {
  expect(DESKTOP_CAPABILITIES).toContain('custom-fields-v1');
});

describe('definitions', () => {
  it('creates, lists, edits, archives and deletes; names, kinds, the limit and use are checked', async () => {
    const f = await field({ appliesTo: 'vendor', name: 'Account rep', kind: 'text' });
    expect((await call('POST', '/custom-fields', { appliesTo: 'vendor', name: 'account REP', kind: 'text' })).json.error?.code).toBe('CUSTOM_FIELD_NAME_IN_USE');
    // Same name on another kind of record is fine.
    await field({ appliesTo: 'item', name: 'Account rep', kind: 'text' });
    expect((await call('POST', '/custom-fields', { appliesTo: 'vendor', name: 'Tier', kind: 'choice' })).status).toBe(400);
    expect((await call('POST', '/custom-fields', { appliesTo: 'vendor', name: 'Tier', kind: 'text', choices: ['A'] })).status).toBe(400);
    expect((await call('POST', '/custom-fields', { appliesTo: 'vendor', name: 'Tier', kind: 'text', lineForms: ['bill'] })).status).toBe(400);

    for (let i = 0; i < 14; i++) await field({ appliesTo: 'vendor', name: `V${i}`, kind: 'number' });
    const over = await call('POST', '/custom-fields', { appliesTo: 'vendor', name: 'V-over', kind: 'number' });
    expect([over.status, over.json.error?.code]).toEqual([409, 'CUSTOM_FIELD_LIMIT']);
    // Archive one: room again; bringing it back is over the limit.
    const arch = await call('PUT', `/custom-fields/${f.id}`, { isArchived: true });
    expect(arch.status, JSON.stringify(arch.json)).toBe(200);
    const extra = await field({ appliesTo: 'vendor', name: 'V-15', kind: 'date' });
    expect((await call('PUT', `/custom-fields/${f.id}`, { isArchived: false })).json.error?.code).toBe('CUSTOM_FIELD_LIMIT');
    expect((await call('GET', '/custom-fields?appliesTo=vendor')).json.data).toHaveLength(15);
    expect((await call('GET', '/custom-fields?appliesTo=vendor&includeArchived=true')).json.data).toHaveLength(16);

    // Unused: deleted. Used: 409.
    expect((await call('DELETE', `/custom-fields/${extra.id}`)).status).toBe(200);
    const vendorPut = await call('PUT', `/contacts/${c.vendor}`, { customValues: { [f.id]: 'Dana' } });
    expect(vendorPut.status).toBe(400); // archived
    await call('PUT', `/custom-fields/${f.id}`, { isArchived: false });
    expect((await call('PUT', `/contacts/${c.vendor}`, { customValues: { [f.id]: 'Dana' } })).status).toBe(200);
    const inUse = await call('DELETE', `/custom-fields/${f.id}`);
    expect([inUse.status, inUse.json.error?.code, inUse.json.error?.details?.contacts]).toEqual([409, 'CUSTOM_FIELD_IN_USE', 1]);
    expect((await call('GET', `/custom-fields/${crypto.randomUUID()}`)).status).toBe(404);
    for (const r of (await call('GET', '/custom-fields?appliesTo=vendor&includeArchived=true')).json.data) {
      if (r.id !== f.id) await call('PUT', `/custom-fields/${r.id}`, { isArchived: true });
    }
  });
});

describe('values on customers and items', () => {
  it('merges keys, checks kinds and the record type, keeps archived values unchanged', async () => {
    const gate = await field({ appliesTo: 'customer', name: 'Gate code', kind: 'text' });
    const visits = await field({ appliesTo: 'customer', name: 'Visits', kind: 'number' });
    const since = await field({ appliesTo: 'customer', name: 'Since', kind: 'date' });
    const vip = await field({ appliesTo: 'customer', name: 'VIP', kind: 'yes_no' });
    const zone = await field({ appliesTo: 'customer', name: 'Zone', kind: 'choice', choices: ['North', 'South'] });
    const serial = await field({ appliesTo: 'item', name: 'Serial', kind: 'text' });

    const put = (body: unknown) => call('PUT', `/contacts/${c.customer}`, body);
    let r = await put({ customValues: { [gate.id]: ' 4411 ', [visits.id]: '12.5', [since.id]: '2026-02-01', [vip.id]: true, [zone.id]: 'north' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.contact.customValues).toEqual({ [gate.id]: '4411', [visits.id]: '12.5', [since.id]: '2026-02-01', [vip.id]: true, [zone.id]: 'North' });
    // Keys left out are kept; null clears one.
    r = await put({ customValues: { [visits.id]: null } });
    expect(Object.keys(r.json.contact.customValues).sort()).toEqual([gate.id, since.id, vip.id, zone.id].sort());
    for (const bad of [{ [visits.id]: '1.23456' }, { [visits.id]: 1 }, { [since.id]: '2026-02-30' }, { [vip.id]: 'yes' }, { [zone.id]: 'East' }, { [serial.id]: 'x' }]) {
      const b = await put({ customValues: bad });
      expect(b.status, JSON.stringify(bad)).toBe(400);
    }
    // A customer field on a vendor is refused.
    expect((await call('PUT', `/contacts/${c.vendor}`, { customValues: { [gate.id]: '1' } })).status).toBe(400);
    // Removed choice and archived field: the stored value may be sent back unchanged.
    await call('PUT', `/custom-fields/${zone.id}`, { choices: ['South'] });
    await call('PUT', `/custom-fields/${gate.id}`, { isArchived: true });
    expect((await put({ customValues: { [zone.id]: 'North', [gate.id]: '4411' } })).status).toBe(200);
    expect((await put({ customValues: { [gate.id]: '9999' } })).status).toBe(400);
    await call('PUT', `/custom-fields/${gate.id}`, { isArchived: false });

    const item = await call('POST', '/items', { name: `Mower ${suffix()}`, incomeAccountId: c.income, customValues: { [serial.id]: 'SN-1' } });
    expect(item.status, JSON.stringify(item.json)).toBe(201);
    expect(item.json.item.customValues).toEqual({ [serial.id]: 'SN-1' });
    const ie = await call('PUT', `/items/${item.json.item.id}`, { customValues: { [serial.id]: '' } });
    expect(ie.json.item.customValues).toBeNull();
  });
});

describe('line values', () => {
  it('invoice lines read back; an edit without them is 409 unless complete; archived values kept; voids carry them', async () => {
    const lot = await field({ appliesTo: 'line', name: 'Lot', kind: 'text', lineForms: ['invoice', 'journal_entry'] });
    const body = (extra: Record<string, unknown> = {}, lineExtra: Record<string, unknown> = {}) => ({
      txnDate: '2026-03-01', contactId: c.customer,
      lines: [{ accountId: c.income, description: 'Mowing', quantity: '1', unitPrice: '100.00', ...lineExtra }], ...extra,
    });
    const inv = await call('POST', '/invoices', body({}, { customValues: { [lot.id]: 'L-7' } }));
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const id = inv.json.invoice.id as string;
    const read = await call('GET', `/invoices/${id}`);
    const form = (read.json.invoice.lines as any[]).filter((l) => l.accountId === c.income);
    expect(form[0].customValues).toEqual({ [lot.id]: 'L-7' });

    // An edit without values (an older client) keeps them on the matching line (owner 2026-12-12).
    const older = await call('PUT', `/invoices/${id}`, body({ txnNumber: inv.json.invoice.txnNumber }));
    expect(older.status, JSON.stringify(older.json)).toBe(200);
    const kept = ((await call('GET', `/invoices/${id}`)).json.invoice.lines as any[]).filter((l) => l.accountId === c.income);
    expect(kept[0].customValues).toEqual({ [lot.id]: 'L-7' });
    await call('PUT', `/custom-fields/${lot.id}`, { isArchived: true });
    // Sent back unchanged while archived: fine. A new value: 400.
    expect((await call('PUT', `/invoices/${id}`, body({}, { customValues: { [lot.id]: 'L-7' }, unitPrice: '110.00' }))).status).toBe(200);
    expect((await call('PUT', `/invoices/${id}`, body({}, { customValues: { [lot.id]: 'L-8' } }))).status).toBe(400);
    await call('PUT', `/custom-fields/${lot.id}`, { isArchived: false });
    const cleared = await call('PUT', `/invoices/${id}`, body({ customValuesComplete: true }));
    expect(cleared.status, JSON.stringify(cleared.json)).toBe(200);
    const stored = await db.select({ cv: journalLines.customValues }).from(journalLines)
      .where(and(eq(journalLines.tenantId, c.tenantId), eq(journalLines.transactionId, id)));
    expect(stored.every((r) => r.cv === null)).toBe(true);

    // Journal entry: values on lines, the void's reversal lines keep them.
    const je = await call('POST', '/transactions', {
      txnType: 'journal_entry', txnDate: '2026-03-02',
      lines: [
        { accountId: c.expense, debit: '25.00', credit: '0', customValues: { [lot.id]: 'L-9' } },
        { accountId: c.bank, debit: '0', credit: '25.00' },
      ],
    });
    expect(je.status, JSON.stringify(je.json)).toBe(201);
    const jeId = je.json.transaction.id as string;
    await ledger.voidTransaction(c.tenantId, jeId, 'test', c.userId);
    const jl = await db.select({ cv: journalLines.customValues, rev: journalLines.isVoidReversal }).from(journalLines)
      .where(and(eq(journalLines.tenantId, c.tenantId), eq(journalLines.transactionId, jeId)));
    expect(jl.filter((r) => r.cv !== null).map((r) => r.rev).sort()).toEqual([false, true]);
  });
});

describe('imported history (U-322, Q-P47p)', () => {
  it('keeps line values locked like amounts: a changed value is 409 IMPORT_HISTORICAL_LOCKED, the same values pass', async () => {
    const lot = await field({ appliesTo: 'line', name: 'Batch', kind: 'text' });
    const lines = (v: string) => [
      { accountId: c.expense, debit: '12.00', credit: '0', customValues: { [lot.id]: v } },
      { accountId: c.bank, debit: '0', credit: '12.00' },
    ];
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-05-01', memo: 'old', lines: lines('B-1') });
    expect(je.status, JSON.stringify(je.json)).toBe(201);
    const id = je.json.transaction.id as string;
    await db.update(transactions).set({ source: 'import_historical' }).where(eq(transactions.id, id));

    const changed = await call('PUT', `/transactions/${id}`, { txnType: 'journal_entry', txnDate: '2026-05-01', memo: 'old', lines: lines('B-2') });
    expect([changed.status, changed.json.error?.code], JSON.stringify(changed.json)).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);
    expect(JSON.stringify(changed.json.error?.details)).toContain('customValues');
    const same = await call('PUT', `/transactions/${id}`, { txnType: 'journal_entry', txnDate: '2026-05-01', memo: 'new memo', lines: lines(' B-1 ') });
    expect(same.status, JSON.stringify(same.json)).toBe(200);
    const stored = await db.select({ cv: journalLines.customValues }).from(journalLines)
      .where(and(eq(journalLines.tenantId, c.tenantId), eq(journalLines.transactionId, id), eq(journalLines.accountId, c.expense)));
    expect(stored[0]!.cv).toEqual({ [lot.id]: 'B-1' });
  });
});

describe('Report Builder', () => {
  it('filters and groups by line and customer fields; line fields are accrual only', async () => {
    const job = await field({ appliesTo: 'line', name: 'Job', kind: 'choice', choices: ['Roof', 'Deck'] });
    const region = await field({ appliesTo: 'customer', name: 'Region', kind: 'text' });
    await call('PUT', `/contacts/${c.customer}`, { customValues: { [region.id]: 'East' } });
    const post = async (amount: string, jobValue: string | null) => {
      const r = await call('POST', '/transactions', {
        txnType: 'journal_entry', txnDate: '2026-04-01',
        lines: [
          { accountId: c.expense2, debit: amount, credit: '0', contactId: c.customer, ...(jobValue ? { customValues: { [job.id]: jobValue } } : {}) },
          { accountId: c.bank, debit: '0', credit: amount },
        ],
      });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
    };
    await post('10.00', 'Roof');
    await post('20.00', 'Roof');
    await post('5.00', 'Deck');
    await post('7.00', null);

    const section = (filters: unknown[], groupBy: unknown[]) => ({
      schemaVersion: 1, kind: 'builder', dates: { mode: 'range' },
      columns: { detailFields: [], compare: [], headers: {} },
      nodes: [{
        type: 'section', id: 'exp', caption: 'Expenses', source: 'gl', measure: 'amount',
        filters: [{ field: 'account', op: 'in', ids: [c.expense2] }, ...filters], groupBy,
        display: 'summary', defaultExpanded: false, showTotal: true, hideZero: true,
      }],
    });
    const run = (def: unknown, basis = 'accrual') => call('POST', '/report-builder/run', {
      definition: def, fiscalYearStarts: ['2026-01-01'], dates: { from: '2026-01-01', to: '2026-12-31' }, basis,
    });
    const total = (j: any) => (j.rows as any[]).find((r) => r.kind === 'total')?.cells.filter((x: string | null) => x !== null).pop();

    const roof = await run(section([{ field: 'custom_field', customFieldId: job.id, op: 'in', values: ['Roof'] }], []));
    expect(roof.status, JSON.stringify(roof.json).slice(0, 400)).toBe(200);
    expect(Number(total(roof.json))).toBe(30);
    const none = await run(section([{ field: 'custom_field', customFieldId: job.id, op: 'is_none' }], []));
    expect(Number(total(none.json))).toBe(7);
    const east = await run(section([{ field: 'custom_field', customFieldId: region.id, op: 'in', values: ['East'] }], []));
    expect(Number(total(east.json))).toBe(42);

    const grouped = await run(section([], [{ key: 'custom_field', customFieldId: job.id }]));
    expect(grouped.status, JSON.stringify(grouped.json).slice(0, 400)).toBe(200);
    const captions = (grouped.json.rows as any[]).filter((r) => r.kind !== 'total' && r.kind !== 'header').map((r) => r.caption);
    expect(captions).toEqual(expect.arrayContaining(['Roof', 'Deck', 'No value']));

    const cash = await run(section([{ field: 'custom_field', customFieldId: job.id, op: 'in', values: ['Roof'] }], []), 'cash');
    expect([cash.status, cash.json.error?.details?.code]).toEqual([400, 'NOT_ON_CASH']);
    const cashRegion = await run(section([{ field: 'custom_field', customFieldId: region.id, op: 'in', values: ['East'] }], []), 'cash');
    expect(cashRegion.status, JSON.stringify(cashRegion.json).slice(0, 400)).toBe(200);

    // A custom field filter without its id is a schema error.
    const bad = await run(section([{ field: 'custom_field', op: 'in', values: ['Roof'] }], []));
    expect(bad.status).toBe(400);
  });
});

describe('edits from a client that sends no values (owner 2026-12-12: keep, never refuse)', () => {
  const audits = (txnId: string) => db.execute(sql`
    SELECT after_data FROM audit_log WHERE tenant_id = ${c.tenantId} AND entity_type = 'custom_values' AND entity_id = ${txnId}`)
    .then((r) => r.rows.map((x) => {
      const v = (x as { after_data: unknown }).after_data;
      return typeof v === 'string' ? v : JSON.stringify(v);
    }));
  const lineValuesOf = async (txnId: string) => (await db.select({ a: journalLines.accountId, d: journalLines.debit, cv: journalLines.customValues })
    .from(journalLines).where(and(eq(journalLines.tenantId, c.tenantId), eq(journalLines.transactionId, txnId), eq(journalLines.isVoidReversal, false)))
    .orderBy(journalLines.lineOrder, journalLines.id));

  it('matches lines by account and amount, in stored order when several match; no note when nothing is dropped', async () => {
    const tag = await field({ appliesTo: 'line', name: 'Crew', kind: 'text' });
    const lines = (withValues: boolean) => [
      { accountId: c.expense, debit: '15.00', credit: '0', ...(withValues ? { customValues: { [tag.id]: 'Crew A' } } : {}) },
      { accountId: c.expense, debit: '15.00', credit: '0', ...(withValues ? { customValues: { [tag.id]: 'Crew B' } } : {}) },
      { accountId: c.expense2, debit: '5.00', credit: '0', ...(withValues ? { customValues: { [tag.id]: 'Crew C' } } : {}) },
      { accountId: c.bank, debit: '0', credit: '35.00' },
    ];
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-06-01', lines: lines(true) });
    expect(je.status, JSON.stringify(je.json)).toBe(201);
    const id = je.json.transaction.id as string;
    // Sent back without values, the 5.00 line first and with amounts written "15" (decimal compare).
    const sent = lines(false);
    const edit = await call('PUT', `/transactions/${id}`, {
      txnType: 'journal_entry', txnDate: '2026-06-01', memo: 'edited elsewhere',
      lines: [sent[2], { ...sent[0], debit: '15' }, sent[1], sent[3]],
    });
    expect(edit.status, JSON.stringify(edit.json)).toBe(200);
    const after = await lineValuesOf(id);
    expect(after.map((r) => r.cv)).toEqual([{ [tag.id]: 'Crew C' }, { [tag.id]: 'Crew A' }, { [tag.id]: 'Crew B' }, null]);
    expect(await audits(id)).toEqual([]);
  });

  it('drops the values of a line it cannot match and writes an audit note with the count only', async () => {
    const tag = await field({ appliesTo: 'line', name: 'Unit no', kind: 'text' });
    const shade = await field({ appliesTo: 'line', name: 'Shade', kind: 'choice', choices: ['Oak', 'Ash'] });
    const bill = await call('POST', '/bills', {
      contactId: c.vendor, txnDate: '2026-06-02',
      lines: [
        { accountId: c.expense, amount: '40.00', customValues: { [tag.id]: 'U-12', [shade.id]: 'Oak' } },
        { accountId: c.expense2, amount: '9.00', customValues: { [tag.id]: 'U-13' } },
      ],
    });
    expect(bill.status, JSON.stringify(bill.json)).toBe(201);
    const id = (bill.json.bill ?? bill.json.transaction).id as string;
    // The 40.00 line changed amount: its two values are dropped; the 9.00 line keeps its value.
    const edit = await call('PUT', `/bills/${id}`, {
      contactId: c.vendor, txnDate: '2026-06-02',
      lines: [{ accountId: c.expense, amount: '45.00' }, { accountId: c.expense2, amount: '9.00' }],
    });
    expect(edit.status, JSON.stringify(edit.json)).toBe(200);
    const after = (await lineValuesOf(id)).filter((r) => r.a === c.expense || r.a === c.expense2);
    expect(after.map((r) => [r.a, r.cv])).toEqual([[c.expense, null], [c.expense2, { [tag.id]: 'U-13' }]]);
    const notes = await audits(id);
    expect(notes).toHaveLength(1);
    expect(JSON.parse(notes[0]!)).toEqual({ transactionId: id, droppedValues: 2, reason: 'lines_sent_without_custom_values' });
    // No values or amounts in the note (the transaction id is left out: a uuid can contain any digits).
    const withoutId = notes[0]!.replace(id, '');
    for (const secret of ['U-12', 'Oak', '40', '45']) expect(withoutId).not.toContain(secret);
  });

  it('keeps customer and item values when a save leaves them out', async () => {
    const terr = await field({ appliesTo: 'customer', name: 'Territory', kind: 'text' });
    expect((await call('PUT', `/contacts/${c.customer}`, { customValues: { [terr.id]: 'West' } })).status).toBe(200);
    const r = await call('PUT', `/contacts/${c.customer}`, { notes: 'edited elsewhere' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.contact.customValues?.[terr.id]).toBe('West');
    const bin = await field({ appliesTo: 'item', name: 'Bin', kind: 'text' });
    const item = await call('POST', '/items', { name: `Rake ${suffix()}`, incomeAccountId: c.income, customValues: { [bin.id]: 'B4' } });
    const ie = await call('PUT', `/items/${item.json.item.id}`, { description: 'edited elsewhere' });
    expect(ie.status, JSON.stringify(ie.json)).toBe(200);
    expect(ie.json.item.customValues).toEqual({ [bin.id]: 'B4' });
  });
});
