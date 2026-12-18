// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Schema compatibility for older archives (U-05, B8). Fails closed: an
 * archive table or column the live schema does not have, a retyped column,
 * or a live NOT NULL column without default that the archive lacks is an
 * error unless one of the versioned allowlists below covers it.
 *
 * Migration policy note: a non-additive migration (marker
 * `-- migration-policy: non-additive-exception` or an `allow-non-additive_`
 * file name) newer than the E5 baseline must add its DROPPED_TABLES /
 * DROPPED_COLUMNS / TYPE_CHANGES (plan.ts, with changedIn) / BACKFILL / RELAXED_COLUMNS / WIDENED_CHECKS /
 * DROPPED_INDEXES entry; archive-reader.test.ts checks this against the migrations journal.
 *
 * Import-time data steps (U-283, P32 review M7): an upgrade step that writes
 * company data on import (a backfill like SALES_TAX_BACKFILL_SCHEMA_VERSION's,
 * a re-walk, a new default row) runs in import.service.ts after verification
 * and MUST be wrapped in `trackBackfill('<name>')` there. The verification
 * totals are strict on every restore: counts are taken before these steps and
 * money after them, so an untracked step that moves money fails every older
 * archive with ARCHIVE_TOTALS_MISMATCH instead of a named TOTALS_DIFFER
 * warning. A step that cannot move money goes on the allowlist, with its
 * reason, in import-steps-tracked.test.ts, which fails otherwise.
 */

import { ArchiveError } from './errors.js';
import { TYPE_CHANGES, isAllowedWidening, type PortabilityPlan, type TablePlan } from './plan.js';
import { ARCHIVE_TOO_NEW_MESSAGE, type ManifestTable } from './format.js';

/** Schema version (applied migration count) at which E5 landed (0218 included); older non-additive migrations need no entry. */
export const COMPAT_BASELINE_SCHEMA_VERSION = 219;

/** Schema version after 0252 (sales tax, U-147): an older archive gets 0252's backfill (sales_tax_backfill_company) on import. */
export const SALES_TAX_BACKFILL_SCHEMA_VERSION = 253;

/** Schema version after 0253 (U-152): an older archive gets the Unapplied receipts account and the sales_tax permission grants on import. */
export const SALES_TAX_LIABILITY_SCHEMA_VERSION = 254;

/** Schema version after 0261 (sale positions on stock rows, U-157): an older archive's import re-walk is an upgrade step (U-283). */
export const INVENTORY_POSITION_SCHEMA_VERSION = 262;
/**
 * Schema version after 0301: an older archive's percentage splits (conditional
 * rules, staged feed items) within the old 0.01 tolerance get the migration's
 * normalization (percent_splits_normalize_tenant) on import, so they post.
 */
export const PERCENT_SPLITS_NORMALIZE_SCHEMA_VERSION = 302;

/** Archive tables that no longer exist live: skipped with a warning when the archive predates `droppedIn`. */
export const DROPPED_TABLES: Record<string, { droppedIn: number }> = {};

/** `table.column` dropped by migration `droppedIn` (schema version after it). */
export const DROPPED_COLUMNS: Record<string, { droppedIn: number }> = {};

/**
 * `table.column` -> SQL expression (over the inserted row alias `r`) that
 * mirrors the migration's own backfill for a NOT NULL column without a
 * default that older archives lack.
 */
export const BACKFILL: Record<string, { addedIn: number; expression: string }> = {};

/**
 * `table.column` whose NOT NULL was dropped by migration `relaxedIn` (schema
 * version after it). An older archive always carries a value, so nothing is
 * done on import; the entry records the non-additive step for the policy.
 * 0225 (templates, U-62): a schedule of a template made without posting has
 * no source transaction. A schedule imported from an archive older than
 * 0225 has no template_id; the runner adopts it on first use
 * (templates.service adoptOrphanSchedules), as 0225 did.
 */
export const RELAXED_COLUMNS: Record<string, { relaxedIn: number }> = {
  'recurring_schedules.template_transaction_id': { relaxedIn: 226 },
  // 0281 (U-251): a payroll import may discard its stored upload on post.
  'payroll_import_sessions.file_path': { relaxedIn: 282 },
};

/**
 * `table.constraint` CHECK widened by migration `widenedIn` (schema version
 * after it): a strict superset of the old values, replaced by drop and
 * re-add. Every row of an older archive satisfies it, so nothing is done on
 * import; the entry records the non-additive step for the policy. The other
 * way round is refused before any row is read: an archive newer than the
 * live schema (it may hold the new values) is ARCHIVE_TOO_NEW.
 * 0235 (U-94): document_drafts.kind takes 'statement' (vendor statement).
 * 0238 (U-101): a bill payment application may carry no cash when its
 * early-payment discount is positive (amount >= 0 AND amount + discount > 0).
 * 0258 (U-39b): items.item_type takes 'inventory_part'.
 * 0307 (U-339): items.item_type takes 'group'.
 * A constraint widened more than once lists every widening, oldest first.
 */
export const WIDENED_CHECKS: Record<string, ReadonlyArray<{ widenedIn: number }>> = {
  'document_drafts.document_drafts_kind_ck': [{ widenedIn: 236 }],
  'bill_payment_applications.chk_bpa_amount_positive': [{ widenedIn: 239 }],
  'items.items_item_type_ck': [{ widenedIn: 259 }, { widenedIn: 308 }],
  // U-118 / U-119 (0276): report_definitions.kind adds 'builder'.
  'report_definitions.report_definitions_kind_check': [{ widenedIn: 277 }],
  // U-297 (0292): users.user_type adds 'agent' (an AI connection).
  'users.users_user_type_check': [{ widenedIn: 293 }],
  // U-274 (0297): import_batches.kind adds 'qbd_sdk'.
  'import_batches.import_batches_kind_chk': [{ widenedIn: 298 }],
};

/**
 * `table.index` dropped by migration `droppedIn` (schema version after it)
 * and not rebuilt under the same name. An index holds no data of its own,
 * so nothing is done on import; the entry records the non-additive step
 * for the policy.
 * 0262 (U-163): idx_bfi_provider_txn (tenant_id, provider_transaction_id,
 * unique) gave way to uq_bfi_connection_provider_txn and
 * idx_bfi_tenant_provider_txn.
 */
export const DROPPED_INDEXES: Record<string, { droppedIn: number }> = {
  'bank_feed_items.idx_bfi_provider_txn': { droppedIn: 263 },
};

export interface TableCompat {
  table: string;
  /** Archive columns inserted (archive ∩ live, minus omit-pk/generated). */
  insertColumns: string[];
  /** Archive columns skipped (dropped live). */
  skippedColumns: string[];
  /** Live columns backfilled by expression. */
  backfill: Array<{ column: string; expression: string }>;
  /** Live columns absent from the archive that take their default. */
  defaulted: string[];
  /** Archive column -> live type when the pair is an allowed widening. */
  widened: Array<{ column: string; from: string; to: string }>;
}

export interface CompatResult {
  tables: TableCompat[];
  /** Archive tables skipped entirely (dropped live). */
  skippedTables: string[];
  warnings: string[];
}

function sameType(a: string, b: string): boolean {
  return a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
}

/**
 * Compares the archive's tables with the live plan. `archiveSchemaVersion`
 * is the archive manifest's schema.version; `liveSchemaVersion` the applied
 * migration count.
 */
export function checkSchemaCompatibility(
  manifestTables: ManifestTable[],
  plan: PortabilityPlan,
  archiveSchemaVersion: number,
  liveSchemaVersion: number,
): CompatResult {
  if (archiveSchemaVersion > liveSchemaVersion) {
    throw new ArchiveError('ARCHIVE_TOO_NEW', ARCHIVE_TOO_NEW_MESSAGE, {
      archiveSchemaVersion, liveSchemaVersion,
    });
  }
  const result: CompatResult = { tables: [], skippedTables: [], warnings: [] };
  for (const mt of manifestTables) {
    const live: TablePlan | undefined = plan.byName.get(mt.name);
    if (!live) {
      const dropped = DROPPED_TABLES[mt.name];
      if (dropped && dropped.droppedIn > archiveSchemaVersion && dropped.droppedIn <= liveSchemaVersion) {
        result.skippedTables.push(mt.name);
        result.warnings.push(`TABLE_DROPPED:${mt.name}`);
        continue;
      }
      throw new ArchiveError('ARCHIVE_TABLE_UNKNOWN', `The archive holds a table this version does not have: ${mt.name}.`, { table: mt.name });
    }
    // The pk shape and bucket drive id remapping, file rewriting and scope
    // on import; an archive may not redefine them (H2).
    if (mt.pk !== live.pk) {
      throw new ArchiveError('ARCHIVE_CORRUPT', `The archive is damaged (${mt.name}: pk shape ${mt.pk} differs from ${live.pk}).`, { table: mt.name });
    }
    if (mt.bucket !== live.bucket) {
      throw new ArchiveError('ARCHIVE_CORRUPT', `The archive is damaged (${mt.name}: bucket ${mt.bucket} differs from ${live.bucket}).`, { table: mt.name });
    }
    const liveCols = new Map(live.columns.map((c) => [c.name, c]));
    const tc: TableCompat = { table: mt.name, insertColumns: [], skippedColumns: [], backfill: [], defaulted: [], widened: [] };
    const archiveCols = new Set<string>();
    for (const [name, type] of mt.columns) {
      archiveCols.add(name);
      const lc = liveCols.get(name);
      const k = `${mt.name}.${name}`;
      if (!lc) {
        const dropped = DROPPED_COLUMNS[k];
        if (dropped && dropped.droppedIn > archiveSchemaVersion && dropped.droppedIn <= liveSchemaVersion) {
          tc.skippedColumns.push(name);
          result.warnings.push(`COLUMN_DROPPED:${k}`);
          continue;
        }
        throw new ArchiveError('ARCHIVE_COLUMN_UNKNOWN', `The archive holds a column this version does not have: ${k}.`, { table: mt.name, column: name });
      }
      if (!sameType(type, lc.type)) {
        const change = TYPE_CHANGES[k];
        if (change && sameType(change.from, type) && sameType(change.to, lc.type) && isAllowedWidening(change.from, change.to)) {
          tc.widened.push({ column: name, from: type, to: lc.type });
        } else {
          throw new ArchiveError('ARCHIVE_COLUMN_TYPE_CHANGED', `A column changed type since the archive was made: ${k}.`, {
            table: mt.name, column: name, archiveType: type, liveType: lc.type,
          });
        }
      }
      if (live.pk === 'omit-pk' && name === live.pkColumn) continue;
      tc.insertColumns.push(name);
    }
    for (const lc of live.columns) {
      if (archiveCols.has(lc.name)) continue;
      const k = `${mt.name}.${lc.name}`;
      if (live.pk === 'omit-pk' && lc.name === live.pkColumn) continue;
      if (!lc.nullable && !lc.hasDefault) {
        const bf = BACKFILL[k];
        if (!bf) {
          throw new ArchiveError('ARCHIVE_COLUMN_MISSING', `This version needs a value the archive does not carry: ${k}.`, { table: mt.name, column: lc.name });
        }
        tc.backfill.push({ column: lc.name, expression: bf.expression });
      } else {
        tc.defaulted.push(lc.name);
      }
    }
    result.tables.push(tc);
  }
  return result;
}
