// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Projects (projects-v1; ClientLedger U-35), through the HTTP routes:
// projects and project types (names, customer, in use), the project on
// every line (sales header stamp, customer fill and mismatch, inactive),
// the keep rule for clients that send no projects (PB1: same lines keep,
// changed lines drop with one audit row, projectsComplete is exact, a
// customer change on an invoice drops the project), imported documents
// (Q-P47p), billed costs (the billable filter, PROJECT_MISMATCH on the
// invoice and on the bill edit, PB3), the bulk payee change (PB2), the
// dimension edit, voids and duplicates, a contact merge and templates.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  auditLog, billableCostLinks, journalLines, projects, projectTypes, transactions,
  templateTransactionLines, templateTransactionTags, templateTransactions, contacts,
} from '../db/schema/index.js';
import { projectsRouter, projectTypesRouter } from './projects.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { billsRouter } from './bills.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { billableCostsRouter } from './billable-costs.routes.js';
import { templatesRouter } from './templates.routes.js';
import * as ledger from '../services/ledger.service.js';
import * as contactsService from '../services/contacts.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const h = new Harness();
let c: Co;

beforeEach(async () => {
  h.extraCleanup = [async (tid) => {
    await db.delete(billableCostLinks).where(eq(billableCostLinks.tenantId, tid));
    await db.delete(templateTransactionTags).where(eq(templateTransactionTags.tenantId, tid));
    await db.delete(templateTransactionLines).where(eq(templateTransactionLines.tenantId, tid));
    await db.delete(templateTransactions).where(eq(templateTransactions.tenantId, tid));
    await db.delete(auditLog).where(eq(auditLog.tenantId, tid));
    await db.delete(journalLines).where(eq(journalLines.tenantId, tid));
    await db.delete(transactions).where(eq(transactions.tenantId, tid));
    await db.delete(projects).where(eq(projects.tenantId, tid));
    await db.delete(projectTypes).where(eq(projectTypes.tenantId, tid));
  }];
  await h.start([['/api/v1/projects', projectsRouter], ['/api/v1/project-types', projectTypesRouter],
    ['/api/v1/invoices', invoicesRouter], ['/api/v1/bills', billsRouter], ['/api/v1/transactions', transactionsRouter],
    ['/api/v1/billable-costs', billableCostsRouter], ['/api/v1/templates', templatesRouter]]);
  c = await h.company();
});
afterEach(async () => {
  for (const tid of h.tenantIds) expect((await ledger.validateBalance(tid)).valid, 'trial balance').toBe(true);
  await h.stop();
});

const call = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
  h.request(method, `/api/v1${p}`, c.token, body, method === 'GET' ? headers : { 'Idempotency-Key': key(), ...headers });
const err = (r: { status: number; json: Body }) => [r.status, r.json['error']?.code];

async function project(name: string, customerId = c.customer, extra: Body = {}): Promise<string> {
  const r = await call('POST', '/projects', { customerId, name, ...extra });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return String(r.json['project'].id);
}

async function linesOf(txnId: string) {
  return db.select().from(journalLines)
    .where(and(eq(journalLines.transactionId, txnId), eq(journalLines.isVoidReversal, false)))
    .orderBy(journalLines.lineOrder, journalLines.id);
}

async function header(txnId: string) {
  const [t] = await db.select().from(transactions).where(eq(transactions.id, txnId));
  return t!;
}

async function dropAudits(txnId: string): Promise<Body[]> {
  return (await db.select().from(auditLog).where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityId, txnId))))
    .map((r) => r.afterData as Body | null).filter((d): d is Body => !!d && 'droppedProjects' in d);
}

const invoiceBody = (extra: Body = {}, lineExtra: Body = {}) => ({
  contactId: c.customer, txnDate: '2026-03-01',
  lines: [{ accountId: c.roles['sales'], description: 'Framing', quantity: '1', unitPrice: '100.00', isTaxable: false, ...lineExtra }],
  ...extra,
});

// The expense lines name the customer (as a client reading them back sends them); withContact false leaves it to the project.
const jeLines = (p1?: string | null, p2?: string | null, amount = '25.00', withContact = true) => [
  { accountId: c.roles['expense'], debit: amount, credit: '0', ...(withContact ? { contactId: c.customer } : {}), ...(p1 !== undefined ? { projectId: p1 } : {}) },
  { accountId: c.roles['expense'], debit: '5.00', credit: '0', ...(withContact ? { contactId: c.customer } : {}), ...(p2 !== undefined ? { projectId: p2 } : {}) },
  { accountId: c.roles['checking'], debit: '0', credit: (Number(amount) + 5).toFixed(2) },
];

it('advertises projects-v1', () => {
  expect(DESKTOP_CAPABILITIES).toContain('projects-v1');
});

describe('projects and project types', () => {
  it('creates, lists, edits and deletes; names per customer; types in use; projects in use', async () => {
    const t = await call('POST', '/project-types', { name: 'Remodel' });
    expect(t.status, JSON.stringify(t.json)).toBe(201);
    const typeId = String(t.json['projectType'].id);
    expect(err(await call('POST', '/project-types', { name: ' remodel ' }))).toEqual([409, 'PROJECT_TYPE_NAME_IN_USE']);

    const kitchen = await project('Kitchen', c.customer, { projectTypeId: typeId, startDate: '2026-01-01', endDate: '2026-06-30' });
    expect(err(await call('POST', '/projects', { customerId: c.customer, name: 'KITCHEN' }))).toEqual([409, 'PROJECT_NAME_IN_USE']);
    // The same name under another customer is fine.
    await project('Kitchen', c.other);
    expect((await call('POST', '/projects', { customerId: c.customer, name: 'Bad', startDate: '2026-02-01', endDate: '2026-01-01' })).status).toBe(400);
    expect((await call('POST', '/projects', { customerId: crypto.randomUUID(), name: 'Nobody' })).status).toBe(400);

    const list = await call('GET', `/projects?customerId=${c.customer}`);
    expect(list.status).toBe(200);
    expect((list.json['data'] as Body[]).map((p) => p['name'])).toEqual(['Kitchen']);
    const put = await call('PUT', `/projects/${kitchen}`, { status: 'on_hold', description: 'Phase 1' });
    expect([put.status, put.json['project']?.status], JSON.stringify(put.json)).toEqual([200, 'on_hold']);
    expect(err(await call('DELETE', `/project-types/${typeId}`))).toEqual([409, 'PROJECT_TYPE_IN_USE']);

    // Used on a transaction: no delete, no move to another customer; inactive is fine.
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-03-01', lines: jeLines(kitchen, null) });
    expect(je.status, JSON.stringify(je.json)).toBe(201);
    expect(err(await call('DELETE', `/projects/${kitchen}`))).toEqual([409, 'PROJECT_IN_USE']);
    expect(err(await call('PUT', `/projects/${kitchen}`, { customerId: c.other }))).toEqual([409, 'PROJECT_IN_USE']);
    expect((await call('PUT', `/projects/${kitchen}`, { isActive: false })).status).toBe(200);
    const unused = await project('Porch');
    expect((await call('DELETE', `/projects/${unused}`)).status).toBe(200);
    expect((await call('GET', `/projects/${unused}`)).status).toBe(404);
    // Another company's request does not see it.
    const other = await h.secondCompany(c);
    expect((await call('GET', `/projects/${kitchen}`, undefined, other)).status).toBe(404);
  });
});

describe('the project on lines', () => {
  it('fills the line contact from the project, refuses another customer, an inactive project and another company', async () => {
    const p = await project('Deck');
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-03-02', lines: jeLines(p, null, '25.00', false) });
    expect(je.status, JSON.stringify(je.json)).toBe(201);
    const lines = await linesOf(String(je.json['transaction'].id));
    expect([lines[0]!.projectId, lines[0]!.contactId]).toEqual([p, c.customer]);
    expect(lines[1]!.projectId).toBeNull();

    const wrong = jeLines(p, null, '25.00', false);
    (wrong[0] as Body)['contactId'] = c.other;
    expect(err(await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-03-02', lines: wrong })))
      .toEqual([400, 'PROJECT_CUSTOMER_MISMATCH']);
    const asleep = await project('Shed', c.customer, { isActive: false });
    expect(err(await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-03-02', lines: jeLines(asleep, null) })))
      .toEqual([400, 'PROJECT_INACTIVE']);
    expect(err(await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-03-02', lines: jeLines(crypto.randomUUID(), null) })))
      .toEqual([400, 'VALIDATION_ERROR']);
  });

  it('an invoice takes its header project on every line; a different line project is PROJECT_MISMATCH', async () => {
    const p = await project('Basement');
    const inv = await call('POST', '/invoices', invoiceBody({ projectId: p }));
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const id = String(inv.json['invoice'].id);
    expect((await header(id)).projectId).toBe(p);
    expect((await linesOf(id)).every((l) => l.projectId === p)).toBe(true);
    const q = await project('Attic');
    expect(err(await call('POST', '/invoices', invoiceBody({ projectId: p }, { projectId: q })))).toEqual([400, 'PROJECT_MISMATCH']);
    expect(err(await call('POST', '/invoices', invoiceBody({ projectId: await project('Garage', c.other) }))))
      .toEqual([400, 'PROJECT_CUSTOMER_MISMATCH']);
  });
});

describe('the keep rule (PB1)', () => {
  it('a journal entry sent without projects keeps them on matching lines and audits the dropped ones', async () => {
    const p = await project('Roof');
    const q = await project('Gutter');
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-03-03', lines: jeLines(p, q) });
    expect(je.status, JSON.stringify(je.json)).toBe(201);
    const id = String(je.json['transaction'].id);

    // Same lines, no projects: kept, no audit row.
    let r = await call('PUT', `/transactions/${id}`, { txnType: 'journal_entry', txnDate: '2026-03-03', memo: 'older client', lines: jeLines() });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await linesOf(id)).map((l) => l.projectId)).toEqual([p, q, null]);
    expect(await dropAudits(id)).toEqual([]);

    // The first line's amount changed: its project is dropped and audited; the second keeps its own.
    r = await call('PUT', `/transactions/${id}`, { txnType: 'journal_entry', txnDate: '2026-03-03', lines: jeLines(undefined, undefined, '26.00') });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await linesOf(id)).map((l) => l.projectId)).toEqual([null, q, null]);
    const audits = await dropAudits(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]!['reason']).toBe('lines_sent_without_projects');
    expect((audits[0]!['droppedProjects'] as Body[]).map((d) => d['projectId'])).toEqual([p]);

    // projectsComplete: exact (no projects sent = none).
    r = await call('PUT', `/transactions/${id}`, { txnType: 'journal_entry', txnDate: '2026-03-03', projectsComplete: true, lines: jeLines(undefined, undefined, '26.00') });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await linesOf(id)).every((l) => l.projectId === null)).toBe(true);
  });

  it('a bill sent without projects keeps them; an explicit null clears one', async () => {
    const p = await project('Fence');
    const vendor = (await db.insert(contacts).values({ tenantId: c.tenantId, companyId: c.companyId, contactType: 'vendor', displayName: 'Lumber Co' }).returning())[0]!.id;
    const lines = (extra: Body[] = [{}, {}]) => [
      { accountId: c.roles['expense'], amount: '40.00', ...extra[0] },
      { accountId: c.roles['expense'], amount: '9.00', ...extra[1] },
    ];
    const bill = await call('POST', '/bills', { contactId: vendor, txnDate: '2026-03-04', lines: lines([{ projectId: p }, { projectId: p }]) });
    expect(bill.status, JSON.stringify(bill.json)).toBe(201);
    const id = String(bill.json['bill']?.id ?? bill.json['id']);
    let r = await call('PUT', `/bills/${id}`, { contactId: vendor, txnDate: '2026-03-04', memo: 'older', lines: lines() });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await linesOf(id)).filter((l) => l.accountId === c.roles['expense']).map((l) => l.projectId)).toEqual([p, p]);
    r = await call('PUT', `/bills/${id}`, { contactId: vendor, txnDate: '2026-03-04', lines: lines([{}, { projectId: null }]) });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    // Sending one projectId makes the whole save exact: the first line had none sent.
    expect((await linesOf(id)).filter((l) => l.accountId === c.roles['expense']).map((l) => l.projectId)).toEqual([null, null]);
  });

  it('an invoice keeps its project when sent without one; a customer change drops it with an audit row', async () => {
    const p = await project('Siding');
    const inv = await call('POST', '/invoices', invoiceBody({ projectId: p }));
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const id = String(inv.json['invoice'].id);
    let r = await call('PUT', `/invoices/${id}`, invoiceBody({ memo: 'older client' }, { unitPrice: '120.00' }));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await header(id)).projectId).toBe(p);
    expect((await linesOf(id)).every((l) => l.projectId === p)).toBe(true);

    r = await call('PUT', `/invoices/${id}`, invoiceBody({ contactId: c.other }));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await header(id)).projectId).toBeNull();
    expect((await linesOf(id)).every((l) => l.projectId === null)).toBe(true);
    const audits = await dropAudits(id);
    expect(audits.map((a) => a['reason'])).toEqual(['customer_changed']);
  });

  it('PUT /transactions/:id sent as a journal entry against an invoice in a project keeps its customer and project', async () => {
    const p = await project('Windows');
    const inv = await call('POST', '/invoices', invoiceBody({ projectId: p }));
    const id = String(inv.json['invoice'].id);
    const stored = await linesOf(id);
    const r = await call('PUT', `/transactions/${id}`, {
      txnType: 'journal_entry', txnDate: '2026-03-01', contactId: c.customer,
      lines: stored.map((l) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit, contactId: l.contactId ?? c.customer })),
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await header(id)).contactId).toBe(c.customer);
    expect((await header(id)).projectId).toBe(p);
    expect((await linesOf(id)).every((l) => l.projectId === p)).toBe(true);
    expect(await dropAudits(id)).toEqual([]);
  });
});

describe('imported documents (Q-P47p)', () => {
  it('a different project is 409 IMPORT_HISTORICAL_LOCKED; a memo change without projects saves', async () => {
    const p = await project('Old job');
    const q = await project('Other job');
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-02-01', memo: 'old', lines: jeLines(p, null) });
    const id = String(je.json['transaction'].id);
    await db.update(transactions).set({ source: 'import_historical' }).where(eq(transactions.id, id));
    const changed = await call('PUT', `/transactions/${id}`, { txnType: 'journal_entry', txnDate: '2026-02-01', memo: 'old', lines: jeLines(q, null) });
    expect(err(changed), JSON.stringify(changed.json)).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);
    const memo = await call('PUT', `/transactions/${id}`, { txnType: 'journal_entry', txnDate: '2026-02-01', memo: 'new memo', lines: jeLines() });
    expect(memo.status, JSON.stringify(memo.json)).toBe(200);
    expect((await linesOf(id))[0]!.projectId).toBe(p);
  });
});

describe('billed costs', () => {
  const expenseBody = (amount: string, projectId?: string | null) => ({
    txnType: 'expense', txnDate: '2026-01-04', payFromAccountId: c.roles['checking'],
    lines: [{ expenseAccountId: c.roles['expense'], amount, contactId: c.customer, isBillable: true, ...(projectId !== undefined ? { projectId } : {}) }],
  });
  async function cost(projectId: string | null, amount = '50.00') {
    const r = await call('POST', '/transactions', expenseBody(amount, projectId));
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const txnId = String(r.json['transaction'].id);
    return { txnId, lineId: (await linesOf(txnId)).find((l) => l.isBillable)!.id };
  }

  it('filters by project, refuses a cost of another project on the invoice, and guards the cost edit (PB3)', async () => {
    const p = await project('Kitchen');
    const q = await project('Bath');
    const inP = await cost(p);
    const inQ = await cost(q, '30.00');
    const loose = await cost(null, '20.00');

    const ids = async (qs: string) => ((await call('GET', `/billable-costs?contactId=${c.customer}${qs}`)).json['items'] as Body[])
      .map((i) => i['sourceLineId']).sort();
    expect(await ids(`&projectId=${p}`)).toEqual([inP.lineId, loose.lineId].sort());
    expect(await ids('&projectId=none')).toEqual([loose.lineId]);
    expect(await ids('')).toEqual([inP.lineId, inQ.lineId, loose.lineId].sort());

    const bill = (lineId: string) => ({ billableSourceLineId: lineId, accountId: c.roles['income'], isTaxable: false });
    const mismatch = await call('POST', '/invoices', { contactId: c.customer, txnDate: '2026-01-10', projectId: p, lines: [bill(inQ.lineId)] });
    expect(err(mismatch), JSON.stringify(mismatch.json)).toEqual([400, 'PROJECT_MISMATCH']);
    const inv = await call('POST', '/invoices', { contactId: c.customer, txnDate: '2026-01-10', projectId: p, lines: [bill(inP.lineId), bill(loose.lineId)] });
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);

    // The billed cost's own edit: moving it to Q is refused, to no project saves.
    const put = (projectId?: string | null) => call('PUT', `/transactions/${inP.txnId}`, expenseBody('50.00', projectId));
    const moved = await put(q);
    expect(err(moved), JSON.stringify(moved.json)).toEqual([400, 'PROJECT_MISMATCH']);
    const billedLine = async () => (await linesOf(inP.txnId)).find((l) => l.isBillable)!;
    expect((await billedLine()).projectId).toBe(p);
    const older = await put();
    expect(older.status, JSON.stringify(older.json)).toBe(200);
    expect((await billedLine()).projectId).toBe(p);
    const none = await put(null);
    expect(none.status, JSON.stringify(none.json)).toBe(200);
    expect((await billedLine()).projectId).toBeNull();
  });

  it('the invoice preview takes the document\'s project: it answers as the save does (U-35a)', async () => {
    const p = await project('Deck');
    const q = await project('Shed');
    const inP = await cost(p);
    const inQ = await cost(q, '30.00');
    const bill = (lineId: string) => ({ billableSourceLineId: lineId, accountId: c.roles['income'], isTaxable: false });
    const body = { contactId: c.customer, txnDate: '2026-01-10', projectId: p, lines: [bill(inP.lineId)] };

    // New invoice: a cost of the header project previews (it was 400 before), and the figures equal the save's.
    const pv = await call('POST', '/invoices/preview', body);
    expect(pv.status, JSON.stringify(pv.json)).toBe(200);
    const other = await call('POST', '/invoices/preview', { ...body, lines: [bill(inQ.lineId)] });
    expect(err(other), JSON.stringify(other.json)).toEqual([400, 'PROJECT_MISMATCH']);
    const inv = await call('POST', '/invoices', body);
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const saved = inv.json['invoice'] ?? inv.json['transaction'] ?? inv.json;
    expect(Number(pv.json['total'])).toBe(Number(saved['total']));
    expect(pv.json['lines'].map((l: Body) => l['amount'])).toEqual(['50.00']);

    // Edit preview: the stored project is kept when the body leaves it out; cleared, the cost is refused as PUT refuses it.
    const invoiceId = String(saved['id']);
    const noProject: Body = { ...body };
    delete noProject['projectId'];
    const kept = await call('POST', '/invoices/preview', { ...noProject, invoiceId });
    expect(kept.status, JSON.stringify(kept.json)).toBe(200);
    expect(kept.json['total']).toBe(pv.json['total']);
    const cleared = await call('POST', '/invoices/preview', { ...body, projectId: null, invoiceId });
    expect(err(cleared), JSON.stringify(cleared.json)).toEqual([400, 'PROJECT_MISMATCH']);
  });
});

describe('bulk payee change (PB2)', () => {
  it('skips a sale whose project belongs to another customer, applies the rest', async () => {
    const p = await project('Patio');
    const sale = await ledger.postTransaction(c.tenantId, {
      txnType: 'cash_sale', txnDate: '2026-03-05', contactId: c.customer, total: '80.00', projectId: p,
      lines: [
        { accountId: c.roles['checking']!, debit: '80.00', credit: '0' },
        { accountId: c.roles['sales']!, debit: '0', credit: '80.00' },
      ],
    } as never, undefined, c.companyId);
    const plain = await ledger.postTransaction(c.tenantId, {
      txnType: 'cash_sale', txnDate: '2026-03-05', contactId: c.customer, total: '10.00',
      lines: [
        { accountId: c.roles['checking']!, debit: '10.00', credit: '0' },
        { accountId: c.roles['sales']!, debit: '0', credit: '10.00' },
      ],
    } as never, undefined, c.companyId);
    expect((await linesOf(sale.id)).every((l) => l.projectId === p)).toBe(true);
    const res = await ledger.bulkUpdateTransactions(c.tenantId, { txnIds: [sale.id, plain.id], setPayeeContactId: c.other } as never, c.userId, c.companyId);
    expect(res.skipped).toEqual([{ id: sale.id, reason: 'project' }]);
    expect((await header(sale.id)).contactId).toBe(c.customer);
    expect((await header(plain.id)).contactId).toBe(c.other);
    // The project's own customer passes.
    const same = await ledger.bulkUpdateTransactions(c.tenantId, { txnIds: [sale.id], setPayeeContactId: c.customer } as never, c.userId, c.companyId);
    expect(same.skipped).toEqual([]);
  });
});

describe('dimension edit with projects', () => {
  it('sets a project on a journal entry line, fills the contact, refuses another customer and an inactive new project', async () => {
    const p = await project('Driveway');
    const asleep = await project('Pond', c.customer, { isActive: false });
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-03-06', lines: jeLines(null, null, '25.00', false) });
    const id = String(je.json['transaction'].id);
    const [first, second] = await linesOf(id);
    const patch = async (body: Body) => {
      const t = await header(id);
      return call('PATCH', `/transactions/${id}/dimensions`, { expectedUpdatedAt: t.updatedAt!.toISOString(), ...body });
    };
    const ok = await patch({ lines: [{ lineId: first!.id, projectId: p }] });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const after = await linesOf(id);
    expect([after[0]!.projectId, after[0]!.contactId, after[0]!.debit]).toEqual([p, c.customer, first!.debit]);
    expect(err(await patch({ lines: [{ lineId: second!.id, projectId: asleep }] }))).toEqual([400, 'PROJECT_INACTIVE']);
    await db.update(journalLines).set({ contactId: c.other }).where(eq(journalLines.id, second!.id));
    expect(err(await patch({ lines: [{ lineId: second!.id, projectId: p }] }))).toEqual([400, 'PROJECT_CUSTOMER_MISMATCH']);
  });
});

describe('copies and reversals', () => {
  it('a void reversal and a duplicate carry the project', async () => {
    const p = await project('Stairs');
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-03-07', lines: jeLines(p, null) });
    const id = String(je.json['transaction'].id);
    const dup = await call('POST', `/transactions/${id}/duplicate`, {});
    expect([200, 201], JSON.stringify(dup.json)).toContain(dup.status);
    const copyId = String(dup.json['transaction']?.id ?? dup.json['id']);
    expect((await linesOf(copyId))[0]!.projectId).toBe(p);
    await ledger.voidTransaction(c.tenantId, id, 'test', c.userId);
    const all = await db.select().from(journalLines).where(eq(journalLines.transactionId, id));
    expect(all.filter((l) => l.projectId === p).map((l) => l.isVoidReversal).sort()).toEqual([false, true]);
  });
});

describe('contact merge', () => {
  it('moves the source customer\'s projects to the target, renaming a clash, and repoints its lines', async () => {
    const kept = await project('Kitchen', c.other);
    await project('Kitchen');
    const moved = await project('Porch', c.other);
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-03-08', lines: jeLines(kept, null, '25.00', false) });
    expect(je.status, JSON.stringify(je.json)).toBe(201);
    const result = await contactsService.merge(c.tenantId, c.other, c.customer, c.userId);
    expect(contactsService.mergeMoved(result)).toMatchObject({ projects: 2, projectsRenamed: 1 });
    const rows = await db.select().from(projects).where(eq(projects.tenantId, c.tenantId));
    expect(rows.every((r) => r.customerId === c.customer)).toBe(true);
    expect(rows.find((r) => r.id === kept)!.name).toBe('Kitchen (2)');
    expect(rows.find((r) => r.id === moved)!.name).toBe('Porch');
    const line = (await linesOf(String(je.json['transaction'].id)))[0]!;
    expect([line.projectId, line.contactId]).toEqual([kept, c.customer]);
  });
});

describe('templates', () => {
  it('a journal entry template keeps line projects; another company\'s project is refused', async () => {
    const p = await project('Yard');
    const draft = { memo: 'monthly', lines: [
      { accountId: c.roles['expense'], debit: '10.00', credit: '0', projectId: p },
      { accountId: c.roles['checking'], debit: '0', credit: '10.00' },
    ] };
    const r = await call('POST', '/templates', { name: `Yard ${key().slice(0, 4)}`, kind: 'journal_entry', draft });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const tplId = String(r.json['template']?.id ?? r.json['id']);
    const [line] = await db.select().from(templateTransactionLines)
      .where(and(eq(templateTransactionLines.templateId, tplId), eq(templateTransactionLines.lineOrder, 0)));
    expect(line!.projectId).toBe(p);
    // A project of another company in this tenant.
    const otherHeaders = await h.secondCompany(c);
    const otherCompanyId = otherHeaders['X-Company-Id']!;
    const [foreign] = await db.insert(projects).values({ tenantId: c.tenantId, companyId: otherCompanyId, customerId: c.customer, name: 'Foreign' }).returning();
    const bad = await call('POST', '/templates', { name: `Bad ${key().slice(0, 4)}`, kind: 'journal_entry',
      draft: { ...draft, lines: [{ ...draft.lines[0], projectId: foreign!.id }, draft.lines[1]] } });
    expect(bad.status, JSON.stringify(bad.json)).toBe(400);
    await db.execute(sql`DELETE FROM projects WHERE id = ${foreign!.id}`);
  });
});
