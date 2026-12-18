// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Projects (projects-v1; ClientLedger U-35) on the other writers: sales
// receipts and credit memos (keep, customer change), the legacy cash-sale
// PUT (kept by the ledger fill), delete and reinstate reversals, recurring
// copies (header and lines; an inactive project passes on a copy, Q-P47af),
// the dimension edit on imported history (Q-P47p) and on a billed cost
// (PB3), and a template run.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  contacts,
  auditLog, bankConnections, bankFeedItems, billableCostLinks, journalLines, transactions, recurringSchedules,
} from '../db/schema/index.js';
import * as bankFeed from '../services/bank-feed.service.js';
import { projectsRouter } from './projects.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { salesReceiptsRouter } from './sales-receipts.routes.js';
import { creditMemosRouter } from './credit-memos.routes.js';
import * as ledger from '../services/ledger.service.js';
import { reinstateTransaction } from '../services/txn-reinstate.service.js';
import { postLegacyClone } from '../services/recurring.service.js';
import { copyingStoredDocument } from '../services/stored-subcent.js';
import { Harness, type Co, key } from './receivables.test-support.js';

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const h = new Harness();
let c: Co;

beforeEach(async () => {
  h.extraCleanup = [async (tid) => {
    await db.delete(recurringSchedules).where(eq(recurringSchedules.tenantId, tid));
    await db.delete(bankFeedItems).where(eq(bankFeedItems.tenantId, tid));
    await db.delete(bankConnections).where(eq(bankConnections.tenantId, tid));
    await db.delete(billableCostLinks).where(eq(billableCostLinks.tenantId, tid));
    await db.execute(sql`DELETE FROM transaction_tax_lines WHERE tenant_id = ${tid}`);
  }];
  await h.start([['/api/v1/projects', projectsRouter], ['/api/v1/invoices', invoicesRouter],
    ['/api/v1/transactions', transactionsRouter], ['/api/v1/sales-receipts', salesReceiptsRouter],
    ['/api/v1/credit-memos', creditMemosRouter]]);
  c = await h.company();
});
afterEach(async () => {
  for (const tid of h.tenantIds) expect((await ledger.validateBalance(tid)).valid, 'trial balance').toBe(true);
  await h.stop();
});

const call = (method: string, p: string, body?: unknown) =>
  h.request(method, `/api/v1${p}`, c.token, body, method === 'GET' ? {} : { 'Idempotency-Key': key() });
const err = (r: { status: number; json: Body }) => [r.status, r.json['error']?.code];
const idOf = (j: Body) => String(j['salesReceipt']?.id ?? j['creditMemo']?.id ?? j['invoice']?.id ?? j['transaction']?.id ?? j['id']);

async function project(name: string, customerId = c.customer, extra: Body = {}): Promise<string> {
  const r = await call('POST', '/projects', { customerId, name, ...extra });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return String(r.json['project'].id);
}

async function allLines(txnId: string) {
  return db.select().from(journalLines).where(eq(journalLines.transactionId, txnId)).orderBy(journalLines.lineOrder, journalLines.id);
}
async function formLines(txnId: string) {
  return (await allLines(txnId)).filter((l) => !l.isVoidReversal);
}
async function header(txnId: string) {
  return (await db.select().from(transactions).where(eq(transactions.id, txnId)))[0]!;
}
async function dropReasons(txnId: string) {
  return (await db.select().from(auditLog).where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityId, txnId))))
    .map((r) => r.afterData as Body | null).filter((d): d is Body => !!d && 'droppedProjects' in d).map((d) => d['reason']);
}

const saleLines = (price = '60.00') => [{ accountId: c.roles['sales'], description: 'Install', quantity: '1', unitPrice: price, isTaxable: false }];

describe('sales receipts and credit memos', () => {
  it('keep the project when sent without one; a customer change drops it with an audit row', async () => {
    const p = await project('Remodel');
    for (const [route, extra] of [['/sales-receipts', { depositToAccountId: c.roles['checking'] }], ['/credit-memos', {}]] as const) {
      const body = (more: Body = {}) => ({ contactId: c.customer, txnDate: '2026-04-01', lines: saleLines(), ...extra, ...more });
      const made = await call('POST', route, body({ projectId: p }));
      expect(made.status, `${route} ${JSON.stringify(made.json)}`).toBe(201);
      const id = idOf(made.json);
      expect((await header(id)).projectId).toBe(p);
      expect((await formLines(id)).every((l) => l.projectId === p)).toBe(true);

      const kept = await call('PUT', `${route}/${id}`, body({ memo: 'older client', lines: saleLines('65.00') }));
      expect(kept.status, `${route} ${JSON.stringify(kept.json)}`).toBe(200);
      expect((await header(id)).projectId).toBe(p);
      expect((await formLines(id)).every((l) => l.projectId === p)).toBe(true);

      const moved = await call('PUT', `${route}/${id}`, body({ contactId: c.other }));
      expect(moved.status, `${route} ${JSON.stringify(moved.json)}`).toBe(200);
      expect((await header(id)).projectId).toBeNull();
      expect((await formLines(id)).every((l) => l.projectId === null)).toBe(true);
      expect(await dropReasons(id)).toEqual(['customer_changed']);
    }
  });

  it('the legacy cash-sale PUT keeps the header project on every line', async () => {
    const p = await project('Legacy');
    const sale = await ledger.postTransaction(c.tenantId, {
      txnType: 'cash_sale', txnDate: '2026-04-02', contactId: c.customer, total: '40.00', projectId: p,
      lines: [
        { accountId: c.roles['checking']!, debit: '40.00', credit: '0' },
        { accountId: c.roles['sales']!, debit: '0', credit: '40.00' },
      ],
    } as never, undefined, c.companyId);
    const r = await call('PUT', `/transactions/${sale.id}`, {
      txnType: 'cash_sale', txnDate: '2026-04-02', contactId: c.customer, depositToAccountId: c.roles['checking'],
      lines: [{ accountId: c.roles['sales'], description: 'Install', quantity: '1', unitPrice: '45.00' }],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await header(sale.id)).projectId).toBe(p);
    expect((await formLines(sale.id)).every((l) => l.projectId === p)).toBe(true);
  });
});

describe('reversals', () => {
  it('delete and reinstate carry the project on every line', async () => {
    const p = await project('Reversals');
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-04-03', lines: [
      { accountId: c.roles['expense'], debit: '12.00', credit: '0', projectId: p },
      { accountId: c.roles['checking'], debit: '0', credit: '12.00' },
    ] });
    expect(je.status, JSON.stringify(je.json)).toBe(201);
    const id = idOf(je.json);
    await ledger.voidTransaction(c.tenantId, id, 'test', c.userId);
    expect((await allLines(id)).filter((l) => l.projectId === p).map((l) => l.isVoidReversal).sort()).toEqual([false, true]);
    await reinstateTransaction(c.tenantId, id, { companyId: c.companyId, userId: c.userId });
    const after = await allLines(id);
    expect(after.filter((l) => !l.isVoidReversal && l.accountId === c.roles['expense']).map((l) => l.projectId)).toContain(p);

    const del = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-04-03', lines: [
      { accountId: c.roles['expense'], debit: '7.00', credit: '0', projectId: p },
      { accountId: c.roles['checking'], debit: '0', credit: '7.00' },
    ] });
    const delId = idOf(del.json);
    await ledger.deleteTransaction(c.tenantId, delId, { companyId: c.companyId, userId: c.userId } as never);
    const gone = await allLines(delId);
    // Whatever the delete leaves (reversal lines or nothing), no line lost its project.
    expect(gone.filter((l) => l.accountId === c.roles['expense']).every((l) => l.projectId === p)).toBe(true);
  });
});

describe('recurring copies', () => {
  it('an invoice copy keeps the header project; a journal entry copy keeps an inactive project', async () => {
    const p = await project('Monthly');
    const inv = await call('POST', '/invoices', { contactId: c.customer, txnDate: '2026-04-04', projectId: p, lines: saleLines() });
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    const occ = await postLegacyClone(c.tenantId, { id: crypto.randomUUID(), templateTransactionId: idOf(inv.json), nextOccurrence: '2026-05-04' });
    const copyId = (occ as { id: string }).id;
    expect((await header(copyId)).projectId).toBe(p);
    expect((await formLines(copyId)).every((l) => l.projectId === p)).toBe(true);

    const q = await project('Retainer');
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-04-04', lines: [
      { accountId: c.roles['expense'], debit: '9.00', credit: '0', projectId: q },
      { accountId: c.roles['checking'], debit: '0', credit: '9.00' },
    ] });
    expect(je.status, JSON.stringify(je.json)).toBe(201);
    expect((await call('PUT', `/projects/${q}`, { isActive: false })).status).toBe(200);
    // The recurring runner posts a legacy clone as a copy of a stored document (occurrences.service).
    const jeCopy = await copyingStoredDocument(() => postLegacyClone(c.tenantId, { id: crypto.randomUUID(), templateTransactionId: idOf(je.json), nextOccurrence: '2026-05-04' }));
    const jeLinesAfter = await formLines((jeCopy as { id: string }).id);
    expect(jeLinesAfter.find((l) => l.accountId === c.roles['expense'])!.projectId).toBe(q);
  });
});

describe('dimension edit', () => {
  async function patch(id: string, body: Body) {
    return call('PATCH', `/transactions/${id}/dimensions`, { expectedUpdatedAt: (await header(id)).updatedAt!.toISOString(), ...body });
  }

  it('a project change on imported history is 409; a billed cost cannot leave its invoice\'s project', async () => {
    const p = await project('Imported');
    const je = await call('POST', '/transactions', { txnType: 'journal_entry', txnDate: '2026-04-05', lines: [
      { accountId: c.roles['expense'], debit: '15.00', credit: '0', contactId: c.customer },
      { accountId: c.roles['checking'], debit: '0', credit: '15.00' },
    ] });
    const id = idOf(je.json);
    await db.update(transactions).set({ source: 'import_historical' }).where(eq(transactions.id, id));
    const line = (await formLines(id))[0]!;
    expect(err(await patch(id, { lines: [{ lineId: line.id, projectId: p }] }))).toEqual([409, 'IMPORT_HISTORICAL_LOCKED']);

    // A billed cost on an invoice in P: its own project can be P or none, never Q.
    const q = await project('Other');
    const cost = await call('POST', '/transactions', { txnType: 'expense', txnDate: '2026-04-05', payFromAccountId: c.roles['checking'],
      lines: [{ expenseAccountId: c.roles['expense'], amount: '30.00', contactId: c.customer, isBillable: true, projectId: p }] });
    expect(cost.status, JSON.stringify(cost.json)).toBe(201);
    const costId = idOf(cost.json);
    const costLine = (await formLines(costId)).find((l) => l.isBillable)!;
    const inv = await call('POST', '/invoices', { contactId: c.customer, txnDate: '2026-04-06', projectId: p,
      lines: [{ billableSourceLineId: costLine.id, accountId: c.roles['income'], isTaxable: false }] });
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    expect(err(await patch(costId, { lines: [{ lineId: costLine.id, projectId: q }] }))).toEqual([400, 'PROJECT_MISMATCH']);
    const none = await patch(costId, { lines: [{ lineId: costLine.id, projectId: null }] });
    expect(none.status, JSON.stringify(none.json)).toBe(200);
    expect((await formLines(costId)).find((l) => l.isBillable)!.projectId).toBeNull();
  });
});

describe('bank-feed rename (PB2)', () => {
  it('bulkSetName refuses a matched sale whose project belongs to another customer, and changes nothing', async () => {
    const p = await project('Feed');
    const post = (projectId?: string) => ledger.postTransaction(c.tenantId, {
      txnType: 'cash_sale', txnDate: '2026-04-07', contactId: c.customer, total: '20.00', ...(projectId ? { projectId } : {}),
      lines: [
        { accountId: c.roles['checking']!, debit: '20.00', credit: '0' },
        { accountId: c.roles['sales']!, debit: '0', credit: '20.00' },
      ],
    } as never, undefined, c.companyId);
    const inProject = await post(p);
    const plain = await post();
    const [conn] = await db.insert(bankConnections).values({ tenantId: c.tenantId, companyId: c.companyId, accountId: c.roles['checking']! }).returning();
    const item = async (txnId: string) => (await db.insert(bankFeedItems).values({
      tenantId: c.tenantId, companyId: c.companyId, bankConnectionId: conn!.id, feedDate: '2026-04-07', amount: '20.0000',
      description: 'deposit', matchedTransactionId: txnId, status: 'matched',
    }).returning())[0]!.id;
    const a = await item(inProject.id);
    const b = await item(plain.id);
    const [other] = await db.select().from(contacts).where(eq(contacts.id, c.other));
    const res = await bankFeed.bulkSetName(c.tenantId, [a, b], other!.displayName);
    expect(res.updated).toBe(1);
    expect(res.failures.map((f) => f.id)).toEqual([a]);
    expect((await header(inProject.id)).contactId).toBe(c.customer);
    expect((await header(plain.id)).contactId).toBe(c.other);
  });
});
