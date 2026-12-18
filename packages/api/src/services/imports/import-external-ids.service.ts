// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The external ID map of imports (U-275, import-external-ids-v1; migration
 * 0298). An import that reads stable ids from its source (QuickBooks Desktop
 * ListID and TxnID through the SDK) records, per company, source system,
 * source scope (the source file), source type and source id, the record it
 * created or matched. A second import of the same scope resolves those ids
 * first and adds nothing for them.
 *
 * - recordExternalIds(tx, scope, batchId, entries) runs in the batch commit
 *   transaction: a new key is inserted with the batch; a key already mapped
 *   to the same record is kept as it is (not re-stamped, so the first batch's
 *   undo still owns it); a key whose record is gone (no foreign key: the
 *   entity is polymorphic) is pointed at the new record and stamped with the
 *   batch; a key mapped to another live record is 409
 *   IMPORT_EXTERNAL_ID_CONFLICT (the caller resolves before it creates).
 * - resolveExternalIds / listExternalIds answer live mappings only: a row
 *   whose record no longer exists in the tenant reads as absent.
 * - Undo (import-undo.service.ts) deletes the rows the batch wrote and every
 *   row naming a record the undo deletes.
 *
 * Every query is bound to the tenant AND the company of the request.
 */

import { and, eq, sql } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../../db/index.js';
import { importExternalIds } from '../../db/schema/index.js';
import { AppError } from '../../utils/errors.js';

export const EXTERNAL_ENTITY_KINDS = ['account', 'contact', 'item', 'tag', 'tag_group', 'transaction'] as const;
export type ExternalEntityKind = typeof EXTERNAL_ENTITY_KINDS[number];

/** entity_kind -> the table its entity_id names. */
export const EXTERNAL_ENTITY_TABLES: Record<ExternalEntityKind, string> = {
  account: 'accounts', contact: 'contacts', item: 'items', tag: 'tags', tag_group: 'tag_groups', transaction: 'transactions',
};

export interface ExternalIdScope {
  tenantId: string;
  companyId: string;
  sourceSystem: string;
  /** The source file or company the ids belong to ('' when the source has one id space). */
  sourceScope: string;
}

export interface ExternalIdKey { sourceType: string; sourceId: string }
export interface ExternalIdEntry extends ExternalIdKey { entityKind: ExternalEntityKind; entityId: string }

export interface ExternalIdRow extends ExternalIdEntry {
  sourceSystem: string;
  sourceScope: string;
  importBatchId: string | null;
  createdAt: string;
}

/** The SQL truth of "the mapped record still exists in the tenant" for alias `m`. */
const LIVE = sql.raw(`(CASE m.entity_kind ${Object.entries(EXTERNAL_ENTITY_TABLES).map(([k, t]) =>
  `WHEN '${k}' THEN EXISTS (SELECT 1 FROM ${t} x WHERE x.id = m.entity_id AND x.tenant_id = m.tenant_id)`).join(' ')} ELSE false END)`);

const keyOf = (k: ExternalIdKey) => `${k.sourceType}\u0000${k.sourceId}`;

const MAX_KEYS = 1000;

interface RawRow {
  id: string; source_system: string; source_scope: string; source_type: string; source_id: string;
  entity_kind: ExternalEntityKind; entity_id: string; import_batch_id: string | null; created_at: string; live: boolean;
}

async function readKeys(ex: DbOrTx, scope: ExternalIdScope, keys: ExternalIdKey[], forUpdate = false): Promise<RawRow[]> {
  if (keys.length === 0) return [];
  const values = sql.join(keys.map((k) => sql`(${k.sourceType}::text, ${k.sourceId}::text)`), sql`, `);
  const r = await ex.execute(sql`
    SELECT m.id::text AS id, m.source_system, m.source_scope, m.source_type, m.source_id, m.entity_kind,
      m.entity_id::text AS entity_id, m.import_batch_id::text AS import_batch_id, m.created_at::text AS created_at, ${LIVE} AS live
    FROM import_external_ids m
    JOIN (VALUES ${values}) AS k(t, i) ON k.t = m.source_type AND k.i = m.source_id
    WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId}
      AND m.source_system = ${scope.sourceSystem} AND m.source_scope = ${scope.sourceScope}
    ${forUpdate ? sql`FOR UPDATE OF m` : sql``}`);
  return r.rows as unknown as RawRow[];
}

function toRow(r: RawRow): ExternalIdRow {
  return {
    sourceSystem: r.source_system, sourceScope: r.source_scope, sourceType: r.source_type, sourceId: r.source_id,
    entityKind: r.entity_kind, entityId: r.entity_id, importBatchId: r.import_batch_id, createdAt: new Date(r.created_at).toISOString(),
  };
}

/** Live mappings of `keys` (at most 1,000), by `${sourceType}\0${sourceId}`. */
export async function resolveExternalIds(ex: DbOrTx, scope: ExternalIdScope, keys: ExternalIdKey[]): Promise<Map<string, ExternalIdRow>> {
  if (keys.length > MAX_KEYS) throw AppError.badRequest(`At most ${MAX_KEYS} keys per lookup.`, 'IMPORT_EXTERNAL_ID_LIMIT');
  const out = new Map<string, ExternalIdRow>();
  for (const r of await readKeys(ex, scope, keys)) if (r.live) out.set(keyOf({ sourceType: r.source_type, sourceId: r.source_id }), toRow(r));
  return out;
}

/**
 * U-317 (import-external-ids-v2): every live mapping of the scope to a list record (account, contact, item, tag,
 * tag group), by `${sourceType}\0${sourceId}`. A later import of the same scope reuses these records before it
 * matches by number or name; a mapping whose record is gone reads as absent (name matching then).
 */
export async function liveListExternalIds(ex: DbOrTx, scope: ExternalIdScope): Promise<Map<string, { entityKind: ExternalEntityKind; entityId: string }>> {
  const r = await ex.execute(sql`
    SELECT m.source_type, m.source_id, m.entity_kind, m.entity_id::text AS entity_id
    FROM import_external_ids m
    WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId}
      AND m.source_system = ${scope.sourceSystem} AND m.source_scope = ${scope.sourceScope}
      AND m.entity_kind IN ('account', 'contact', 'item', 'tag', 'tag_group') AND ${LIVE}`);
  const out = new Map<string, { entityKind: ExternalEntityKind; entityId: string }>();
  for (const x of r.rows as Array<{ source_type: string; source_id: string; entity_kind: ExternalEntityKind; entity_id: string }>) {
    out.set(keyOf({ sourceType: x.source_type, sourceId: x.source_id }), { entityKind: x.entity_kind, entityId: x.entity_id });
  }
  return out;
}

export interface RecordResult {
  /** New keys inserted with the batch. */
  added: number;
  /** Keys already mapped to the same record (unchanged). */
  kept: number;
  /** Keys whose record was gone, pointed at the new record and stamped with the batch. */
  replaced: number;
}

/**
 * Records the batch's external ids, in the batch transaction (see the module
 * comment). Entries with the same key twice in one call must name the same
 * record. 409 IMPORT_EXTERNAL_ID_CONFLICT {sourceType, sourceId, entityKind,
 * entityId (the mapped one)} for a key mapped to another live record.
 */
export async function recordExternalIds(tx: Tx, scope: ExternalIdScope, batchId: string | null, entries: ExternalIdEntry[]): Promise<RecordResult> {
  const result: RecordResult = { added: 0, kept: 0, replaced: 0 };
  const wanted = new Map<string, ExternalIdEntry>();
  for (const e of entries) {
    if (!EXTERNAL_ENTITY_KINDS.includes(e.entityKind)) throw AppError.badRequest(`Unknown entity kind "${e.entityKind}".`, 'IMPORT_EXTERNAL_ID_KIND');
    const k = keyOf(e);
    const prev = wanted.get(k);
    if (prev && (prev.entityId !== e.entityId || prev.entityKind !== e.entityKind)) {
      throw AppError.conflict('One source id names two records in this import.', 'IMPORT_EXTERNAL_ID_CONFLICT', {
        sourceType: e.sourceType, sourceId: e.sourceId,
      });
    }
    wanted.set(k, e);
  }
  const all = [...wanted.values()];
  for (let i = 0; i < all.length; i += MAX_KEYS) {
    const chunk = all.slice(i, i + MAX_KEYS);
    const held = new Map((await readKeys(tx, scope, chunk, true)).map((r) => [keyOf({ sourceType: r.source_type, sourceId: r.source_id }), r]));
    const fresh: ExternalIdEntry[] = [];
    for (const e of chunk) {
      const h = held.get(keyOf(e));
      if (!h) { fresh.push(e); continue; }
      if (h.entity_id === e.entityId && h.entity_kind === e.entityKind) { result.kept++; continue; }
      if (h.live) {
        throw AppError.conflict('This source id is already mapped to another record.', 'IMPORT_EXTERNAL_ID_CONFLICT', {
          sourceType: e.sourceType, sourceId: e.sourceId, entityKind: h.entity_kind, entityId: h.entity_id,
        });
      }
      await tx.update(importExternalIds).set({ entityKind: e.entityKind, entityId: e.entityId, importBatchId: batchId })
        .where(and(eq(importExternalIds.id, h.id), eq(importExternalIds.tenantId, scope.tenantId)));
      result.replaced++;
    }
    if (fresh.length > 0) {
      const inserted = await tx.insert(importExternalIds).values(fresh.map((e) => ({
        tenantId: scope.tenantId, companyId: scope.companyId, sourceSystem: scope.sourceSystem, sourceScope: scope.sourceScope,
        sourceType: e.sourceType, sourceId: e.sourceId, entityKind: e.entityKind, entityId: e.entityId, importBatchId: batchId,
      }))).onConflictDoNothing().returning({ id: importExternalIds.id });
      // A key another transaction inserted meanwhile (the company import lock normally prevents it).
      if (inserted.length !== fresh.length) {
        throw AppError.conflict('Another import recorded these source ids at the same time.', 'IMPORT_BUSY');
      }
      result.added += inserted.length;
    }
  }
  return result;
}

export interface ListExternalIdsQuery {
  sourceSystem?: string;
  sourceScope?: string;
  sourceType?: string;
  sourceId?: string;
  entityKind?: ExternalEntityKind;
  batchId?: string;
  limit: number;
  cursor?: string;
}

function encodeCursor(r: RawRow): string {
  return Buffer.from(JSON.stringify([r.source_system, r.source_scope, r.source_type, r.source_id]), 'utf8').toString('base64url');
}

function decodeCursor(c: string): [string, string, string, string] {
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && v.length === 4 && v.every((x) => typeof x === 'string')) return v as [string, string, string, string];
  } catch { /* fall through */ }
  throw AppError.badRequest('Invalid cursor.', 'INVALID_CURSOR');
}

/** GET /imports/external-ids: the company's live mappings, filtered, by (system, scope, type, id), paged. */
export async function listExternalIds(ex: DbOrTx, tenantId: string, companyId: string, q: ListExternalIdsQuery): Promise<{
  externalIds: ExternalIdRow[]; nextCursor: string | null;
}> {
  const after = q.cursor ? decodeCursor(q.cursor) : null;
  const r = await ex.execute(sql`
    SELECT m.id::text AS id, m.source_system, m.source_scope, m.source_type, m.source_id, m.entity_kind,
      m.entity_id::text AS entity_id, m.import_batch_id::text AS import_batch_id, m.created_at::text AS created_at, true AS live
    FROM import_external_ids m
    WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND ${LIVE}
      ${q.sourceSystem !== undefined ? sql`AND m.source_system = ${q.sourceSystem}` : sql``}
      ${q.sourceScope !== undefined ? sql`AND m.source_scope = ${q.sourceScope}` : sql``}
      ${q.sourceType !== undefined ? sql`AND m.source_type = ${q.sourceType}` : sql``}
      ${q.sourceId !== undefined ? sql`AND m.source_id = ${q.sourceId}` : sql``}
      ${q.entityKind !== undefined ? sql`AND m.entity_kind = ${q.entityKind}` : sql``}
      ${q.batchId !== undefined ? sql`AND m.import_batch_id = ${q.batchId}::uuid` : sql``}
      ${after ? sql`AND (m.source_system, m.source_scope, m.source_type, m.source_id) > (${after[0]}, ${after[1]}, ${after[2]}, ${after[3]})` : sql``}
    ORDER BY m.source_system, m.source_scope, m.source_type, m.source_id
    LIMIT ${q.limit + 1}`);
  const rows = r.rows as unknown as RawRow[];
  const page = rows.slice(0, q.limit);
  return { externalIds: page.map(toRow), nextCursor: rows.length > q.limit ? encodeCursor(page[page.length - 1]!) : null };
}

/**
 * U-275 (plan review finding 12b): a re-extracted source file has a new
 * package hash, so the row-hash refusal can not see it. 409
 * IMPORT_ALREADY_COMMITTED {batchId, sessionId null, committedAt,
 * sourceSystem, sourceScope} when a committed batch (other than
 * `exceptBatchId`) of the company holds live transactions mapped from the same
 * source scope; an undo of that batch frees it.
 */
export async function assertScopeNotCommitted(
  ex: DbOrTx, tenantId: string, companyId: string, sourceSystem: string, sourceScope: string, exceptBatchId?: string,
): Promise<void> {
  const r = await ex.execute(sql`
    SELECT b.id::text AS batch_id, b.committed_at::text AS committed_at
    FROM import_external_ids m
    JOIN import_batches b ON b.id = m.import_batch_id AND b.tenant_id = m.tenant_id AND b.company_id = m.company_id
    WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND m.source_system = ${sourceSystem}
      AND m.source_scope = ${sourceScope} AND m.entity_kind = 'transaction' AND b.status = 'committed'
      ${exceptBatchId ? sql`AND b.id <> ${exceptBatchId}::uuid` : sql``} AND ${LIVE}
    LIMIT 1`);
  const hit = (r.rows as Array<{ batch_id: string; committed_at: string | null }>)[0];
  if (hit) {
    throw AppError.conflict(
      'Transactions from this source file were already imported into this company. Undo that import first to bring it in again.',
      'IMPORT_ALREADY_COMMITTED',
      {
        batchId: hit.batch_id, sessionId: null, committedAt: hit.committed_at ? new Date(hit.committed_at).toISOString() : null,
        sourceSystem, sourceScope,
      },
    );
  }
}

/**
 * Undo (U-275): the map rows to delete with a batch: those it wrote, and
 * those of any batch that name a record the undo deletes.
 */
export async function externalIdRowsForUndo(ex: DbOrTx, tenantId: string, batchId: string, deletedEntityIds: string[]): Promise<string[]> {
  const r = await ex.execute(sql`
    SELECT id::text AS id FROM import_external_ids
    WHERE tenant_id = ${tenantId}
      AND (import_batch_id = ${batchId}::uuid OR entity_id = ANY(${`{${deletedEntityIds.join(',')}}`}::uuid[]))
    ORDER BY id`);
  return (r.rows as Array<{ id: string }>).map((x) => x.id);
}
