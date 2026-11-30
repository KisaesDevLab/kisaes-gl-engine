// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// A11 security review 2 (SF1): email an AI connection queues or sends goes
// only to addresses already on the customer's record, with no Cc or Bcc
// (400 MCP_EMAIL_RECIPIENTS), and its Outbox row says which connection and
// change queued it (queuedByAi, migration 0295). Per form: invoice, credit
// memo, sales receipt, customer statement. People are unaffected.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ sent: [] as Array<Record<string, unknown>> }));
vi.mock('nodemailer', () => ({
  default: {
    createTransport: () => ({
      verify: async () => true,
      sendMail: async (mail: Record<string, unknown>) => { mocks.sent.push(mail); return { messageId: 'm-' + mocks.sent.length }; },
    }),
  },
}));

import 'express-async-errors';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { db, type Tx } from '../db/index.js';
import {
  companies, contacts, customerStatementEmailQueue, customerStatementSendEvents, customerStatements, customerStatementRuns, formEmailQueue,
} from '../db/schema/index.js';
import { creditMemosRouter } from './credit-memos.routes.js';
import { salesReceiptsRouter } from './sales-receipts.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { formsRouter } from './forms.routes.js';
import { customerStatementRunsRouter, customerStatementsRouter } from './customer-statements.routes.js';
import * as mail from '../services/invoice-email.service.js';
import * as statements from '../services/customer-statement.service.js';
import { runWithPrincipal, agentOrigin } from '../services/principal-context.js';
import { Harness, type Co, key } from './receivables.test-support.js';

const h = new Harness();
let c: Co;
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64, 0x20)]).toString('base64');

beforeEach(async () => {
  mocks.sent.length = 0;
  h.extraCleanup = [async (tid) => {
    await db.delete(customerStatementEmailQueue).where(eq(customerStatementEmailQueue.tenantId, tid));
    await db.delete(customerStatementSendEvents).where(eq(customerStatementSendEvents.tenantId, tid));
    await db.delete(customerStatements).where(eq(customerStatements.tenantId, tid));
    await db.delete(customerStatementRuns).where(eq(customerStatementRuns.tenantId, tid));
    await db.delete(formEmailQueue).where(eq(formEmailQueue.tenantId, tid));
  }];
  await h.start([
    ['/api/v1/credit-memos', creditMemosRouter], ['/api/v1/sales-receipts', salesReceiptsRouter], ['/api/v1/invoices', invoicesRouter],
    ['/api/v1/forms', formsRouter], ['/api/v1/customer-statement-runs', customerStatementRunsRouter],
    ['/api/v1/customer-statements', customerStatementsRouter],
  ]);
  c = await h.company();
  await db.update(contacts).set({ email: 'AP@bluestem.example; owner@bluestem.example' }).where(eq(contacts.id, c.customer));
  await db.update(companies).set({ smtpHost: 'mail.example.test', smtpPort: 587, smtpFrom: 'billing@example.test' }).where(eq(companies.id, c.companyId));
});
afterEach(async () => { await h.stop(); });

type Form = { name: string; txnType: 'invoice' | 'credit_memo' | 'cash_sale' | 'statement' };
const FORMS: Form[] = [
  { name: 'invoice', txnType: 'invoice' }, { name: 'credit memo', txnType: 'credit_memo' },
  { name: 'sales receipt', txnType: 'cash_sale' }, { name: 'customer statement', txnType: 'statement' },
];

async function makeDoc(f: Form): Promise<string> {
  if (f.txnType === 'invoice') return h.invoice(c, { date: '2026-10-20', total: '40.00' });
  if (f.txnType === 'statement') {
    await h.invoice(c, { date: '2026-10-20', total: '40.00' });
    const r = await h.request('POST', '/api/v1/customer-statement-runs', c.token, { asOf: '2026-11-30', contactIds: [c.customer] }, { 'Idempotency-Key': key() });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return String(r.json['statements'][0].statementId);
  }
  const p = f.txnType === 'credit_memo' ? 'credit-memos' : 'sales-receipts';
  const r = await h.request('POST', `/api/v1/${p}`, c.token, {
    txnDate: '2026-10-20', contactId: c.customer,
    lines: [{ accountId: c.roles['income'], description: 'Work', quantity: '1', unitPrice: '40.00', isTaxable: false }],
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return String(r.json[f.txnType === 'credit_memo' ? 'creditMemo' : 'salesReceipt'].id);
}

const queue = (f: Form, id: string, msg: { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string }) =>
  f.txnType === 'statement'
    ? statements.queueStatementEmail(c.tenantId, id, msg, c.userId, c.companyId)
    : mail.queueSalesDocumentEmail(c.tenantId, f.txnType, id, msg, c.userId, c.companyId);
const send = (f: Form, id: string, msg: { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string }): Promise<unknown> =>
  f.txnType === 'statement'
    ? statements.emailStatement(c.tenantId, id, { ...msg, pdfFileName: 'Statement-1.pdf', pdfBase64: PDF }, c.userId, c.companyId)
    : mail.emailSalesDocument(c.tenantId, f.txnType, id, { ...msg, pdfFileName: 'Doc-1.pdf', pdfBase64: PDF }, c.userId, c.companyId);

const connectionId = crypto.randomUUID();
const actionId = crypto.randomUUID();
const asAgent = <T>(fn: () => Promise<T>) =>
  runWithPrincipal({ kind: 'agent', userId: connectionId, origin: agentOrigin(connectionId), actionId, step: null }, fn);
const msg = (extra: Record<string, unknown> = {}) => ({ to: ['ap@bluestem.example'], cc: [] as string[], bcc: [] as string[], subject: 'Yours', body: 'Attached.', ...extra });
async function refusal(p: Promise<unknown>): Promise<[number, string, string] | null> {
  try { await p; return null; } catch (e) {
    const err = e as { statusCode?: number; status?: number; code?: string; details?: { reason?: string } };
    return [err.statusCode ?? err.status ?? 0, String(err.code), String(err.details?.reason)];
  }
}

describe.each(FORMS)('SF1: an AI connection emails a $name', (f) => {
  it('refuses cc, bcc and an address not on the customer record; queues the customer\'s own address, marked as AI-queued', async () => {
    const id = await makeDoc(f);
    expect(await refusal(asAgent(() => queue(f, id, msg({ cc: ['x@evil.example'] }))))).toEqual([400, 'MCP_EMAIL_RECIPIENTS', 'cc_bcc']);
    expect(await refusal(asAgent(() => queue(f, id, msg({ bcc: ['x@evil.example'] }))))).toEqual([400, 'MCP_EMAIL_RECIPIENTS', 'cc_bcc']);
    expect(await refusal(asAgent(() => queue(f, id, msg({ to: ['ap@bluestem.example', 'x@evil.example'] }))))).toEqual([400, 'MCP_EMAIL_RECIPIENTS', 'not_on_record']);
    // A direct send is held to the same rule (and sends nothing).
    expect(await refusal(asAgent(() => send(f, id, msg({ bcc: ['x@evil.example'] }))))).toEqual([400, 'MCP_EMAIL_RECIPIENTS', 'cc_bcc']);
    expect(mocks.sent).toHaveLength(0);
    // Case-insensitive match on any stored address.
    const item = await asAgent(() => queue(f, id, msg({ to: ['Owner@Bluestem.example'] })));
    expect(item.queuedByAi).toEqual({ connectionId, actionId });
    const listed = (await mail.listEmailQueue(c.tenantId, c.companyId)).find((x) => x.id === item.id)!;
    expect(listed.queuedByAi).toEqual({ connectionId, actionId });
    const out = await h.request('GET', '/api/v1/forms/email-queue', c.token);
    expect(out.json['data']).toEqual(expect.arrayContaining([expect.objectContaining({ id: item.id, queuedByAi: { connectionId, actionId } })]));
  });

  it('a person is unaffected: any recipients, cc and bcc; not marked', async () => {
    const id = await makeDoc(f);
    const item = await queue(f, id, msg({ to: ['someone@else.example'], cc: ['a@b.example'], bcc: ['c@d.example'] }));
    expect(item.queuedByAi).toBeNull();
    expect(item.bcc).toEqual(['c@d.example']);
  });
});

it('migration 0295 is additive; its rollback drops only the two columns; the forward re-applies', async () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
  const run = async (tx: Tx, file: string) => {
    for (const stmt of readFileSync(path.join(dir, file), 'utf8').split('--> statement-breakpoint')) {
      const body = stmt.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim();
      if (body) await tx.execute(sql.raw(body));
    }
  };
  const cols = async (tx: Tx) => ((await tx.execute(sql`SELECT table_name || '.' || column_name AS c FROM information_schema.columns
    WHERE table_name IN ('form_email_queue', 'customer_statement_email_queue') AND column_name IN ('origin', 'action_id') ORDER BY 1`)).rows as Array<{ c: string }>).map((r) => r.c);
  const all = ['customer_statement_email_queue.action_id', 'customer_statement_email_queue.origin', 'form_email_queue.action_id', 'form_email_queue.origin'];
  expect(readFileSync(path.join(dir, '0295_outbox_origin.sql'), 'utf8')).not.toMatch(/drop\s/i);
  class RolledBack extends Error {}
  await expect(db.transaction(async (tx) => {
    expect(await cols(tx)).toEqual(all);
    await run(tx, '0295_outbox_origin.rollback.sql');
    expect(await cols(tx)).toEqual([]);
    await run(tx, '0295_outbox_origin.sql');
    await run(tx, '0295_outbox_origin.sql');
    expect(await cols(tx)).toEqual(all);
    throw new RolledBack('rollback');
  })).rejects.toBeInstanceOf(RolledBack);
});

it('a customer with no email on record cannot be mailed by an AI connection', async () => {
  await db.update(contacts).set({ email: null }).where(eq(contacts.id, c.customer));
  const id = await makeDoc(FORMS[0]!);
  expect(await refusal(asAgent(() => queue(FORMS[0]!, id, msg())))).toEqual([400, 'MCP_EMAIL_RECIPIENTS', 'not_on_record']);
});

describe('A11 last gaps: an address an AI connection set is not mailed until a person reviews it', () => {
  const contactsSvc = () => import('../services/contacts.service.js');
  const setEmailAs = async (email: string, action: string | null) => {
    const svc = await contactsSvc();
    const run = () => svc.update(c.tenantId, c.customer, { email } as never, c.userId, c.companyId);
    if (action === null) return run();
    return runWithPrincipal({ kind: 'agent', userId: connectionId, origin: agentOrigin(connectionId), actionId: action, step: null }, run);
  };
  afterEach(async () => { await db.execute(sql`DELETE FROM mcp_actions WHERE connection_id = ${connectionId}`); });

  it('refuses address_set_by_ai after an unreviewed agent edit; a person saving the contact clears it', async () => {
    await setEmailAs('new@bluestem.example', crypto.randomUUID());
    const id = await makeDoc(FORMS[0]!);
    expect(await refusal(asAgent(() => queue(FORMS[0]!, id, msg({ to: ['new@bluestem.example'] })))))
      .toEqual([400, 'MCP_EMAIL_RECIPIENTS', 'address_set_by_ai']);
    // the statement path uses the same check
    const sid = await makeDoc(FORMS[3]!);
    expect(await refusal(asAgent(() => queue(FORMS[3]!, sid, msg({ to: ['new@bluestem.example'] })))))
      .toEqual([400, 'MCP_EMAIL_RECIPIENTS', 'address_set_by_ai']);
    // a person is unaffected
    expect((await queue(FORMS[0]!, id, msg({ to: ['new@bluestem.example'] }))).queuedByAi).toBeNull();
    // a person saves the contact (any change): the agent may mail it
    const svc = await contactsSvc();
    await svc.update(c.tenantId, c.customer, { phone: '555-0100' } as never, c.userId, c.companyId);
    expect((await asAgent(() => queue(FORMS[0]!, id, msg({ to: ['new@bluestem.example'] })))).queuedByAi).toEqual({ connectionId, actionId });
  });

  it('an agent edit a person accepted is not refused; an agent edit that leaves the address alone does not count', async () => {
    const accepted = crypto.randomUUID();
    await db.execute(sql`INSERT INTO mcp_actions (id, tenant_id, company_id, connection_id, status, classes, summary, steps, payload, payload_sha256, accepted_by, accepted_at)
      VALUES (${accepted}, ${c.tenantId}, ${c.companyId}, ${connectionId}, 'done', ARRAY['edit']::text[], 'Edit', '[]'::jsonb, '{}', ${'0'.repeat(64)}, ${c.userId}, now())`);
    await setEmailAs('ok@bluestem.example', accepted);
    // a later unreviewed agent edit that does not touch the address
    const svc = await contactsSvc();
    await runWithPrincipal({ kind: 'agent', userId: connectionId, origin: agentOrigin(connectionId), actionId: crypto.randomUUID(), step: null },
      () => svc.update(c.tenantId, c.customer, { phone: '555-0101' } as never, c.userId, c.companyId));
    const id = await makeDoc(FORMS[0]!);
    expect((await asAgent(() => queue(FORMS[0]!, id, msg({ to: ['ok@bluestem.example'] })))).queuedByAi).toEqual({ connectionId, actionId });
  });
});
