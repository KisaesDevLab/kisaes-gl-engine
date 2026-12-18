// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-310 (imports-fence-v1; ClientLedger P35.1): the import write fence. While a
// batch commits or undoes, every other book write of its company is 409
// IMPORT_RUNNING (HTTP through companyContext, in process through
// checkLockDate), the batch's own writes pass, reads pass, and a fence a
// crash left is cleared at engine start with zero batch rows. A qbd_sdk batch
// needs a company with no transactions at create and at every chunk.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { importBatches, importSessions, transactions, accounts } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import { transactionsRouter } from './transactions.routes.js';
import { accountsRouter } from './accounts.routes.js';
import { tagsRouter } from './tags.routes.js';
import * as batchService from '../services/imports/import-batch.service.js';
import * as ledger from '../services/ledger.service.js';
import { runWithPrincipal } from '../services/principal-context.js';
import { runWithLanContext } from '../desktop/lan-context.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { uploadSet, upload, glCsv, companySnapshot, cleanImports, batchRow, stamped } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;

beforeEach(async () => {
  h.extraCleanup = [cleanImports];
  await h.start([
    ['/api/v1/imports', importsRouter], ['/api/v1/transactions', transactionsRouter],
    ['/api/v1/accounts', accountsRouter], ['/api/v1/tags', tagsRouter],
  ], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => {
  batchService.__batchTestHooks.afterSession = undefined;
  batchService.__batchTestHooks.afterUndoDelete = undefined;
  await h.stop();
});

const post = (p: string, body: unknown, k: string | null = key()) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, k ? { 'Idempotency-Key': k } : {});

async function createBatch(sessionIds: string[]) {
  const r = await post('/batches', { sourceSystem: 'accounting_power', kind: 'conversion', sessionIds, options: {} }, null);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json['batch']['id'] as string;
}

/** A credit memo over HTTP (POST /transactions, behind companyContext). */
const memoHttp = (date = '2025-06-15') => h.request('POST', '/api/v1/transactions', c.token, {
  txnType: 'credit_memo', txnDate: date, contactId: c.customer,
  lines: [{ accountId: c.roles['sales'], description: 'Returned', quantity: '1', unitPrice: '10.00' }],
});

/** A journal entry in process (postTransaction -> checkLockDate), as a scheduled job or an MCP tool posts. */
const entryInProcess = () => ledger.postTransaction(c.tenantId, {
  txnType: 'journal_entry', txnDate: '2025-06-15', memo: 'fence',
  lines: [
    { accountId: c.roles['checking']!, debit: '5.00', credit: '0' },
    { accountId: c.roles['income']!, debit: '0', credit: '5.00' },
  ],
} as never, c.userId, c.companyId);

/** Starts a commit and holds its job inside the commit transaction until release() (after the first session). */
async function holdCommit(batchId: string) {
  let reached!: () => void;
  const inside = new Promise<void>((r) => { reached = r; });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let ownWrite: unknown = 'not run';
  batchService.__batchTestHooks.afterSession = async () => {
    if (ownWrite === 'not run') {
      // The batch's own job passes the fence (it runs marked as the import job).
      try { ownWrite = await ledger.checkLockDate(db, c.tenantId, '2025-06-15', c.companyId); } catch (e) { ownWrite = e; }
      reached();
      await gate;
    }
  };
  const r = await post(`/batches/${batchId}/commit`, { backupRef: 'before-fence.clb' });
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  const job = batchService.__batchJobs.last;
  await inside;
  return { release, job, ownWrite: () => ownWrite };
}

describe('import write fence (U-310)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-fence-v1');
  });

  it('a write from another session during a commit is 409 IMPORT_RUNNING; reads pass; the job\'s own writes pass; writes succeed after', async () => {
    const s = await uploadSet(c);
    const b = await createBatch([s.coa, s.vendors, s.tb, s.gl]);
    const held = await holdCommit(b);
    try {
      await fencedWhileHeld(b);
    } finally {
      held.release();
      await held.job;
    }
    expect(held.ownWrite()).toBeUndefined();
    expect((await batchRow(b)).status).toBe('committed');
    // The fence is gone with the job.
    expect((await memoHttp()).status).toBe(201);
    await expect(entryInProcess()).resolves.toBeDefined();
  });
});

async function fencedWhileHeld(b: string) {
  {
    // HTTP, another session of the same company (and the same user: everyone is fenced).
    const other = await h.staffToken(c, { transactions: 'full' } as never);
    for (const token of [c.token, other]) {
      const r = await h.request('POST', '/api/v1/transactions', token, {
        txnType: 'credit_memo', txnDate: '2025-06-15', contactId: c.customer,
        lines: [{ accountId: c.roles['sales'], description: 'Returned', quantity: '1', unitPrice: '10.00' }],
      });
      expect([r.status, r.json['error']?.code], JSON.stringify(r.json)).toEqual([409, 'IMPORT_RUNNING']);
      expect(r.json['error'].details).toMatchObject({ batchId: b, status: 'committing' });
    }
    // The tenant-wide lists the import writes (no company on these routes): refused the same way.
    const acct = await h.request('POST', '/api/v1/accounts', c.token, { name: 'Fence test', accountType: 'expense' });
    expect([acct.status, acct.json['error']?.code], JSON.stringify(acct.json)).toEqual([409, 'IMPORT_RUNNING']);
    const tag = await h.request('POST', '/api/v1/tags', c.token, { name: 'Fence tag' });
    expect([tag.status, tag.json['error']?.code], JSON.stringify(tag.json)).toEqual([409, 'IMPORT_RUNNING']);
    // In process (a scheduled job, a recurring run): refused the same way.
    await expect(entryInProcess()).rejects.toMatchObject({ code: 'IMPORT_RUNNING' });
    // Reads are never refused.
    const read = await h.request('GET', '/api/v1/transactions', c.token);
    expect(read.status).toBe(200);
    // Another import of the company still answers IMPORT_BUSY (the imports routes keep their own answer).
    const b2 = await createBatch([await upload(c, 'gl-2026.csv', glCsv(2026, [1]), 'gl_transactions')]);
    const busy = await post(`/batches/${b2}/commit`, {});
    expect([busy.status, busy.json['error']?.code]).toEqual([409, 'IMPORT_BUSY']);
  }
}

describe('import write fence callers (U-310)', () => {
  it('an AI connection and a LAN workstation get the same refusal (in process, under their request contexts)', async () => {
    const s = await uploadSet(c);
    const b = await createBatch([s.coa, s.vendors, s.tb, s.gl]);
    const held = await holdCommit(b);
    const agent = { kind: 'agent' as const, userId: c.userId, origin: `mcp:${c.userId}`, actionId: null };
    await expect(runWithPrincipal(agent, () => entryInProcess())).rejects.toMatchObject({ code: 'IMPORT_RUNNING' });
    await expect(runWithLanContext({ device: 'ws-device-a', peerIp: '192.168.1.20' } as never, () => entryInProcess()))
      .rejects.toMatchObject({ code: 'IMPORT_RUNNING' });
    held.release();
    await held.job;
    await expect(runWithPrincipal(agent, () => entryInProcess())).resolves.toBeDefined();
  });

  it('another company of the tenant is not fenced', async () => {
    const s = await uploadSet(c);
    const b = await createBatch([s.coa, s.vendors, s.tb, s.gl]);
    const second = await h.secondCompany(c);
    const held = await holdCommit(b);
    const otherCo = second['X-Company-Id']!;
    await expect(ledger.checkLockDate(db, c.tenantId, '2025-06-15', otherCo)).resolves.toBeUndefined();
    held.release();
    await held.job;
  });

  it('an undo fences likewise until it ends', async () => {
    const s = await uploadSet(c);
    const b = await createBatch([s.coa, s.vendors, s.tb, s.gl]);
    expect((await post(`/batches/${b}/commit`, { backupRef: 'x.clb' })).status).toBe(202);
    await batchService.__batchJobs.last;
    let reached!: () => void;
    const inside = new Promise<void>((r) => { reached = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    batchService.__batchTestHooks.afterUndoDelete = async () => { reached(); await gate; };
    const u = await post(`/batches/${b}/undo`, { backupRef: 'before-undo.clb' });
    expect(u.status, JSON.stringify(u.json)).toBe(202);
    const job = batchService.__batchJobs.last;
    await inside;
    const r = await memoHttp();
    expect([r.status, r.json['error']?.code]).toEqual([409, 'IMPORT_RUNNING']);
    expect(r.json['error'].details).toMatchObject({ batchId: b, status: 'undoing' });
    await expect(entryInProcess()).rejects.toMatchObject({ code: 'IMPORT_RUNNING' });
    release();
    await job;
    expect((await batchRow(b)).status).toBe('undone');
    expect((await memoHttp()).status).toBe(201);
  });

  it('a crash mid-commit is cleaned at engine start: zero batch rows, balances back, batch failed, fence gone', async () => {
    const s = await uploadSet(c);
    const before = await companySnapshot(c);
    const balancesBefore = await db.select({ id: accounts.id, balance: accounts.balance }).from(accounts)
      .where(eq(accounts.tenantId, c.tenantId));
    const b = await createBatch([s.coa, s.vendors, s.tb, s.gl]);
    expect((await post(`/batches/${b}/commit`, { backupRef: 'x.clb' })).status).toBe(202);
    await batchService.__batchJobs.last;
    expect((await stamped(c, b)).transactions).toBeGreaterThan(0);
    // As a crash would leave a commit that wrote rows before it stopped: the rows stamped with the batch, the
    // sessions committed, the batch still committing (its job gone).
    await db.update(importBatches).set({ status: 'committing', committedAt: null }).where(eq(importBatches.id, b));
    const fenced = await memoHttp();
    expect([fenced.status, fenced.json['error']?.code]).toEqual([409, 'IMPORT_RUNNING']);

    expect(await batchService.recoverInterruptedBatches()).toBeGreaterThanOrEqual(1);
    expect(await stamped(c, b)).toEqual({ accounts: 0, contacts: 0, transactions: 0, tags: 0 });
    const row = await batchRow(b);
    expect(row.status).toBe('failed');
    expect((row.error as { code: string }).code).toBe('IMPORT_INTERRUPTED');
    const after = await companySnapshot(c);
    expect(after['tb']).toEqual(before['tb']);
    expect(after['transactions']).toEqual(before['transactions']);
    expect(after['lines']).toEqual(before['lines']);
    expect(after['contacts']).toEqual(before['contacts']);
    const balancesAfter = await db.select({ id: accounts.id, balance: accounts.balance }).from(accounts)
      .where(and(eq(accounts.tenantId, c.tenantId), inArray(accounts.id, balancesBefore.map((a) => a.id))));
    const byId = (rows: Array<{ id: string; balance: string | null }>) => Object.fromEntries(rows.map((a) => [a.id, a.balance]));
    expect(byId(balancesAfter)).toEqual(byId(balancesBefore));
    // Sessions are uploaded again (the batch can be retried), and the fence is gone.
    const sess = await db.select({ status: importSessions.status }).from(importSessions).where(eq(importSessions.batchId, b));
    expect(sess.every((x) => x.status === 'uploaded')).toBe(true);
    expect((await memoHttp()).status).toBe(201);
  });

  it('a failed commit leaves zero batch rows and ends the fence', async () => {
    const s = await uploadSet(c);
    const b = await createBatch([s.coa, s.vendors, s.tb, s.gl]);
    batchService.__batchTestHooks.afterSession = ({ sessionId }) => { if (sessionId === s.gl) throw new Error('boom'); };
    expect((await post(`/batches/${b}/commit`, { backupRef: 'x.clb' })).status).toBe(202);
    await batchService.__batchJobs.last;
    expect((await batchRow(b)).status).toBe('failed');
    expect(await stamped(c, b)).toEqual({ accounts: 0, contacts: 0, transactions: 0, tags: 0 });
    expect((await memoHttp()).status).toBe(201);
  });
});

describe('qbd_sdk needs a company with no transactions (U-310, review B1)', () => {
  const sdk = () => post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: `qbw-${crypto.randomUUID()}` },
  });
  const part = { type: 'lists', rows: [{ kind: 'terms', sourceType: 'Terms', sourceId: 'L1', name: 'Net 30', dateDriven: false, active: true }] };
  const sha = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');

  it('create is refused once the company has any transaction, of any status', async () => {
    expect((await sdk()).status).toBe(201);
    const id = await h.legacyMemo(c, '2025-06-15', '10.00');
    // Any status: a void transaction still counts.
    await db.update(transactions).set({ status: 'void' }).where(eq(transactions.id, id));
    const r = await sdk();
    expect([r.status, r.json['error']?.code]).toEqual([409, 'IMPORT_COMPANY_NOT_EMPTY']);
  });

  it('each staged chunk is refused once the company has a transaction', async () => {
    const created = await sdk();
    const id = created.json['batch']['id'] as string;
    expect((await post(`/batches/${id}/stage`, { seq: 0, sha256: sha, part })).status).toBe(200);
    await h.legacyMemo(c, '2025-06-15', '10.00');
    const r = await post(`/batches/${id}/stage`, { seq: 1, sha256: sha, part });
    expect([r.status, r.json['error']?.code]).toEqual([409, 'IMPORT_COMPANY_NOT_EMPTY']);
    // The refused chunk was not kept.
    const [sess] = await db.select({ rowCount: importSessions.rowCount }).from(importSessions).where(eq(importSessions.batchId, id));
    expect(sess!.rowCount).toBe(1);
  });

  it('another company\'s transactions do not count', async () => {
    const second = await h.secondCompany(c);
    await ledger.postTransaction(c.tenantId, {
      txnType: 'journal_entry', txnDate: '2025-06-15', memo: 'other company',
      lines: [
        { accountId: c.roles['checking']!, debit: '5.00', credit: '0' },
        { accountId: c.roles['income']!, debit: '0', credit: '5.00' },
      ],
    } as never, c.userId, second['X-Company-Id']!);
    expect((await db.select({ id: transactions.id }).from(transactions)
      .where(eq(transactions.companyId, second['X-Company-Id']!))).length).toBe(1);
    const r = await h.request('POST', '/api/v1/imports/batches', c.token, {
      sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
      options: { packageSha256: crypto.randomBytes(32).toString('hex'), sourceScope: 'qbw-x' },
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
  });
});
