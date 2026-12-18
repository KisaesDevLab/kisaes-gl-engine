// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-275 (import-external-ids-v1; ClientLedger P35.1): the external ID map of
// imports. Recording in the batch transaction (a second import of the same
// scope adds nothing; a gone record is replaced; another live record is a
// conflict), the company-scoped lookup route, and undo removing the rows the
// batch wrote and every row naming a record it deletes.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { importExternalIds, importBatches, contacts, accounts, transactions } from '../db/schema/index.js';
import { importsRouter } from './imports.routes.js';
import { importStageJson } from '../middleware/import-stage-body.js';
import * as batchService from '../services/imports/import-batch.service.js';
import {
  recordExternalIds, resolveExternalIds, type ExternalIdScope, type ExternalIdEntry,
} from '../services/imports/import-external-ids.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';
import { Harness, type Co, key } from './receivables.test-support.js';
import { uploadSet, cleanImports, batchRow } from './imports-batch.test-support.js';

const h = new Harness();
let c: Co;

async function cleanExternalIds(tenantId: string) {
  await db.delete(importExternalIds).where(eq(importExternalIds.tenantId, tenantId));
}

beforeEach(async () => {
  h.extraCleanup = [cleanExternalIds, cleanImports];
  await h.start([['/api/v1/imports', importsRouter]], { before: [importStageJson] });
  c = await h.company();
});
afterEach(async () => {
  await h.stop();
});

const post = (p: string, body: unknown) => h.request('POST', `/api/v1/imports${p}`, c.token, body, { 'Idempotency-Key': key() });
const get = (p: string, headers: Record<string, string> = {}) => h.request('GET', `/api/v1/imports${p}`, c.token, undefined, headers);

const scopeOf = (co: Co, sourceScope = 'qbw-file-1'): ExternalIdScope => ({
  tenantId: co.tenantId, companyId: co.companyId, sourceSystem: 'quickbooks_desktop', sourceScope,
});

/** A committed P31 conversion: 5 accounts, 2 vendors, 7 transactions stamped with the batch. */
async function committedBatch(): Promise<string> {
  const s = await uploadSet(c);
  const r = await post('/batches', { sourceSystem: 'accounting_power', kind: 'conversion', sessionIds: [s.coa, s.vendors, s.tb, s.gl] });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const id = r.json['batch'].id as string;
  expect((await post(`/batches/${id}/commit`, { backupRef: 'before.clb' })).status).toBe(202);
  await batchService.__batchJobs.last;
  expect((await batchRow(id)).status).toBe('committed');
  return id;
}

/** Map every record the batch created, as an SDK import's commit would (ListID / TxnID style ids). */
async function entriesFor(batchId: string): Promise<ExternalIdEntry[]> {
  const where = <T extends typeof accounts | typeof contacts | typeof transactions>(t: T) =>
    and(eq(t.tenantId, c.tenantId), eq(t.importBatchId, batchId));
  const acc = await db.select({ id: accounts.id }).from(accounts).where(where(accounts));
  const con = await db.select({ id: contacts.id }).from(contacts).where(where(contacts));
  const txn = await db.select({ id: transactions.id }).from(transactions).where(where(transactions));
  return [
    ...acc.map((a, i) => ({ sourceType: 'Account', sourceId: `80000${i}-1`, entityKind: 'account' as const, entityId: a.id })),
    ...con.map((a, i) => ({ sourceType: 'Vendor', sourceId: `90000${i}-1`, entityKind: 'contact' as const, entityId: a.id })),
    ...txn.map((a, i) => ({ sourceType: 'Txn', sourceId: `T${i}`, entityKind: 'transaction' as const, entityId: a.id })),
  ];
}

async function mapRows() {
  return db.select().from(importExternalIds).where(eq(importExternalIds.tenantId, c.tenantId));
}

describe('import external ids (U-275)', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('import-external-ids-v1');
  });

  it('a second import of the same scope adds nothing; a gone record is replaced; another live record is a conflict', async () => {
    const a = await committedBatch();
    const entries = await entriesFor(a);
    expect(entries).toHaveLength(14);
    const first = await db.transaction((tx) => recordExternalIds(tx, scopeOf(c), a, entries));
    expect(first).toEqual({ added: 14, kept: 0, replaced: 0 });

    // The second import of the same file resolves every id and records the same records: nothing is added,
    // and the rows stay with the batch that made them.
    const resolved = await resolveExternalIds(db, scopeOf(c), entries);
    expect(resolved.size).toBe(14);
    const second = crypto.randomUUID();
    const again = await db.transaction((tx) => recordExternalIds(tx, scopeOf(c), second, entries));
    expect(again).toEqual({ added: 0, kept: 14, replaced: 0 });
    const rows = await mapRows();
    expect(rows).toHaveLength(14);
    expect(rows.every((r) => r.importBatchId === a && r.companyId === c.companyId)).toBe(true);

    // Another scope (another QuickBooks file) is another id space.
    const other = await db.transaction((tx) => recordExternalIds(tx, scopeOf(c, 'qbw-file-2'), second, entries.slice(0, 2)));
    expect(other.added).toBe(2);

    // A key mapped to another live record is refused, and nothing of the call is kept.
    const clash = { ...entries[0]!, entityId: entries[1]!.entityId };
    await expect(db.transaction((tx) => recordExternalIds(tx, scopeOf(c), second, [
      { sourceType: 'Account', sourceId: 'NEW-1', entityKind: 'account', entityId: entries[0]!.entityId }, clash,
    ]))).rejects.toMatchObject({ code: 'IMPORT_EXTERNAL_ID_CONFLICT', details: { sourceType: 'Account', sourceId: entries[0]!.sourceId } });
    expect(await mapRows()).toHaveLength(16);

    // A row whose record is gone reads as absent and is pointed at the new record.
    const ghost = crypto.randomUUID();
    await db.insert(importExternalIds).values({
      tenantId: c.tenantId, companyId: c.companyId, sourceSystem: 'quickbooks_desktop', sourceScope: 'qbw-file-1',
      sourceType: 'Customer', sourceId: 'GONE-1', entityKind: 'contact', entityId: ghost, importBatchId: null,
    });
    expect((await resolveExternalIds(db, scopeOf(c), [{ sourceType: 'Customer', sourceId: 'GONE-1' }])).size).toBe(0);
    const re = await db.transaction((tx) => recordExternalIds(tx, scopeOf(c), second, [
      { sourceType: 'Customer', sourceId: 'GONE-1', entityKind: 'contact', entityId: c.customer },
    ]));
    expect(re).toEqual({ added: 0, kept: 0, replaced: 1 });
    const [fixed] = await db.select().from(importExternalIds).where(eq(importExternalIds.sourceId, 'GONE-1'));
    expect(fixed).toMatchObject({ entityId: c.customer, importBatchId: second });
  });

  it('GET /imports/external-ids lists the company\'s live mappings, filtered and paged; another company sees none', async () => {
    const a = await committedBatch();
    const entries = await entriesFor(a);
    await db.transaction((tx) => recordExternalIds(tx, scopeOf(c), a, entries));
    await db.insert(importExternalIds).values({
      tenantId: c.tenantId, companyId: c.companyId, sourceSystem: 'quickbooks_desktop', sourceScope: 'qbw-file-1',
      sourceType: 'Customer', sourceId: 'GONE-1', entityKind: 'contact', entityId: crypto.randomUUID(),
    });

    const all = await get('/external-ids?sourceSystem=quickbooks_desktop&sourceScope=qbw-file-1&limit=500');
    expect(all.status, JSON.stringify(all.json)).toBe(200);
    expect(all.json['externalIds']).toHaveLength(14); // the gone record's row is not listed
    expect(all.json['nextCursor']).toBeNull();
    expect(all.json['externalIds'][0]).toEqual({
      sourceSystem: 'quickbooks_desktop', sourceScope: 'qbw-file-1', sourceType: 'Account', sourceId: '800000-1',
      entityKind: 'account', entityId: entries[0]!.entityId, importBatchId: a, createdAt: expect.any(String),
    });

    const vendors = await get('/external-ids?sourceType=Vendor');
    expect(vendors.json['externalIds'].map((x: any) => x.entityKind)).toEqual(['contact', 'contact']);
    const one = await get(`/external-ids?sourceType=Txn&sourceId=T3&batchId=${a}`);
    expect(one.json['externalIds']).toHaveLength(1);

    // Paging: the cursor continues after the last row, in (system, scope, type, id) order.
    const p1 = await get('/external-ids?limit=10');
    const p2 = await get(`/external-ids?limit=10&cursor=${encodeURIComponent(p1.json['nextCursor'])}`);
    expect(p1.json['externalIds']).toHaveLength(10);
    expect(p2.json['externalIds']).toHaveLength(4);
    expect(p2.json['nextCursor']).toBeNull();
    const ids = [...p1.json['externalIds'], ...p2.json['externalIds']].map((x: any) => `${x.sourceType}/${x.sourceId}`);
    expect(new Set(ids).size).toBe(14);

    // Company scope: the same tenant's other company sees none of them.
    const other = await h.secondCompany(c);
    const there = await get('/external-ids', other);
    expect(there.status).toBe(200);
    expect(there.json['externalIds']).toEqual([]);
    expect((await get('/external-ids?cursor=@@')).status).toBe(400);
    expect((await get('/external-ids?entityKind=invoice')).status).toBe(400);
  });

  it('a re-extracted package (new hash) of a committed source scope is refused at create, stage and commit', async () => {
    const sdk = (sha: string, sourceScope: string) => post('/batches', {
      sourceSystem: 'quickbooks_desktop', kind: 'qbd_sdk', sessionIds: [], options: { packageSha256: sha, sourceScope },
    });
    const hex = () => crypto.randomBytes(32).toString('hex');
    // U-310: a qbd_sdk batch is created and staged only while the company has no transactions.
    const a = (await sdk(hex(), 'qbw-file-1')).json['batch'].id as string;
    const draft = (await sdk(hex(), 'qbw-file-1')).json['batch'].id as string; // made before A is committed
    const part = { type: 'lists', rows: [{ kind: 'terms', sourceType: 'Terms', sourceId: 'L1', name: 'Net 30', dateDriven: false, active: true }] };
    const sha = crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
    expect((await post(`/batches/${draft}/stage`, { seq: 0, sha256: sha, part })).status).toBe(200);
    const p31 = await committedBatch();
    const [txn] = await db.select({ id: transactions.id }).from(transactions)
      .where(and(eq(transactions.tenantId, c.tenantId), eq(transactions.importBatchId, p31))).limit(1);
    // As the U-276 commit will leave A: committed, with its transactions mapped from the scope.
    await db.update(importBatches).set({ status: 'committed', committedAt: new Date() }).where(eq(importBatches.id, a));
    await db.transaction((tx) => recordExternalIds(tx, scopeOf(c), a, [
      { sourceType: 'Txn', sourceId: 'TXN-1', entityKind: 'transaction', entityId: txn!.id },
    ]));

    const again = await sdk(hex(), 'qbw-file-1');
    expect(again.status).toBe(409);
    expect(again.json['error']).toMatchObject({
      code: 'IMPORT_ALREADY_COMMITTED', details: { batchId: a, sessionId: null, sourceSystem: 'quickbooks_desktop', sourceScope: 'qbw-file-1' },
    });
    const staged = await post(`/batches/${draft}/stage`, { seq: 1, sha256: sha, part });
    expect([staged.status, staged.json['error']?.code]).toEqual([409, 'IMPORT_ALREADY_COMMITTED']);
    const commit = await post(`/batches/${draft}/commit`, {});
    expect([commit.status, commit.json['error']?.code]).toEqual([409, 'IMPORT_ALREADY_COMMITTED']);
    // Another company file is another scope: past the scope check, refused only because the company has
    // transactions (U-310, checked after it).
    const other = await sdk(hex(), 'qbw-file-2');
    expect([other.status, other.json['error']?.code]).toEqual([409, 'IMPORT_COMPANY_NOT_EMPTY']);
    // Once A is undone (its rows go with it), the scope is free: likewise past the scope check.
    await db.update(importBatches).set({ status: 'undone' }).where(eq(importBatches.id, a));
    const freed = await sdk(hex(), 'qbw-file-1');
    expect([freed.status, freed.json['error']?.code]).toEqual([409, 'IMPORT_COMPANY_NOT_EMPTY']);
  });

  it('undo removes the rows the batch wrote and every row naming a record it deletes; other rows stay', async () => {
    const a = await committedBatch();
    const entries = await entriesFor(a);
    await db.transaction((tx) => recordExternalIds(tx, scopeOf(c), a, entries));
    // Another batch's row naming a record batch A created, and one naming a record of its own.
    const b = crypto.randomUUID();
    await db.transaction((tx) => recordExternalIds(tx, scopeOf(c, 'qbw-file-2'), b, [
      { sourceType: 'Vendor', sourceId: 'V-2', entityKind: 'contact', entityId: entries.find((e) => e.entityKind === 'contact')!.entityId },
      { sourceType: 'Customer', sourceId: 'C-2', entityKind: 'contact', entityId: c.customer },
    ]));
    expect(await mapRows()).toHaveLength(16);

    const r = await post(`/batches/${a}/undo`, { backupRef: 'before-undo.clb' });
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    await batchService.__batchJobs.last;
    expect((await batchRow(a)).status).toBe('undone');
    const left = await mapRows();
    expect(left.map((x) => x.sourceId)).toEqual(['C-2']);
    expect((await get('/external-ids')).json['externalIds']).toHaveLength(1);
  });
});
