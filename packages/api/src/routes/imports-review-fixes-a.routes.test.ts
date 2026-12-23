// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// ClientLedger P35.1 engine review, fixes A (imports-review-fixes-v2):
// E-S1 chunk hashes over the bytes sent, package completeness and manifest,
// creator-or-admin staging; E-S2 the stage route's own body limit and the
// package caps; E-S3 the one-session routes refuse a package session; E-S4
// staged date bounds, one tie-out run per batch, its statement timeout, and
// the drill-down from the stored tie-out; E-S7 backupRef required; E-M4 the
// tenant-list fence after the permission guard; E-M5 stored error details;
// E-M7 Bulk Import read on the new import reads; E-M9 items fenced.
// Release review (MyBooks combined release): staging is creator-or-owner in
// server mode too, and in server mode the import writes need write on Bulk
// Import.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { importBatches, importRows, importSessions, users, userTenantAccess } from '../db/schema/index.js';
import * as authService from '../services/auth.service.js';
import { importsRouter } from './imports.routes.js';
import { accountsRouter } from './accounts.routes.js';
import { itemsRouter } from './items.routes.js';
import { importStageJson, IMPORT_STAGE_BODY_MAX_BYTES } from '../middleware/import-stage-body.js';
import * as batchService from '../services/imports/import-batch.service.js';
import { tieoutLimits, __tieoutReadTestHooks } from '../services/imports/import-tieout-v2.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, type Res, key } from './receivables.test-support.js';
import { cleanImports, batchRow } from './imports-batch.test-support.js';
import { _setOwnerOnlyGatesForTests } from '../services/owner-only-gates.js';

const h = new Harness();
let c: Co;

// Owner-only checks here are the desktop rule (ClientLedger); server mode is
// checked where it differs (the E-S1 staging case).
beforeAll(() => _setOwnerOnlyGatesForTests(true));
afterAll(() => _setOwnerOnlyGatesForTests(null));

beforeEach(async () => {
  h.extraCleanup = [cleanImports];
  await h.start([
    ['/api/v1/imports', importsRouter], ['/api/v1/accounts', accountsRouter], ['/api/v1/items', itemsRouter],
  ], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => {
  batchService.stageLimits.maxRows = batchService.STAGE_PACKAGE_MAX_ROWS;
  batchService.stageLimits.maxBytes = batchService.STAGE_PACKAGE_MAX_BYTES;
  tieoutLimits.statementTimeoutMs = 120_000;
  __tieoutReadTestHooks.inReads = undefined;
  await h.stop();
});

const post = (p: string, body: unknown, headers: Record<string, string> = {}, token = c.token) =>
  h.request('POST', `/api/v1/imports${p}`, token, body, headers);
const get = (p: string, token = c.token) => h.request('GET', `/api/v1/imports${p}`, token);
const hash = (x: string | Buffer) => crypto.createHash('sha256').update(x).digest('hex');
const sha = (part: unknown) => hash(JSON.stringify(part));

async function createSdkBatch(token = c.token) {
  const r = await post('/batches', {
    sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [],
    options: { packageSha256: hash(crypto.randomBytes(8)), sourceScope: 'qbw-review-a' },
  }, {}, token);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json['batch']['id'] as string;
}

const account = (sourceId: string, name: string, accountType: string) => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true,
});
const listsPart = { type: 'lists', rows: [account('A1', 'Review Checking', 'asset'), account('A2', 'Review Sales', 'revenue')] };
function txnsPart(dates: string[], tag = 'T') {
  return {
    type: 'txns',
    rows: dates.map((date, i) => ({
      sourceId: `${tag}-${date}-${i}`, type: 'journal_entry', origType: 'JournalEntry', date, voided: false,
      lines: [{ accountRef: 'A1', amount: '10.00' }, { accountRef: 'A2', amount: '-10.00' }],
    })),
  };
}
const stage = (batchId: string, seq: number, part: unknown, token = c.token) =>
  post(`/batches/${batchId}/stage`, { seq, sha256: sha(part), part }, {}, token);
/** Sends `body` byte for byte. */
const stageRaw = (batchId: string, body: string, token = c.token) =>
  h.request('POST', `/api/v1/imports/batches/${batchId}/stage`, token, Buffer.from(body, 'utf8'));

const commit = (batchId: string, body: Record<string, unknown> = { backupRef: 'before-review.clb' }) =>
  post(`/batches/${batchId}/commit`, body, { 'Idempotency-Key': key() });

async function committedBatch(): Promise<string> {
  const b = await createSdkBatch();
  expect((await stage(b, 0, listsPart)).status).toBe(200);
  expect((await stage(b, 1, txnsPart(['2024-01-05', '2024-02-05']))).status).toBe(200);
  expect((await commit(b)).status).toBe(202);
  await batchService.__batchJobs.last;
  expect((await batchRow(b)).status).toBe('committed');
  return b;
}

// A body exactly as the desktop's cl_qbd::wire writes it (synthetic; crates/cl-api/tests/fixtures/qbd_sdk).
const DESKTOP_BODY = '{"seq":0,"sha256":"6e897b9dc96a1781741db07750b9b9f9962128a3248df131019fe65d80e8184a","part":{"type":"lists","rows":'
  + '[{"kind":"account","sourceType":"Account","sourceId":"80000002-1600000001","name":"Accounts Receivable","fullName":"Accounts '
  + 'Receivable","number":"1100","accountType":"asset","qbType":"AccountsReceivable","qbSpecialType":"AccountsReceivable",'
  + '"systemRole":"accounts_receivable","active":true}]}}';

describe('imports review fixes A (imports-review-fixes-v2)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-review-fixes-v2');
  });

  it('E-S1: a chunk is staged only when sha256 is the hash of the part bytes as sent', async () => {
    const b = await createSdkBatch();
    // The desktop's own bytes.
    const desk = await stageRaw(b, DESKTOP_BODY);
    expect(desk.status, JSON.stringify(desk.json)).toBe(200);
    expect(desk.json).toMatchObject({ seq: 0, duplicate: false, package: { chunks: 1, rowCount: 1 } });
    // The same bytes again: a duplicate.
    expect((await stageRaw(b, DESKTOP_BODY)).json).toMatchObject({ duplicate: true });

    // Whitespace and an escaped character: the hash is over those bytes, not over a re-serialisation.
    const partText = '{ "type": "lists", "rows": [ {"kind":"account","sourceType":"Account","sourceId":"A9","name":"Caf\\u00e9",'
      + '"fullName":"Caf\\u00e9","accountType":"expense","qbType":"Other","active":true} ] }';
    const asParsed = sha(JSON.parse(partText));
    expect(asParsed).not.toBe(hash(partText));
    const good = await stageRaw(b, `{"seq":1,"sha256":"${hash(partText)}","part":${partText}}`);
    expect(good.status, JSON.stringify(good.json)).toBe(200);
    const bad = await stageRaw(b, `{"seq":2,"sha256":"${asParsed}","part":${partText}}`);
    expect([bad.status, bad.json['error']]).toEqual([422, expect.objectContaining({ code: 'IMPORT_STAGE_HASH_MISMATCH', details: { seq: 2 } })]);
    // A second part key: refused (the hash could cover one part while the parser kept the other).
    const twice = await stageRaw(b, `{"seq":3,"sha256":"${hash(partText)}","part":${partText},"part":${partText}}`);
    expect([twice.status, twice.json['error']?.code]).toEqual([400, 'VALIDATION_ERROR']);
    const [s] = await db.select().from(importSessions).where(eq(importSessions.batchId, b));
    expect(s!.rowCount).toBe(2);
  });

  it('E-S1: only the batch creator or an owner stages into it', async () => {
    const bk1 = await h.staffToken(c, { bulk_import: 'full' });
    const bk2 = await h.staffToken(c, { bulk_import: 'full' });
    const b = await createSdkBatch(bk1);
    expect((await stage(b, 0, listsPart, bk1)).status).toBe(200);
    const other = await stage(b, 1, txnsPart(['2024-01-02']), bk2);
    expect([other.status, other.json['error']?.code]).toEqual([403, 'IMPORT_ADMIN_REQUIRED']);
    // The owner may.
    expect((await stage(b, 1, txnsPart(['2024-01-02']))).status).toBe(200);
    // Server mode (MyBooks) too, since the release review: the creator, an
    // owner or a super admin; not another staff member.
    _setOwnerOnlyGatesForTests(false);
    try {
      const srv = await stage(b, 2, txnsPart(['2024-01-03']), bk2);
      expect([srv.status, srv.json['error']?.code]).toEqual([403, 'IMPORT_ADMIN_REQUIRED']);
      expect((await stage(b, 2, txnsPart(['2024-01-03']), bk1)).status).toBe(200);
    } finally {
      _setOwnerOnlyGatesForTests(true);
    }
  });

  it('E-S1: the commit needs seqs 0..N-1 and, when sent, the manifest\'s count and chunk hash', async () => {
    const b = await createSdkBatch();
    const parts = [listsPart, txnsPart(['2024-03-01']), txnsPart(['2024-03-02'], 'U')];
    await stage(b, 0, parts[0]);
    await stage(b, 2, parts[2]);
    const gap = await commit(b);
    expect([gap.status, gap.json['error']]).toEqual([422, expect.objectContaining({
      code: 'IMPORT_PACKAGE_INCOMPLETE', details: { reason: 'gap', chunks: 2, missingSeqs: [1] },
    })]);
    await stage(b, 1, parts[1]);
    const chunksSha256 = hash(parts.map(sha).join(''));
    const count = await commit(b, { backupRef: 'x.clb', package: { chunks: 4, chunksSha256 } });
    expect([count.status, count.json['error']]).toEqual([422, expect.objectContaining({
      code: 'IMPORT_PACKAGE_INCOMPLETE', details: { reason: 'count', chunks: 3, expectedChunks: 4 },
    })]);
    const wrong = await commit(b, { backupRef: 'x.clb', package: { chunks: 3, chunksSha256: hash('other') } });
    expect([wrong.status, wrong.json['error']?.code, wrong.json['error']?.details?.reason]).toEqual([422, 'IMPORT_PACKAGE_INCOMPLETE', 'hash']);
    expect((await batchRow(b)).status).toBe('draft');
    const ok = await commit(b, { backupRef: 'x.clb', package: { chunks: 3, chunksSha256 } });
    expect(ok.status, JSON.stringify(ok.json)).toBe(202);
    await batchService.__batchJobs.last;
    expect((await batchRow(b)).status).toBe('committed');
  });

  it('E-S7: a qbd_sdk commit needs backupRef', async () => {
    const b = await createSdkBatch();
    await stage(b, 0, listsPart);
    for (const body of [{}, { backupRef: null }]) {
      const r = await commit(b, body);
      expect([r.status, r.json['error']]).toEqual([400, expect.objectContaining({ code: 'IMPORT_BACKUP_REQUIRED', details: { batchId: b } })]);
    }
    expect((await batchRow(b)).status).toBe('draft');
  });

  it('E-S2: the route\'s own body limit, and the running package caps', async () => {
    const b = await createSdkBatch();
    const huge = Buffer.alloc(IMPORT_STAGE_BODY_MAX_BYTES + 10, 0x20);
    huge.write('{"seq":0,"sha256":"', 0);
    const r = await h.request('POST', `/api/v1/imports/batches/${b}/stage`, c.token, huge);
    expect([r.status, r.json['error']?.code]).toEqual([413, 'IMPORT_STAGE_TOO_LARGE']);

    batchService.stageLimits.maxRows = 3;
    expect((await stage(b, 0, listsPart)).status).toBe(200);
    const rows = await stage(b, 1, txnsPart(['2024-01-01', '2024-01-02']));
    expect([rows.status, rows.json['error']]).toEqual([413, expect.objectContaining({
      code: 'IMPORT_PACKAGE_TOO_LARGE', details: expect.objectContaining({ seq: 1, rowCount: 4, maxRows: 3 }),
    })]);
    batchService.stageLimits.maxRows = 100;
    batchService.stageLimits.maxBytes = JSON.stringify(listsPart).length + 10;
    const bytes = await stage(b, 1, txnsPart(['2024-01-01', '2024-01-02', '2024-01-03']));
    expect([bytes.status, bytes.json['error']?.code]).toEqual([413, 'IMPORT_PACKAGE_TOO_LARGE']);
    const [s] = await db.select().from(importSessions).where(eq(importSessions.batchId, b));
    expect(s).toMatchObject({ rowCount: 2, options: { stagedBytes: JSON.stringify(listsPart).length } });
    // A resend of a staged chunk adds nothing.
    expect((await stage(b, 0, listsPart)).json).toMatchObject({ duplicate: true });
  });

  it('E-S4: staged dates are 1900-01-01 to today + 1 year', async () => {
    const b = await createSdkBatch();
    const { max } = batchService.stagedDateBounds();
    const next = new Date(`${max}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    const after = next.toISOString().slice(0, 10);
    for (const [d, ok] of [['1900-01-01', true], [max, true], ['1899-12-31', false], [after, false], ['9999-12-31', false], ['0999-01-01', false]] as const) {
      // Review fixes B (E-S6): a non-void transaction after today is IMPORT_DATE_IN_FUTURE, so the upper bound is tried on a void.
      const part = txnsPart([d], `D${d}`);
      if (d === max) part.rows = part.rows.map((x) => ({ ...x, voided: true }));
      const r = await stage(b, ok ? (d === max ? 1 : 0) : 5, part);
      if (ok) expect(r.status, `${d} ${JSON.stringify(r.json)}`).toBe(200);
      else {
        expect([r.status, r.json['error']], d).toEqual([422, expect.objectContaining({
          code: 'IMPORT_STAGE_DATE_OUT_OF_RANGE', details: { seq: 5, partType: 'txns', index: 0, field: 'date', date: d, min: '1900-01-01', max },
        })]);
      }
    }
    const [s] = await db.select().from(importSessions).where(eq(importSessions.batchId, b));
    expect(await db.select({ n: importRows.rowNo }).from(importRows).where(eq(importRows.sessionId, s!.id))).toEqual(
      expect.not.arrayContaining([{ n: 5 }]));
    expect(s!.rowCount).toBe(2);
    // A link's date and a control's asOf are bounded too; a due date (a document's term) is not.
    const link = { type: 'links', rows: [{ kind: 'deposit', fromRef: 'X1', toRef: 'X2', amount: '1.00', date: '1899-01-01' }] };
    const ctl = { type: 'controls', rows: [{ kind: 'txn_count', asOf: '9999-01-01', key: 'JournalEntry', count: 1 }] };
    for (const [part, field, date] of [[link, 'date', '1899-01-01'], [ctl, 'asOf', '9999-01-01']] as const) {
      const r = await stage(b, 6, part);
      expect([r.status, r.json['error']?.code, r.json['error']?.details?.field, r.json['error']?.details?.date])
        .toEqual([422, 'IMPORT_STAGE_DATE_OUT_OF_RANGE', field, date]);
    }
    const due = txnsPart(['2024-05-01'], 'DUE');
    (due.rows[0] as Record<string, unknown>)['header'] = { dueDate: '2199-01-01' };
    const dr = await stage(b, 6, due);
    expect(dr.status, JSON.stringify(dr.json)).toBe(200);
  });

  it('E-S3: GET, commit and DELETE /imports/:id refuse the package session before loading it', async () => {
    const b = await createSdkBatch();
    const sid = (await stage(b, 0, listsPart)).json['sessionId'] as string;
    for (const r of [await get(`/${sid}`), await post(`/${sid}/commit`, { dryRun: true }), await h.request('DELETE', `/api/v1/imports/${sid}`, c.token)]) {
      expect([r.status, r.json['error']]).toEqual([409, expect.objectContaining({
        code: 'IMPORT_BATCH_KIND_MISMATCH', details: { sessionId: sid, kind: 'qbd_sdk_package', batchId: b },
      })]);
    }
  });

  it('E-S4: the drill-down reads the stored tie-out; responses never carry its lists', async () => {
    const b = await committedBatch();
    const none = await get(`/batches/${b}/transactions?check=digest`);
    expect([none.status, none.json['error']]).toEqual([409, expect.objectContaining({ code: 'TIEOUT_NOT_RUN', details: { batchId: b, check: 'digest' } })]);
    const t = await post(`/batches/${b}/tieout`, {});
    expect(t.status, JSON.stringify(t.json)).toBe(200);
    expect(t.json['version']).toBe(2);
    expect('drillDown' in t.json).toBe(false);
    const stored = (await batchRow(b)).tieout as { drillDown?: { digest: string[]; open_doc: string[] } };
    expect(stored.drillDown).toEqual({ digest: expect.any(Array), open_doc: expect.any(Array) });
    // The drill-down lists what the stored result names (no recomputation): point it at one transaction.
    const all = await get(`/batches/${b}/transactions`);
    const id = all.json['transactions'][0].id as string;
    await db.update(importBatches).set({ tieout: { ...stored, drillDown: { digest: [id], open_doc: [] } } as never }).where(eq(importBatches.id, b));
    const dg = await get(`/batches/${b}/transactions?check=digest`);
    expect([dg.status, dg.json['transactions'].map((x: { id: string }) => x.id), dg.json['total']]).toEqual([200, [id], 1]);
    const od = await get(`/batches/${b}/transactions?check=open_doc`);
    expect(od.json['total']).toBe(0);
  });

  it('E-S4: one tie-out run per batch; a run over the statement timeout is 503 TIEOUT_TIMEOUT', async () => {
    const b = await committedBatch();
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`import-tieout:${b}`}, 0))`);
      const busy = await post(`/batches/${b}/tieout`, {});
      expect([busy.status, busy.json['error']]).toEqual([409, expect.objectContaining({ code: 'IMPORT_BUSY', details: { batchId: b, operation: 'tieout' } })]);
    });
    // A read slower than the timeout (a statement of the run sleeping past it).
    tieoutLimits.statementTimeoutMs = 50;
    __tieoutReadTestHooks.inReads = async (tx) => { await tx.execute(sql`SELECT pg_sleep(0.5)`); };
    const slow = await post(`/batches/${b}/tieout`, {});
    expect([slow.status, slow.json['error']]).toEqual([503, expect.objectContaining({ code: 'TIEOUT_TIMEOUT', details: { batchId: b, timeoutMs: 50 } })]);
    __tieoutReadTestHooks.inReads = undefined;
    tieoutLimits.statementTimeoutMs = 120_000;
    expect((await post(`/batches/${b}/tieout`, {})).status).toBe(200);
  });

  it('E-M5: a stored batch error keeps only allowlisted detail keys', () => {
    expect(batchService.storedErrorDetails({
      part: 'txns', seq: 2, rowInChunk: 4, sourceId: 'TXN-1', field: 'amount', unmappedAccountKeys: ['n:1000'],
      originalError: 'Checking account Smith', accountKey: 'Smith & Co', name: 'Smith', memo: 'secret', amount: '12.34', failedAtIndex: 3,
    })).toEqual({ part: 'txns', seq: 2, rowInChunk: 4, sourceId: 'TXN-1', field: 'amount', unmappedAccountKeys: ['n:1000'] });
  });

  it('E-M7: the new import reads need read on Bulk Import', async () => {
    const without = await h.staffToken(c, { accounts: 'full' });
    const withRead = await h.staffToken(c, { bulk_import: 'view' });
    for (const p of ['/company-state', '/external-ids']) {
      const r = await get(p, without);
      expect([r.status, r.json['error']?.code], p).toEqual([403, 'PERMISSION_DENIED']);
      expect((await get(p, withRead)).status, p).toBe(200);
      expect((await get(p)).status, p).toBe(200);
    }
  });

  it('E-M4 / E-M9: the tenant-list fence runs after the permission guard, and fences items', async () => {
    const b = await createSdkBatch();
    await db.update(importBatches).set({ status: 'committing', updatedAt: new Date() }).where(eq(importBatches.id, b));
    const second = await h.secondCompany(c);
    // No accounts right: the permission answer, never the running batch's id.
    const noRight = await h.staffToken(c, { bulk_import: 'full' });
    const acct = await h.request('POST', '/api/v1/accounts', noRight, { name: 'Fence A', accountType: 'expense' }, second);
    expect([acct.status, acct.json['error']?.code]).toEqual([403, 'PERMISSION_DENIED']);
    const list = await h.request('PUT', '/api/v1/accounts/bulk', noRight, { accounts: [] }, second);
    expect([list.status, list.json['error']?.code]).toEqual([403, 'PERMISSION_DENIED']);
    // With the right: fenced, in another company of the tenant too.
    const ownerAcct = await h.request('POST', '/api/v1/accounts', c.token, { name: 'Fence B', accountType: 'expense' }, second);
    expect([ownerAcct.status, ownerAcct.json['error']?.code]).toEqual([409, 'IMPORT_RUNNING']);
    const item = await h.request('POST', '/api/v1/items', c.token, { name: 'Fence item', incomeAccountId: c.roles['income'] }, second);
    expect([item.status, item.json['error']]).toEqual([409, expect.objectContaining({ code: 'IMPORT_RUNNING', details: expect.objectContaining({ batchId: b }) })]);
    const read = await h.request('GET', '/api/v1/items', c.token, undefined, second);
    expect(read.status).toBe(200);
    await db.update(importBatches).set({ status: 'draft' }).where(eq(importBatches.id, b));
    expect((await h.request('POST', '/api/v1/items', c.token, { name: 'Fence item', incomeAccountId: c.roles['income'] }, second)).status).toBe(201);
  });

  it('server mode: stage, commit, undo, verify and delete need write on Bulk Import', async () => {
    _setOwnerOnlyGatesForTests(false);
    try {
      const restricted = await h.staffToken(c, { bulk_import: 'none' });
      // A bookkeeper with no permission row keeps full access by role.
      const [u] = await db.insert(users).values({
        tenantId: c.tenantId, email: `bk-default-${crypto.randomUUID()}@example.com`, passwordHash: 'x', displayName: 'Bookkeeper', role: 'bookkeeper',
      }).returning();
      await db.insert(userTenantAccess).values({ userId: u!.id, tenantId: c.tenantId, role: 'bookkeeper' });
      const bk = (await authService.issueSession({ userId: u!.id, tenantId: c.tenantId, role: 'bookkeeper', email: u!.email } as never)).accessToken;
      // Batches of one source file: create them all before one is committed.
      const mine = await createSdkBatch(bk);
      const denied = (r: Res, what: string) =>
        expect([r.status, r.json['error']?.code], what).toEqual([403, 'PERMISSION_DENIED']);
      const draft = await createSdkBatch(restricted);
      denied(await stage(draft, 0, listsPart, restricted), 'stage');
      denied(await post(`/batches/${draft}/commit`, { backupRef: 'r.clb' }, { 'Idempotency-Key': key() }, restricted), 'commit');
      denied(await h.request('DELETE', `/api/v1/imports/batches/${draft}`, restricted), 'delete batch');
      expect((await stage(mine, 0, listsPart, bk)).status).toBe(200);
      const done = await committedBatch();
      denied(await post(`/batches/${done}/verify`, {}, {}, restricted), 'verify');
      denied(await post(`/batches/${done}/undo`, {}, { 'Idempotency-Key': key() }, restricted), 'undo');
      const session = crypto.randomUUID();
      denied(await post(`/${session}/commit`, {}, {}, restricted), 'old commit');
      denied(await h.request('DELETE', `/api/v1/imports/${session}`, restricted), 'old delete');
      expect((await batchRow(done)).status).toBe('committed');

      // The bookkeeper with no permission row gets past the gate.
      const v = await post(`/batches/${done}/verify`, {}, {}, bk);
      expect(v.status, JSON.stringify(v.json)).not.toBe(403);
      // Undo is the exception (0.9.247): an owner or an accountant only,
      // whatever the Bulk Import permission says.
      const u2 = await post(`/batches/${done}/undo`, {}, { 'Idempotency-Key': key() }, bk);
      expect([u2.status, u2.json['error']?.code], JSON.stringify(u2.json)).toEqual([403, 'IMPORT_UNDO_ROLE_REQUIRED']);
      expect((await batchRow(done)).status).toBe('committed');
      const u3 = await post(`/batches/${done}/undo`, {}, { 'Idempotency-Key': key() });
      expect(u3.status, JSON.stringify(u3.json)).not.toBe(403);
      await batchService.__batchJobs.last;
      expect((await h.request('DELETE', `/api/v1/imports/batches/${mine}`, bk)).status).toBe(200);
    } finally {
      _setOwnerOnlyGatesForTests(true);
    }
  });

  it('desktop mode: the owner still stages, commits and deletes (the Bulk Import gate is server mode only)', async () => {
    const restricted = await h.staffToken(c, { bulk_import: 'none' });
    const b = await createSdkBatch(restricted);
    const draft = await createSdkBatch();
    // Desktop: the creator may stage whatever the Team page says, as before.
    expect((await stage(b, 0, listsPart, restricted)).status).toBe(200);
    expect((await h.request('DELETE', `/api/v1/imports/batches/${draft}`, c.token)).status).toBe(200);
    const done = await committedBatch();
    expect((await batchRow(done)).status).toBe('committed');
  });
});
