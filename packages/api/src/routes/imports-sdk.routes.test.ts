// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-274 (imports-sdk-v1; ClientLedger P35.1): QuickBooks Desktop SDK packages
// as import batches. Create with kind qbd_sdk, stage chunks with no upload,
// idempotent resend per (batch, seq), conflicting resend, wrong batch kind,
// company scope, re-import and overlap refusals, and the commit refusal until
// the posting capability exists.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { importSessions, importBatches, importRows } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import * as batchService from '../services/imports/import-batch.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { uploadSet, upload, glCsv, cleanImports, batchRow, COA_CSV } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;

beforeEach(async () => {
  h.extraCleanup = [cleanImports];
  await h.start([['/api/v1/imports', importsRouter]], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => {
  await h.stop();
});

const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
  h.request('POST', `/api/v1/imports${p}`, c.token, body, headers);
const get = (p: string) => h.request('GET', `/api/v1/imports${p}`, c.token);
const sha = (x: unknown) => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const pkg = () => crypto.randomBytes(32).toString('hex');

async function createSdkBatch(packageSha256 = pkg()) {
  const r = await post('/batches', { sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [], options: { packageSha256, sourceScope: 'qbw-test' } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json['batch'] as Record<string, any>;
}

// U-276: rows in the documented staged shapes (importStagedRowSchemas).
function txnsPart(dates: string[]) {
  return {
    type: 'txns',
    rows: dates.map((date, i) => ({
      sourceId: `TXN-${date}-${i}`, type: 'journal_entry', origType: 'JournalEntry', date, voided: false,
      lines: [{ accountRef: 'A1', amount: '10.00' }, { accountRef: 'A2', amount: '-10.00' }],
    })),
  };
}

const account = (sourceId: string, name: string, accountType: string) => ({
  kind: 'account', sourceType: 'Account', sourceId, name, fullName: name, accountType, qbType: 'Other', active: true,
});
const listsPart = { type: 'lists', rows: [account('A1', 'SDK Checking', 'asset'), account('A2', 'SDK Sales', 'revenue')] };

async function stage(batchId: string, seq: number, part: unknown, headers: Record<string, string> = {}) {
  return post(`/batches/${batchId}/stage`, { seq, sha256: sha(part), part }, headers);
}

/** As if a committed batch held the package (the commit itself is U-276). */
async function markCommitted(batchId: string) {
  await db.update(importBatches).set({ status: 'committed', committedAt: new Date() }).where(eq(importBatches.id, batchId));
  await db.update(importSessions).set({ status: 'committed', activeCommit: true, committedAt: new Date() })
    .where(eq(importSessions.batchId, batchId));
}

describe('qbd_sdk batches (U-274)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('imports-sdk-v1');
  });

  it('stages chunks with no upload under one package session; GET shows the package', async () => {
    const packageSha256 = pkg();
    const b = await createSdkBatch(packageSha256);
    expect(b).toMatchObject({ kind: 'qbd_sdk', status: 'draft', sessions: [], options: { packageSha256, sourceScope: 'qbw-test' } });

    const r0 = await stage(b['id'], 0, listsPart);
    expect(r0.status, JSON.stringify(r0.json)).toBe(200);
    expect(r0.json).toMatchObject({
      batchId: b['id'], seq: 0, duplicate: false, package: { chunks: 1, rowCount: 2, dateFrom: null, dateTo: null },
    });
    // Out of order is fine: seq numbers the chunk, not the call.
    const r2 = await stage(b['id'], 2, txnsPart(['2024-03-01', '2024-12-31']));
    const r1 = await stage(b['id'], 1, txnsPart(['2024-01-05']));
    expect(r2.status).toBe(200);
    expect(r1.json).toMatchObject({
      sessionId: r0.json['sessionId'], duplicate: false,
      package: { chunks: 3, rowCount: 5, dateFrom: '2024-01-05', dateTo: '2024-12-31' },
    });

    const got = await get(`/batches/${b['id']}`);
    expect(got.status).toBe(200);
    expect(got.json['batch'].sessions).toEqual([expect.objectContaining({
      id: r0.json['sessionId'], kind: 'qbd_sdk_package', sourceSystem: 'quickbooks_desktop', role: 'post', status: 'uploaded',
      rowCount: 5, dateFrom: '2024-01-05', dateTo: '2024-12-31',
    })]);
    const [sess] = await db.select().from(importSessions).where(eq(importSessions.id, r0.json['sessionId']));
    expect(sess).toMatchObject({ rowHash: packageSha256, fileHash: packageSha256, activeCommit: false, tenantId: c.tenantId, companyId: c.companyId });
    const rows = await db.select().from(importRows).where(eq(importRows.sessionId, sess!.id));
    expect(rows.map((x) => x.rowNo).sort()).toEqual([0, 1, 2]);
    // Amounts are kept exactly as sent (strings).
    const chunk1 = rows.find((x) => x.rowNo === 1)!.data as { rows: Array<{ lines: Array<{ amount?: string }> }> };
    expect(chunk1.rows[0]!.lines[0]!.amount).toBe('10.00');
  });

  it('a resend of the same chunk is answered again and changes nothing', async () => {
    const b = await createSdkBatch();
    const part = txnsPart(['2024-02-01', '2024-02-02']);
    const first = await stage(b['id'], 0, part);
    const again = await stage(b['id'], 0, part);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ seq: 0, duplicate: true, sessionId: first.json['sessionId'], package: { chunks: 1, rowCount: 2 } });
    // P35.1 review E-S1: sha256 is the hash of the part bytes sent. Keys in another order are other bytes: the first
    // chunk's hash is refused (422), their own hash makes another chunk under a used seq (409); nothing changes.
    const reordered = { rows: part.rows, type: part.type };
    const third = await post(`/batches/${b['id']}/stage`, { seq: 0, sha256: sha(part), part: reordered });
    expect([third.status, third.json['error']?.code]).toEqual([422, 'IMPORT_STAGE_HASH_MISMATCH']);
    const fourth = await post(`/batches/${b['id']}/stage`, { seq: 0, sha256: sha(reordered), part: reordered });
    expect([fourth.status, fourth.json['error']?.code]).toEqual([409, 'IMPORT_STAGE_CONFLICT']);
    const sessions = await db.select().from(importSessions).where(eq(importSessions.batchId, b['id']));
    expect(sessions).toHaveLength(1);
  });

  it('another chunk under a used seq is 409 IMPORT_STAGE_CONFLICT, whichever hash it carries', async () => {
    const b = await createSdkBatch();
    const part = txnsPart(['2024-02-01']);
    expect((await stage(b['id'], 4, part)).status).toBe(200);
    const other = txnsPart(['2024-02-09']);
    const r = await stage(b['id'], 4, other);
    expect(r.status).toBe(409);
    expect(r.json['error']).toMatchObject({ code: 'IMPORT_STAGE_CONFLICT', details: { batchId: b['id'], seq: 4 } });
    // The first chunk's hash with other content: refused before the seq is looked at (P35.1 review E-S1).
    const lying = await post(`/batches/${b['id']}/stage`, { seq: 4, sha256: sha(part), part: other });
    expect([lying.status, lying.json['error']?.code]).toEqual([422, 'IMPORT_STAGE_HASH_MISMATCH']);
    const [s] = await db.select().from(importSessions).where(eq(importSessions.batchId, b['id']));
    expect(s).toMatchObject({ rowCount: 1, dateFrom: '2024-02-01', dateTo: '2024-02-01' });
  });

  it('create refusals: kind, sessions, hash and source', async () => {
    const coa = await upload(c, 'coa.csv', COA_CSV, 'coa');
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [coa], options: { packageSha256: pkg() } }, 'VALIDATION_ERROR'],
      [{ sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [] }, 'VALIDATION_ERROR'],
      [{ sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [], options: { packageSha256: 'ABC' } }, 'VALIDATION_ERROR'],
      // U-275: the source scope is required for qbd_sdk, refused elsewhere.
      [{ sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [], options: { packageSha256: pkg() } }, 'VALIDATION_ERROR'],
      [{ sourceSystem: 'accounting_power', kind: 'conversion', sessionIds: [coa], options: { sourceScope: 'x' } }, 'VALIDATION_ERROR'],
      [{ sourceSystem: 'accounting_power', kind: 'conversion', sessionIds: [coa], options: { packageSha256: pkg() } }, 'VALIDATION_ERROR'],
      [{ sourceSystem: 'accounting_power', kind: 'conversion', sessionIds: [] }, 'VALIDATION_ERROR'],
      [{ sourceSystem: 'generic', kind: 'qbd_sdk', sessionIds: [], options: { packageSha256: pkg(), sourceScope: 'qbw-test' } }, 'IMPORT_SOURCE_MISMATCH'],
    ];
    for (const [body, code] of cases) {
      const r = await post('/batches', body);
      expect([r.status, r.json['error']?.code], JSON.stringify(body)).toEqual([400, code]);
    }
  });

  it('staging into another kind of batch is 409 IMPORT_BATCH_KIND_MISMATCH; bad chunks are 400', async () => {
    const coa = await upload(c, 'coa.csv', COA_CSV, 'coa');
    const conv = await post('/batches', { sourceSystem: 'accounting_power', kind: 'conversion', sessionIds: [coa] });
    const r = await stage(conv.json['batch'].id, 0, listsPart);
    expect(r.status).toBe(409);
    expect(r.json['error']).toMatchObject({ code: 'IMPORT_BATCH_KIND_MISMATCH', details: { kind: 'conversion' } });
    expect(await db.select().from(importRows).where(eq(importRows.sessionId, coa)).then((x) => x.every((y) => !('sha256' in (y.data as object))))).toBe(true);

    const b = await createSdkBatch();
    const tooMany = { type: 'lists', rows: Array.from({ length: 501 }, (_, i) => ({ sourceId: `L${i}` })) };
    const noDate = { type: 'txns', rows: [{ sourceId: 'T1' }] };
    const badDate = { type: 'txns', rows: [{ sourceId: 'T1', date: '2024-02-30' }] };
    for (const body of [
      { seq: 0, sha256: sha(tooMany), part: tooMany }, { seq: 0, sha256: sha(noDate), part: noDate },
      { seq: 0, sha256: sha(badDate), part: badDate }, { seq: -1, sha256: sha(listsPart), part: listsPart },
      { seq: 0, sha256: 'not-a-hash', part: listsPart }, { seq: 0, sha256: sha(listsPart), part: { type: 'other', rows: [{}] } },
    ]) {
      const res = await post(`/batches/${b['id']}/stage`, body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect(await db.select().from(importSessions).where(eq(importSessions.batchId, b['id']))).toHaveLength(0);
  });

  it('a chunk above 2 MB is 413 IMPORT_STAGE_TOO_LARGE', async () => {
    const b = await createSdkBatch();
    // Just over the part limit, within the route's body limit: the service names the seq.
    const over = { type: 'lists', rows: Array.from({ length: 420 }, (_, i) => ({ sourceId: `L${i}`, note: 'x'.repeat(5000) })) };
    const r = await stage(b['id'], 0, over);
    expect(r.status).toBe(413);
    expect(r.json['error']).toMatchObject({ code: 'IMPORT_STAGE_TOO_LARGE', details: { seq: 0, maxBytes: 2 * 1024 * 1024 } });
    // Above the route's own body limit (P35.1 review E-S2): the parser refuses it, with the same code.
    const big = { type: 'lists', rows: Array.from({ length: 450 }, (_, i) => ({ sourceId: `L${i}`, note: 'x'.repeat(5000) })) };
    const r2 = await stage(b['id'], 0, big);
    expect(r2.status).toBe(413);
    expect(r2.json['error']).toMatchObject({ code: 'IMPORT_STAGE_TOO_LARGE', details: { maxBytes: 2 * 1024 * 1024 } });
  });

  it('another company\'s batch is 404, also in the same tenant; an unknown batch is 404', async () => {
    const b = await createSdkBatch();
    const other = await h.secondCompany(c);
    const r = await stage(b['id'], 0, listsPart, other);
    expect(r.status).toBe(404);
    expect(await db.select().from(importSessions).where(eq(importSessions.batchId, b['id']))).toHaveLength(0);
    // The batch is reachable from its own company.
    expect((await stage(b['id'], 0, listsPart)).status).toBe(200);
    expect((await stage(crypto.randomUUID(), 0, listsPart)).status).toBe(404);
    // And another company's batch can not be read there either.
    const read = await h.request('GET', `/api/v1/imports/batches/${b['id']}`, c.token, undefined, other);
    expect(read.status).toBe(404);
  });

  it('a running or committed batch takes no chunks (409 IMPORT_BATCH_NOT_DRAFT); a failed one does', async () => {
    const b = await createSdkBatch();
    await stage(b['id'], 0, listsPart);
    await db.update(importBatches).set({ status: 'committing' }).where(eq(importBatches.id, b['id']));
    const r = await stage(b['id'], 1, txnsPart(['2024-01-01']));
    expect(r.status).toBe(409);
    expect(r.json['error']).toMatchObject({ code: 'IMPORT_BATCH_NOT_DRAFT', details: { status: 'committing' } });
    await db.update(importBatches).set({ status: 'failed' }).where(eq(importBatches.id, b['id']));
    expect((await stage(b['id'], 1, txnsPart(['2024-01-01']))).status).toBe(200);
  });

  it('an empty package is IMPORT_BATCH_EMPTY; a staged one posts (U-276, imports-historical-v1)', async () => {
    const b = await createSdkBatch();
    const empty = await post(`/batches/${b['id']}/commit`, { backupRef: 'before.clb' }, { 'Idempotency-Key': key() });
    expect([empty.status, empty.json['error'].code]).toEqual([400, 'IMPORT_BATCH_EMPTY']);
    await stage(b['id'], 0, listsPart);
    await stage(b['id'], 1, txnsPart(['2024-01-02']));
    const r = await post(`/batches/${b['id']}/commit`, { backupRef: 'before.clb' }, { 'Idempotency-Key': key() });
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    await batchService.__batchJobs.last;
    const row = await batchRow(b['id']);
    expect([row.status, row.error]).toEqual(['committed', null]);
  });

  it('a package a committed batch holds is refused at create, stage and commit; an undo frees it', async () => {
    const packageSha256 = pkg();
    const first = await createSdkBatch(packageSha256);
    const second = await createSdkBatch(packageSha256); // two drafts of one package may exist
    await stage(first['id'], 0, txnsPart(['2023-05-01']));
    await stage(second['id'], 0, txnsPart(['2023-05-01']));
    await markCommitted(first['id']);

    const again = await post('/batches', { sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [], options: { packageSha256, sourceScope: 'qbw-test' } });
    expect(again.status).toBe(409);
    expect(again.json['error']).toMatchObject({ code: 'IMPORT_ALREADY_COMMITTED', details: { batchId: first['id'] } });
    const staged = await stage(second['id'], 1, listsPart);
    expect([staged.status, staged.json['error'].code]).toEqual([409, 'IMPORT_ALREADY_COMMITTED']);
    const commit = await post(`/batches/${second['id']}/commit`, {}, { 'Idempotency-Key': key() });
    expect([commit.status, commit.json['error'].code]).toEqual([409, 'IMPORT_ALREADY_COMMITTED']);

    // As an undo leaves it: the session no longer holds the package.
    await db.update(importSessions).set({ activeCommit: false, status: 'undone' }).where(eq(importSessions.batchId, first['id']));
    await db.update(importBatches).set({ status: 'undone' }).where(eq(importBatches.id, first['id']));
    expect((await stage(second['id'], 1, listsPart)).status).toBe(200);
  });

  it('package dates overlap committed packages both ways (409 IMPORT_PERIOD_OVERLAP); after a committed journal the company is not empty (U-310)', async () => {
    // A committed package (marked committed, no transactions: the company stays empty) refuses a journal file over its dates.
    const p = await createSdkBatch();
    await stage(p['id'], 0, txnsPart(['2026-01-01', '2026-06-30'])); // never after today (E-S6)
    await markCommitted(p['id']);
    await expect(upload(c, 'gl-2026.csv', glCsv(2026, [4]), 'gl_transactions')).rejects.toMatchObject({
      code: 'IMPORT_PERIOD_OVERLAP', details: { batchId: p['id'] },
    });
    // And a second package over them, at stage.
    const q = await createSdkBatch();
    const over = await stage(q['id'], 0, txnsPart(['2026-05-01']));
    expect([over.status, over.json['error'].code]).toEqual([409, 'IMPORT_PERIOD_OVERLAP']);

    // A package staged while the company was empty, then a committed Accounting Power conversion (2025 Q1 journal):
    // the next chunk is refused because the company now has transactions (U-310, review B1), before any overlap.
    const b = await createSdkBatch();
    expect((await stage(b['id'], 0, txnsPart(['2024-06-01']))).status).toBe(200);
    const s = await uploadSet(c);
    const conv = await post('/batches', { sourceSystem: 'accounting_power', kind: 'conversion', sessionIds: [s.coa, s.vendors, s.tb, s.gl] });
    const k = await post(`/batches/${conv.json['batch'].id}/commit`, { backupRef: 'b.clb' }, { 'Idempotency-Key': key() });
    expect(k.status).toBe(202);
    await batchService.__batchJobs.last;
    expect((await batchRow(conv.json['batch'].id)).status).toBe('committed');
    const r = await stage(b['id'], 1, txnsPart(['2025-02-20']));
    expect([r.status, r.json['error']?.code]).toEqual([409, 'IMPORT_COMPANY_NOT_EMPTY']);
    // The refused chunk was not kept.
    const [sess] = await db.select().from(importSessions).where(eq(importSessions.batchId, b['id']));
    expect(sess).toMatchObject({ rowCount: 1, dateTo: '2024-06-01' });
  });

  it('GET /imports/company-state shows books a conversion left (no journal dates), with and without that batch', async () => {
    const empty = await get('/company-state?asOf=2024-12-31');
    expect(empty.json).toEqual({ asOf: '2024-12-31', latestPostingDate: null, balanceSheetNonZero: false });
    const s = await uploadSet(c);
    const conv = await post('/batches', { sourceSystem: 'accounting_power', kind: 'conversion', sessionIds: [s.coa, s.vendors, s.tb, s.gl] });
    const id = conv.json['batch'].id as string;
    expect((await post(`/batches/${id}/commit`, { backupRef: 'b.clb' }, { 'Idempotency-Key': key() })).status).toBe(202);
    await batchService.__batchJobs.last;
    // Opening balances 2024-12-31, journal 2025-01..03.
    expect((await get('/company-state?asOf=2024-12-31')).json).toEqual({
      asOf: '2024-12-31', latestPostingDate: '2025-03-15', balanceSheetNonZero: true,
    });
    expect((await get('/company-state?asOf=2024-12-30')).json['balanceSheetNonZero']).toBe(false);
    expect((await get('/company-state')).json).toEqual({ asOf: null, latestPostingDate: '2025-03-15', balanceSheetNonZero: null });
    expect((await get(`/company-state?asOf=2025-12-31&excludeBatchId=${id}`)).json).toEqual({
      asOf: '2025-12-31', latestPostingDate: null, balanceSheetNonZero: false,
    });
    // Another company of the tenant sees none of it.
    const other = await h.secondCompany(c);
    const there = await h.request('GET', '/api/v1/imports/company-state?asOf=2025-12-31', c.token, undefined, other);
    expect(there.json).toEqual({ asOf: '2025-12-31', latestPostingDate: null, balanceSheetNonZero: false });
    expect((await get('/company-state?asOf=2025-13-01')).status).toBe(400);
  });

  it('the one-session routes refuse the package session (P35.1 review E-S3); the batch route discards it', async () => {
    const b = await createSdkBatch();
    const r = await stage(b['id'], 0, listsPart);
    const sid = r.json['sessionId'] as string;
    const refused = { code: 'IMPORT_BATCH_KIND_MISMATCH', details: { sessionId: sid, kind: 'qbd_sdk_package', batchId: b['id'] } };
    const read = await get(`/${sid}`);
    expect([read.status, read.json['error']]).toEqual([409, expect.objectContaining(refused)]);
    const dry = await post(`/${sid}/commit`, { dryRun: true });
    expect([dry.status, dry.json['error']]).toEqual([409, expect.objectContaining(refused)]);
    const del = await h.request('DELETE', `/api/v1/imports/${sid}`, c.token);
    expect([del.status, del.json['error']]).toEqual([409, expect.objectContaining(refused)]);
    expect(await db.select().from(importRows).where(eq(importRows.sessionId, sid))).toHaveLength(1);
    const sessions = await db.select().from(importSessions)
      .where(and(eq(importSessions.batchId, b['id']), eq(importSessions.kind, 'qbd_sdk_package')));
    expect(sessions).toHaveLength(1);
    // DELETE /imports/batches/:id (owner) discards it.
    expect((await h.request('DELETE', `/api/v1/imports/batches/${b['id']}`, c.token)).status).toBe(200);
    expect(await db.select().from(importRows).where(eq(importRows.sessionId, sid))).toHaveLength(0);
  });
});
