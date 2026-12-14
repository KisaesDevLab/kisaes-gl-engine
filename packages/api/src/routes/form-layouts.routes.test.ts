// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Form layouts v2 (U-340, form-layouts-v2):
//   - the shared design checks accept what ClientLedger's form_design.rs
//     writes and refuse what can't print (money hidden, too many columns,
//     widths, nudge off the sheet);
//   - layouts per form type: each form's "Standard" default (a copy of the
//     invoice default), names unique per form type, one default per form
//     type, the invoice list unchanged for older clients;
//   - a design is kept in step with the U-130 options both ways;
//   - layoutId by form type on invoices, sales receipts and statement runs;
//     the client's invoice layout on new sales receipts only until the
//     company has sales receipt layouts;
//   - the engine PDF prints a design's title, details and columns;
//   - U-340a (form-layouts-project-v1): the `project` header detail on
//     invoices, sales receipts and credit memos, printed from the header project.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  contacts, customerStatements, customerStatementRuns, customerStatementSendEvents, customFields, invoiceTemplates,
  journalLines, projects, transactions,
} from '../db/schema/index.js';
import * as customFieldsService from '../services/custom-fields.service.js';
import { checkFormDesign, type FormDesign, type FormDesignFieldDef, type FormLayoutType } from '@kis-books/shared';
import { companyRouter } from './company.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { salesReceiptsRouter } from './sales-receipts.routes.js';
import { creditMemosRouter } from './credit-memos.routes.js';
import { customerStatementRunsRouter, customerStatementsRouter } from './customer-statements.routes.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import * as pdfService from '../services/pdf.service.js';
import { Harness, type Co } from './receivables.test-support.js';

const h = new Harness();
let c: Co;

beforeEach(async () => {
  h.extraCleanup = [async (tid) => {
    await db.delete(customerStatementSendEvents).where(eq(customerStatementSendEvents.tenantId, tid));
    await db.delete(customerStatements).where(eq(customerStatements.tenantId, tid));
    await db.delete(customerStatementRuns).where(eq(customerStatementRuns.tenantId, tid));
    await db.delete(invoiceTemplates).where(eq(invoiceTemplates.tenantId, tid));
    await db.delete(customFields).where(eq(customFields.tenantId, tid));
    // U-340a: documents name projects (RESTRICT), so they go first.
    if ((await db.select({ id: projects.id }).from(projects).where(eq(projects.tenantId, tid))).length) {
      await db.delete(journalLines).where(eq(journalLines.tenantId, tid));
      await db.delete(transactions).where(eq(transactions.tenantId, tid));
      await db.delete(projects).where(eq(projects.tenantId, tid));
    }
  }];
  await h.start([
    ['/api/v1/company', companyRouter], ['/api/v1/invoices', invoicesRouter],
    ['/api/v1/sales-receipts', salesReceiptsRouter], ['/api/v1/credit-memos', creditMemosRouter],
    ['/api/v1/customer-statement-runs', customerStatementRunsRouter], ['/api/v1/customer-statements', customerStatementsRouter],
  ]);
  c = await h.company();
});
afterEach(async () => { await h.stop(); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (...a: Parameters<Harness['request']>) => h.request(...a) as Promise<{ status: number; json: any }>;
const L = '/api/v1/company/invoice-layouts';
const key = () => ({ 'Idempotency-Key': crypto.randomUUID() });
const list = async (formType?: FormLayoutType) =>
  (await call('GET', `${L}${formType ? `?formType=${formType}` : ''}`, c.token)).json.data as any[];
const create = (b: Record<string, unknown>) => call('POST', L, c.token, b);
const put = (id: string, b: Record<string, unknown>) => call('PUT', `${L}/${id}`, c.token, b);
const line = () => ({ accountId: c.roles['sales'], description: 'Exam', quantity: '2', unitPrice: '40.00' });

/** What ClientLedger's FormDesign::standard(form).to_json() sends. */
function desktopStandard(form: FormLayoutType): FormDesign {
  const h = (key: string, shown = true) => ({ key, shown, label: null });
  const col = (key: string, shown = true) => ({ key, shown, label: null, widthTenthsMm: null });
  const header = form === 'invoice' ? [h('number'), h('date'), h('dueDate'), h('terms'), h('poNumber')]
    : form === 'sales_receipt' ? [h('number'), h('date'), h('paymentMethod'), h('reference')]
      : form === 'credit_memo' ? [h('number'), h('date')]
        : [h('number'), h('statementDate'), h('previousBalance'), h('amountDue')];
  const columns = form === 'statement'
    ? [col('date'), col('transaction'), col('dueDate'), col('amount'), col('openAmount'), col('balance')]
    : [col('item', false), col('description'), col('serviceDate', form === 'invoice'), col('quantity'), col('rate'), col('amount')];
  return {
    version: 1, title: null, headerFields: header, columns, showShipTo: form === 'invoice', logoPosition: 'right',
    accentColor: null, font: 'sans', nudge: { xTenthsMm: 0, yTenthsMm: 0 },
  } as FormDesign;
}

const codes = (form: FormLayoutType, d: FormDesign) => checkFormDesign(form, d).map((p) => p.code);

describe('form-layouts-v2 (U-340): design checks', () => {
  it('advertises the capability', () => {
    expect(DESKTOP_CAPABILITIES).toContain('form-layouts-v2');
  });

  it('accepts the desktop standard design of every form, and (without definitions) any custom field id', () => {
    for (const f of ['invoice', 'sales_receipt', 'credit_memo', 'statement'] as const) expect(codes(f, desktopStandard(f))).toEqual([]);
    const d = desktopStandard('invoice');
    d.columns!.splice(4, 0, { customFieldId: crypto.randomUUID(), shown: true, label: 'Lot', widthTenthsMm: null });
    d.headerFields!.push({ customFieldId: crypto.randomUUID(), shown: false, label: null });
    expect(codes('invoice', d)).toEqual([]);
  });

  it('refuses a hidden or narrowed money column, a hidden required detail and details of another form', () => {
    const d = desktopStandard('invoice');
    d.columns!.find((x) => x.key === 'amount')!.shown = false;
    d.headerFields!.find((x) => x.key === 'number')!.shown = false;
    expect(codes('invoice', d)).toEqual(['REQUIRED', 'REQUIRED']);
    const narrow = desktopStandard('statement');
    narrow.columns!.find((x) => x.key === 'openAmount')!.widthTenthsMm = 400;
    expect(codes('statement', narrow)).toEqual(['WIDTH_OUT_OF_RANGE']);
    const flex = desktopStandard('credit_memo');
    flex.columns!.find((x) => x.key === 'description')!.widthTenthsMm = 500;
    expect(codes('credit_memo', flex)).toEqual(['WIDTH_OUT_OF_RANGE']);
    const other = desktopStandard('credit_memo');
    other.headerFields!.push({ key: 'terms', shown: true, label: null });
    other.columns!.push({ key: 'balance', shown: true, label: null, widthTenthsMm: null });
    expect(codes('credit_memo', other)).toEqual(['NOT_FOR_FORM', 'NOT_FOR_FORM']);
    const cf = desktopStandard('statement');
    cf.columns!.push({ customFieldId: crypto.randomUUID(), shown: true, label: null, widthTenthsMm: null });
    expect(codes('statement', cf)).toEqual(['CUSTOM_FIELD_WRONG_SCOPE']);
  });

  it('refuses too many columns or details, columns that do not fit, long text and a nudge off the sheet', () => {
    const many = desktopStandard('invoice');
    many.columns!.find((x) => x.key === 'item')!.shown = true;
    for (let i = 0; i < 3; i++) many.columns!.push({ customFieldId: crypto.randomUUID(), shown: true, label: null, widthTenthsMm: null });
    expect(codes('invoice', many)).toEqual(['TOO_MANY']);
    // Only active fields shown on this form count (archived ones are kept and don't print).
    const ids = many.columns!.filter((x) => x.customFieldId).map((x) => x.customFieldId!);
    const defs = new Map<string, FormDesignFieldDef>(ids.map((id, i) => [id, { appliesTo: 'line', lineForms: null, isArchived: i > 0 }]));
    expect(checkFormDesign('invoice', many, { customFields: defs }).map((p) => p.code)).toEqual([]);
    defs.set(ids[1]!, { appliesTo: 'line', lineForms: null, isArchived: false });
    defs.set(ids[2]!, { appliesTo: 'line', lineForms: null, isArchived: false });
    expect(checkFormDesign('invoice', many, { customFields: defs }).map((p) => p.code)).toEqual(['TOO_MANY']);
    // A line field not shown on this form, a customer field as a column, an unknown id.
    defs.set(ids[1]!, { appliesTo: 'line', lineForms: ['bill'], isArchived: false });
    defs.set(ids[2]!, { appliesTo: 'customer', lineForms: null, isArchived: false });
    defs.delete(ids[0]!);
    expect(checkFormDesign('invoice', many, { customFields: defs }).map((p) => p.code))
      .toEqual(['CUSTOM_FIELD_UNKNOWN', 'CUSTOM_FIELD_WRONG_SCOPE', 'CUSTOM_FIELD_WRONG_SCOPE']);
    // An id the stored design already had (a field deleted since) is kept.
    expect(checkFormDesign('invoice', many, { customFields: defs, keepUnknown: new Set([ids[0]!]) }).map((p) => p.code))
      .toEqual(['CUSTOM_FIELD_WRONG_SCOPE', 'CUSTOM_FIELD_WRONG_SCOPE']);
    const details = desktopStandard('invoice');
    details.headerFields!.push({ customFieldId: crypto.randomUUID(), shown: true, label: null });
    expect(codes('invoice', details)).toEqual(['TOO_MANY']);
    const wide = desktopStandard('invoice');
    wide.columns!.find((x) => x.key === 'rate')!.widthTenthsMm = 1500;
    expect(codes('invoice', wide)).toEqual([]); // rate gives width back down to its minimum
    wide.columns!.find((x) => x.key === 'amount')!.widthTenthsMm = 1300;
    expect(codes('invoice', wide)).toEqual(['COLUMNS_DONT_FIT']);
    const text = desktopStandard('invoice');
    text.title = 'x'.repeat(41);
    text.columns![1]!.label = 'y'.repeat(31);
    expect(codes('invoice', text)).toEqual(['TITLE_TOO_LONG', 'LABEL_TOO_LONG']);
    text.title = `  ${'x'.repeat(40)}  `;
    text.columns![1]!.label = null;
    expect(codes('invoice', text)).toEqual([]);
    const up = desktopStandard('invoice');
    up.nudge = { xTenthsMm: 127, yTenthsMm: -60 };
    expect(codes('invoice', up)).toEqual([]);
    up.nudge = { xTenthsMm: 0, yTenthsMm: -61 };
    expect(codes('invoice', up)).toEqual(['NUDGE_OFF_PAGE']);
    up.nudge = { xTenthsMm: 0, yTenthsMm: 95 };
    expect(codes('invoice', up)).toEqual(['NUDGE_OFF_PAGE']);
  });
});

describe('form-layouts-v2 (U-340): layouts per form type', () => {
  it('each form gets its own Standard default; the invoice list stays invoice layouts only', async () => {
    const invoice = await list();
    expect(invoice.map((l) => [l.name, l.formType, l.isDefault, l.design])).toEqual([['Standard', 'invoice', true, null]]);
    await put(invoice[0].id, { accentColor: '#123456', footerText: 'Thanks' });
    const sr = await list('sales_receipt');
    expect(sr).toHaveLength(1);
    expect(sr[0]).toMatchObject({ name: 'Standard', formType: 'sales_receipt', isDefault: true, design: null, accentColor: '#123456', footerText: 'Thanks' });
    expect(sr[0].id).not.toBe(invoice[0].id);
    for (const f of ['credit_memo', 'statement'] as const) expect((await list(f)).map((l) => l.formType)).toEqual([f]);
    expect((await list()).map((l) => l.id)).toEqual([invoice[0].id]);
    // GET /company/invoice-template still reads the invoice default.
    const tpl = await call('GET', '/api/v1/company/invoice-template', c.token);
    expect(tpl.json.template.id).toBe(invoice[0].id);
    const bad = await call('GET', `${L}?formType=check`, c.token);
    expect(bad.status).toBe(400);
  });

  it('names are unique per form type; the default is per form type', async () => {
    const st = await create({ name: 'Standard', formType: 'statement', design: desktopStandard('statement') });
    expect(st.status, JSON.stringify(st.json)).toBe(409); // the statement Standard was made first
    const plain = await create({ name: 'Plain', formType: 'statement', design: desktopStandard('statement') });
    expect(plain.status, JSON.stringify(plain.json)).toBe(201);
    expect(plain.json.layout).toMatchObject({ formType: 'statement', isDefault: false });
    expect((await create({ name: 'Plain' })).status).toBe(201); // an invoice layout of the same name
    const d = await call('POST', `${L}/${plain.json.layout.id}/default`, c.token);
    expect(d.status).toBe(200);
    expect((await list('statement')).map((l) => [l.name, l.isDefault])).toEqual([['Plain', true], ['Standard', false]]);
    expect((await list()).filter((l) => l.isDefault).map((l) => l.name)).toEqual(['Standard']);
    const all = await db.select().from(invoiceTemplates).where(eq(invoiceTemplates.tenantId, c.tenantId));
    expect(all.filter((r) => r.isDefault).map((r) => r.formType).sort()).toEqual(['invoice', 'statement']);
  });

  it('stores a design, refuses one that cannot print, and keeps it in step with the U-130 options', async () => {
    const [std] = await list();
    const design = desktopStandard('invoice');
    design.title = '  Tax Invoice ';
    design.columns!.find((x) => x.key === 'quantity')!.shown = false;
    design.headerFields!.find((x) => x.key === 'terms')!.shown = false;
    design.accentColor = '#aa00cc';
    const r = await put(std.id, { design });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.layout.design.title).toBe('Tax Invoice');
    expect(r.json.layout).toMatchObject({ accentColor: '#AA00CC', showTerms: false, columns: { quantity: false, rate: true } });
    // An older client's write changes the design too.
    const old = await put(std.id, { columns: { rate: false }, showTerms: true });
    expect(old.status).toBe(200);
    const after = old.json.layout.design as FormDesign;
    expect(after.columns!.find((x) => x.key === 'rate')!.shown).toBe(false);
    expect(after.headerFields!.find((x) => x.key === 'terms')!.shown).toBe(true);
    const hidden = desktopStandard('invoice');
    hidden.columns!.find((x) => x.key === 'amount')!.shown = false;
    const bad = await put(std.id, { design: hidden });
    expect(bad.status).toBe(400);
    expect(bad.json.error?.code ?? bad.json.code).toBe('FORM_DESIGN_INVALID');
    expect(JSON.stringify(bad.json)).toContain('REQUIRED');
    const shape = await put(std.id, { design: { ...desktopStandard('invoice'), version: 2 } });
    expect(shape.status).toBe(400);
    // A partial design prints only what it lists; an older client's write adds what it turns on.
    const partial = await put(std.id, { design: { version: 1, columns: [{ key: 'description' }, { key: 'amount' }], headerFields: [{ key: 'number' }] } });
    expect(partial.status, JSON.stringify(partial.json)).toBe(200);
    expect(partial.json.layout).toMatchObject({
      columns: { item: false, description: true, serviceDate: false, quantity: false, rate: false }, showTerms: false, showPoNumber: false,
    });
    const on = await put(std.id, { columns: { quantity: true }, showPoNumber: true });
    expect((on.json.layout.design as FormDesign).columns!.map((x) => x.key)).toEqual(['description', 'quantity', 'amount']);
    expect((on.json.layout.design as FormDesign).headerFields!.map((x) => x.key)).toEqual(['number', 'poNumber']);
    expect(on.json.layout).toMatchObject({ columns: { quantity: true }, showPoNumber: true });
    // null goes back to the standard form.
    const reset = await put(std.id, { design: null });
    expect(reset.json.layout.design).toBeNull();
  });
});

describe('form-layouts-v2 (U-340): layoutId by form type', () => {
  it('invoices take invoice layouts; sales receipts take theirs or an invoice layout; statements theirs', async () => {
    const [inv] = await list();
    const [sr] = await list('sales_receipt');
    const [st] = await list('statement');
    const badInvoice = await call('POST', '/api/v1/invoices', c.token,
      { txnDate: '2026-11-04', contactId: c.customer, lines: [line()], layoutId: sr.id });
    expect(badInvoice.status).toBe(400);
    expect(JSON.stringify(badInvoice.json)).toContain('INVOICE_LAYOUT_WRONG_FORM');
    const receipt = (layoutId: string) => call('POST', '/api/v1/sales-receipts', c.token,
      { txnDate: '2026-11-04', contactId: c.customer, lines: [line()], layoutId }, key());
    for (const id of [sr.id, inv.id]) {
      const ok = await receipt(id);
      expect(ok.status, JSON.stringify(ok.json)).toBe(201);
      expect(ok.json.salesReceipt.layoutId).toBe(id);
    }
    const wrong = await receipt(st.id);
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(wrong.json)).toContain('INVOICE_LAYOUT_WRONG_FORM');

    const memo = (layoutId: string) => call('POST', '/api/v1/credit-memos', c.token,
      { txnDate: '2026-11-04', contactId: c.customer, lines: [line()], layoutId }, key());
    const [cm] = await list('credit_memo');
    for (const id of [cm.id, inv.id]) {
      const ok = await memo(id);
      expect(ok.status, JSON.stringify(ok.json)).toBe(201);
      expect(ok.json.creditMemo.layoutId).toBe(id);
    }
    for (const id of [st.id, sr.id]) {
      const no = await memo(id);
      expect(no.status).toBe(400);
      expect(JSON.stringify(no.json)).toContain('INVOICE_LAYOUT_WRONG_FORM');
    }

    const run = (layoutId?: string) => call('POST', '/api/v1/customer-statement-runs', c.token,
      { asOf: '2026-11-30', contactIds: [c.customer], ...(layoutId !== undefined ? { layoutId } : {}) }, key());
    const r = await run(st.id);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.statements[0].layoutId).toBe(st.id);
    const got = await call('GET', `/api/v1/customer-statements/${r.json.statements[0].statementId}`, c.token);
    expect(got.json.statement.layoutId).toBe(st.id);
    const listed = await call('GET', `/api/v1/customer-statements?contactId=${c.customer}`, c.token);
    expect(listed.json.data[0].layoutId).toBe(st.id);
    expect((await run()).json.statements[0].layoutId).toBeNull();
    const badRun = await run(inv.id);
    expect(badRun.status).toBe(400);
    expect(JSON.stringify(badRun.json)).toContain('INVOICE_LAYOUT_WRONG_FORM');
  });

  it('a new sales receipt takes the client’s invoice layout only until the company has sales receipt layouts', async () => {
    const special = await create({ name: 'Special' });
    await db.update(contacts).set({ defaultInvoiceLayoutId: special.json.layout.id }).where(eq(contacts.id, c.customer));
    const receipt = () => call('POST', '/api/v1/sales-receipts', c.token,
      { txnDate: '2026-11-04', contactId: c.customer, lines: [line()] }, key());
    const before = await receipt();
    expect(before.status, JSON.stringify(before.json)).toBe(201);
    expect(before.json.salesReceipt.layoutId).toBe(special.json.layout.id);
    await list('sales_receipt');
    const after = await receipt();
    expect(after.json.salesReceipt.layoutId).toBeNull();
  });
});

describe('form-layouts-v2 (U-340): the engine PDF', () => {
  it('prints a design’s title, details and columns in order with their labels', async () => {
    const [std] = await list();
    const plain = await call('POST', '/api/v1/invoices', c.token,
      { txnDate: '2026-11-04', contactId: c.customer, lines: [line()], poNumber: 'PO-7' });
    expect(plain.status, JSON.stringify(plain.json)).toBe(201);
    const id = plain.json.invoice.id;
    const before = await pdfService.getInvoiceHtml(c.tenantId, id);
    expect(before).toContain('<h2>Invoice</h2>');
    expect(before).toContain('<th style="text-align:center;width:60px">Qty</th>');

    const design = desktopStandard('invoice');
    design.title = 'Statement of Work';
    design.font = 'serif';
    design.nudge = { xTenthsMm: 20, yTenthsMm: -10 };
    const cols = design.columns!;
    cols.find((x) => x.key === 'quantity')!.shown = false;
    cols.find((x) => x.key === 'rate')!.label = 'Price';
    const amount = cols.splice(cols.findIndex((x) => x.key === 'amount'), 1)[0]!;
    cols.unshift(amount);
    design.headerFields!.find((x) => x.key === 'poNumber')!.label = 'Your order';
    design.headerFields!.find((x) => x.key === 'dueDate')!.shown = false;
    expect((await put(std.id, { design })).status).toBe(200);

    const html = await pdfService.getInvoiceHtml(c.tenantId, id);
    expect(html).toContain('<h2>Statement of Work</h2>');
    expect(html).toContain("font-family:'IBM Plex Serif'");
    expect(html).toContain('transform:translate(2mm,-1mm)');
    expect(html).toContain('Your order: PO-7');
    expect(html).not.toContain('Due Date:');
    expect(html).not.toContain('>Qty</th>');
    const heads = [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
    expect(heads).toEqual(['Amount', 'Description', 'Price']);
    expect(html).toContain('$80.00');
  });

  it('a sales receipt prints with its form’s default design', async () => {
    const [sr] = await list('sales_receipt');
    const design = desktopStandard('sales_receipt');
    design.title = 'Paid in full';
    design.headerFields!.find((x) => x.key === 'paymentMethod')!.label = 'Paid by';
    expect((await put(sr.id, { design })).status).toBe(200);
    const r = await call('POST', '/api/v1/sales-receipts', c.token,
      { txnDate: '2026-11-04', contactId: c.customer, lines: [line()], paymentMethod: 'check', refNo: '1042' }, key());
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const html = await pdfService.getInvoiceHtml(c.tenantId, r.json.salesReceipt.id);
    expect(html).toContain('<h2>Paid in full</h2>');
    expect(html).toContain('Paid by: Check');
    expect(html).toContain('Ref. No.: 1042');
  });
});

describe('form-layouts-v2 (U-340): custom fields (custom-fields-v1)', () => {
  const field = async (input: Record<string, unknown>, companyId = c.companyId, tenantId = c.tenantId) =>
    (await customFieldsService.create(tenantId, input as never, undefined, companyId)).id;
  const archive = (id: string, on = true) => db.update(customFields).set({ isArchived: on }).where(eq(customFields.id, id));
  const problems = (r: { json: any }) => (r.json?.error?.details?.problems ?? r.json?.details?.problems ?? []).map((p: any) => p.code);

  it('checks each id against the company’s fields: it exists, belongs to the company and is the right kind', async () => {
    const [std] = await list();
    const lineAll = await field({ appliesTo: 'line', name: 'Lot', kind: 'text' });
    const lineBill = await field({ appliesTo: 'line', name: 'Bill only', kind: 'text', lineForms: ['bill'] });
    const cust = await field({ appliesTo: 'customer', name: 'Gate code', kind: 'text' });
    const vend = await field({ appliesTo: 'vendor', name: 'Vendor no', kind: 'text' });
    const other = await h.company();
    const foreign = await field({ appliesTo: 'line', name: 'Theirs', kind: 'text' }, other.companyId, other.tenantId);

    const ok = desktopStandard('invoice');
    ok.columns!.splice(4, 0, { customFieldId: lineAll, shown: true, label: null, widthTenthsMm: null });
    ok.headerFields!.splice(1, 0, { customFieldId: cust, shown: true, label: 'Gate' });
    ok.headerFields!.find((x) => x.key === 'poNumber')!.shown = false;
    const saved = await put(std.id, { design: ok });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);

    const bad = (mut: (d: FormDesign) => void) => { const d = structuredClone(ok); mut(d); return put(std.id, { design: d }); };
    const unknown = await bad((d) => d.columns!.push({ customFieldId: crypto.randomUUID(), shown: false, label: null, widthTenthsMm: null }));
    expect(unknown.status).toBe(400);
    expect(problems(unknown)).toEqual(['CUSTOM_FIELD_UNKNOWN']);
    const theirs = await bad((d) => d.columns!.push({ customFieldId: foreign, shown: false, label: null, widthTenthsMm: null }));
    expect(problems(theirs)).toEqual(['CUSTOM_FIELD_UNKNOWN']);
    const scope = await bad((d) => {
      d.columns!.push({ customFieldId: lineBill, shown: false, label: null, widthTenthsMm: null });
      d.columns!.push({ customFieldId: cust, shown: false, label: null, widthTenthsMm: null });
      d.headerFields!.push({ customFieldId: vend, shown: false, label: null });
      d.headerFields!.push({ customFieldId: lineAll, shown: false, label: null });
    });
    expect(problems(scope).sort()).toEqual(['CUSTOM_FIELD_WRONG_SCOPE', 'CUSTOM_FIELD_WRONG_SCOPE', 'CUSTOM_FIELD_WRONG_SCOPE', 'CUSTOM_FIELD_WRONG_SCOPE']);
    // A new layout is checked the same way.
    // The engine is strict: a key it doesn't know is 400 (the desktop drops keys it doesn't know before saving, b-R2/b-R3).
    const extraKey = await bad((d) => { (d as Record<string, unknown>)['futureKey'] = 1; (d.columns![0] as Record<string, unknown>)['tint'] = 'x'; });
    expect(extraKey.status).toBe(400);
    expect(problems(extraKey).every((p: string) => p === 'SHAPE')).toBe(true);
    const created = await create({ name: 'Unknown field', design: { version: 1, columns: [{ customFieldId: crypto.randomUUID() }] } });
    expect(problems(created)).toEqual(['CUSTOM_FIELD_UNKNOWN']);
    // A field deleted after the design was saved is kept: the stored design saves again.
    await db.delete(customFields).where(eq(customFields.id, lineAll));
    expect((await put(std.id, { design: ok })).status).toBe(200);
  });

  it('counts only active fields toward the 8-column and 5-detail limits', async () => {
    const [std] = await list();
    const ids = [await field({ appliesTo: 'line', name: 'A', kind: 'text' }), await field({ appliesTo: 'line', name: 'B', kind: 'text' }),
      await field({ appliesTo: 'line', name: 'C', kind: 'text' })];
    const d = desktopStandard('invoice');
    d.columns!.find((x) => x.key === 'item')!.shown = true;
    for (const id of ids) d.columns!.push({ customFieldId: id, shown: true, label: null, widthTenthsMm: null });
    expect(problems(await put(std.id, { design: d }))).toEqual(['TOO_MANY']);
    await archive(ids[1]!);
    await archive(ids[2]!);
    expect((await put(std.id, { design: d })).status).toBe(200);
    const custs = [await field({ appliesTo: 'customer', name: 'X', kind: 'text' })];
    const hd = desktopStandard('invoice');
    for (const id of custs) hd.headerFields!.push({ customFieldId: id, shown: true, label: null });
    expect(problems(await put(std.id, { design: hd }))).toEqual(['TOO_MANY']);
    await archive(custs[0]!);
    expect((await put(std.id, { design: hd })).status).toBe(200);
  });

  it('the PDF prints custom field values, and skips fields archived, deleted or rescoped since', async () => {
    const [std] = await list();
    const site = await field({ appliesTo: 'line', name: 'Job site', kind: 'text', lineForms: ['invoice'] });
    const hours = await field({ appliesTo: 'line', name: 'Hours', kind: 'number' });
    const signed = await field({ appliesTo: 'line', name: 'Signed', kind: 'yes_no' });
    const gate = await field({ appliesTo: 'customer', name: 'Gate code', kind: 'text' });
    await db.update(contacts).set({ customValues: { [gate]: '4411 <b>' } }).where(eq(contacts.id, c.customer));
    const design = desktopStandard('invoice');
    design.columns = [
      { key: 'description', shown: true, label: null, widthTenthsMm: null },
      { customFieldId: site, shown: true, label: null, widthTenthsMm: null },
      { customFieldId: hours, shown: true, label: 'Hrs', widthTenthsMm: null },
      { customFieldId: signed, shown: true, label: null, widthTenthsMm: null },
      { key: 'amount', shown: true, label: null, widthTenthsMm: null },
    ];
    design.headerFields = [{ key: 'number', shown: true, label: null }, { key: 'date', shown: true, label: null },
      { customFieldId: gate, shown: true, label: 'Gate' }];
    const saved = await put(std.id, { design });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const inv = await call('POST', '/api/v1/invoices', c.token, { txnDate: '2026-11-04', contactId: c.customer, lines: [
      { ...line(), customValues: { [site]: 'North lot', [hours]: '1234.5000', [signed]: true } },
    ] });
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const id = inv.json.invoice.id;
    let html = await pdfService.getInvoiceHtml(c.tenantId, id);
    const heads = () => [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
    expect(heads()).toEqual(['Description', 'Job site', 'Hrs', 'Signed', 'Amount']);
    expect(html).toContain('>North lot</td>');
    expect(html).toContain('>1234.5000</td>');
    expect(html).not.toContain('$1,234');
    expect(html).toContain('>Yes</td>');
    expect(html).toContain('Gate: 4411 &lt;b&gt;');

    // Archived, deleted and rescoped fields print nothing and never fail the PDF.
    await archive(hours);
    await db.delete(customFields).where(eq(customFields.id, gate));
    await db.update(customFields).set({ lineForms: ['bill'] }).where(eq(customFields.id, site));
    html = await pdfService.getInvoiceHtml(c.tenantId, id);
    expect(heads()).toEqual(['Description', 'Signed', 'Amount']);
    expect(html).not.toContain('Gate:');
  });
});

describe('form-layouts-project-v1 (U-340a): the project header detail', () => {
  const withProject = (form: FormLayoutType, label: string | null = null) => {
    const d = desktopStandard(form);
    // At most 5 details print: the invoice standard already shows 5.
    if (form === 'invoice') d.headerFields!.find((x) => x.key === 'dueDate')!.shown = false;
    d.headerFields!.push({ key: 'project', shown: true, label });
    return d;
  };
  const project = async (name: string) => {
    const [p] = await db.insert(projects)
      .values({ tenantId: c.tenantId, companyId: c.companyId, customerId: c.customer, name }).returning();
    return p!.id;
  };

  it('advertises the capability', () => {
    expect(DESKTOP_CAPABILITIES).toContain('form-layouts-project-v1');
  });

  it('is a detail of invoices, sales receipts and credit memos, never required, and not of statements', () => {
    for (const f of ['invoice', 'sales_receipt', 'credit_memo'] as const) {
      expect(codes(f, withProject(f))).toEqual([]);
      const hidden = withProject(f);
      hidden.headerFields!.find((x) => x.key === 'project')!.shown = false;
      expect(codes(f, hidden)).toEqual([]);
    }
    const st = desktopStandard('statement');
    st.headerFields!.push({ key: 'project', shown: true, label: null });
    expect(codes('statement', st)).toEqual(['NOT_FOR_FORM']);
    // It counts toward the 5 printed details.
    const six = desktopStandard('invoice');
    six.headerFields!.push({ key: 'project', shown: true, label: null });
    expect(codes('invoice', six)).toEqual(['TOO_MANY']);
  });

  it('layouts save it on the three sales forms and refuse it on a statement layout', async () => {
    for (const f of ['invoice', 'sales_receipt', 'credit_memo'] as const) {
      const [std] = await list(f);
      const r = await put(std.id, { design: withProject(f, 'Job') });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect((r.json.layout.design as FormDesign).headerFields!.find((x) => x.key === 'project'))
        .toEqual({ key: 'project', shown: true, label: 'Job' });
    }
    const [st] = await list('statement');
    const d = desktopStandard('statement');
    d.headerFields!.push({ key: 'project', shown: true, label: null });
    const bad = await put(st.id, { design: d });
    expect(bad.status).toBe(400);
    expect(bad.json.error?.code ?? bad.json.code).toBe('FORM_DESIGN_INVALID');
  });

  it('the engine PDF prints the header project by name; no project, no detail; the standard form is unchanged', async () => {
    const p = await project('Kitchen remodel');
    const inv = await call('POST', '/api/v1/invoices', c.token,
      { txnDate: '2026-11-04', contactId: c.customer, lines: [line()], projectId: p });
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const bare = await call('POST', '/api/v1/invoices', c.token, { txnDate: '2026-11-04', contactId: c.customer, lines: [line()] });
    expect(bare.status, JSON.stringify(bare.json)).toBe(201);
    // No design: printed as before, without the project.
    expect(await pdfService.getInvoiceHtml(c.tenantId, inv.json.invoice.id)).not.toContain('Kitchen remodel');

    const [std] = await list();
    expect((await put(std.id, { design: withProject('invoice') })).status).toBe(200);
    expect(await pdfService.getInvoiceHtml(c.tenantId, inv.json.invoice.id)).toContain('Project: Kitchen remodel');
    expect(await pdfService.getInvoiceHtml(c.tenantId, bare.json.invoice.id)).not.toContain('Project:');
    expect((await put(std.id, { design: withProject('invoice', 'Job') })).status).toBe(200);
    expect(await pdfService.getInvoiceHtml(c.tenantId, inv.json.invoice.id)).toContain('Job: Kitchen remodel');

    const [sr] = await list('sales_receipt');
    expect((await put(sr.id, { design: withProject('sales_receipt') })).status).toBe(200);
    const r = await call('POST', '/api/v1/sales-receipts', c.token,
      { txnDate: '2026-11-04', contactId: c.customer, lines: [line()], paymentMethod: 'check', projectId: p }, key());
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(await pdfService.getInvoiceHtml(c.tenantId, r.json.salesReceipt.id)).toContain('Project: Kitchen remodel');
  });
});
