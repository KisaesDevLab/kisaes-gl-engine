// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Bulk Import batches (U-261, U-263; ClientLedger P31 E1).
 *
 * A batch groups upload sessions and commits them in ONE database
 * transaction, run in the background:
 *
 *   draft | failed --commit--> committing --job--> committed | failed
 *
 * The commit request claims the batch (status committing) in its own
 * committed transaction, so a poll sees it running and a crash leaves a
 * state the engine start settles (recoverInterruptedBatches). The job then
 * runs under a transaction-scoped advisory lock per company
 * (pg_try_advisory_xact_lock): a second import of the company while one runs
 * is 409 IMPORT_BUSY. The job ends committed, or failed with
 * error {code, message, rowNumber?, sessionId?} and nothing posted (its
 * transaction rolled back). A failed batch can be committed again.
 *
 * Every row the job creates is stamped with import_batch_id; what it changes
 * on existing rows is kept in prior_values.
 *
 * The job runs in this process (setImmediate), as the bank import
 * post-processing does: it needs no queue, so it works the same on the
 * desktop and on the server appliance, and a closing-date password never
 * enters a queue payload. Progress lives in memory while the job runs (its
 * writes are invisible to pollers until the commit).
 */

import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import { db, type DbOrTx, type Tx } from '../../db/index.js';
import { importBatches, importSessions, importRows, transactions, companies, accounts } from '../../db/schema/index.js';
import { importStagedRowSchemas, type ImportCommitResult } from '@kis-books/shared';
import { AppError } from '../../utils/errors.js';
import { isRetryable } from '../../utils/deadlock.js';
import { claimAndRecord } from '../idempotency.service.js';
import { runWithoutIdempotency } from '../idempotency-context.js';
import { runWithLockContext, clearLockContextSecrets } from '../lock-context.js';
import { checkLockDate, type LockDateContext, type LockOverride } from '../ledger.service.js';
import { auditLog, auditLogMany } from '../../middleware/audit.js';
import { errorSummaryForLog } from '../../utils/log-safe.js';
import {
  loadCreatedSets, findUndoBlockers, deleteBatchRows, beforeImages, takeCommitStamps, type CommitStamps, type UndoBlocker, type DeadLinks,
} from './import-undo.service.js';
import { runAsImportJob, setStaleImportSettler, holdImportFenceExclusive } from './import-fence.js';
import { IMPORT_STAGE_PART_MAX_BYTES } from '../../middleware/import-stage-body.js';
import { assertScopeNotCommitted } from './import-external-ids.service.js';
import { commitHistoricalPackage, packageFacts, assertTxnCap, checkPackageRows, latestToday } from './import-historical.service.js';
import {
  sortSessionsForCommit, commitSessionInBatch, assertNotAlreadyCommitted, assertNoCommittedOverlap,
  toSessionDto, newBatchShared, batchSharedResult, loadParsedRows, assertValuationNotNeeded, type BatchPriorValues,
  canonicalJson, QBD_SDK_PACKAGE_KIND, JOURNAL_SESSION_KINDS,
} from './imports.service.js';

export type BatchKind = 'conversion' | 'single' | 'transactions' | 'qbd_sdk';
export type BatchStatus = 'draft' | 'committing' | 'committed' | 'failed' | 'undoing' | 'undone';

export interface BatchOptions {
  /** 1-12; only in a company with no transactions (else 409 IMPORT_FISCAL_YEAR_LOCKED). Undo restores it. */
  fiscalYearStartMonth?: number;
  /**
   * U-266: journal rows dated before this are not posted (counted in the
   * journal result's skippedBeforeHistory and in dateCheck.historySkipped).
   */
  historyFrom?: string;
  /**
   * U-266: the conversion date. Reference trial balances, open-item reports and
   * the inventory valuation must be dated it (422 IMPORT_DATE_MISMATCH); journal
   * rows after it are refused (422 IMPORT_JOURNAL_AFTER_CONVERSION).
   */
  conversionDate?: string;
  /** Refuse the commit unless the company has no transactions (409 IMPORT_COMPANY_NOT_EMPTY). */
  requireEmptyCompany?: boolean;
  /** Source account key -> account id (E2b). */
  accountMap?: Record<string, string>;
  /** Source class name -> {group?, tag} (E2b). */
  classMap?: Record<string, { group?: string; tag: string }>;
  /** U-274: kind qbd_sdk only, required: the package's SHA-256 (the package session's row_hash). */
  packageSha256?: string;
  /** U-275: kind qbd_sdk only, required: the source scope of its external ids (the QuickBooks company file). */
  sourceScope?: string;
  /** imports-cutoff-v1: kind qbd_sdk only: history from this fiscal year start; the tie-out starts at cutoff - 1. */
  cutoffDate?: string;
  /** U-315: kind qbd_sdk only: the digest version of its digest controls (absent = 1). U-331: 3 also posts the purchase-line name rule. */
  digestVersion?: 1 | 2 | 3;
  /** U-332: kind qbd_sdk only, no cutoffDate: the package's inventory_movement controls become the stock history. */
  inventoryHistory?: boolean;
  /** U-333: kind qbd_sdk only: the tie-out's cash_pl check gates verify (not with cutoffDate). */
  cashBasisCheck?: boolean;
  /** U-351: cash rows of a transactions file that match an entry already in the books are not posted (result skippedRows). */
  skipDuplicates?: boolean;
}

/** YYYY-MM-DD plus n days. */
function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/**
 * imports-cutoff-v1: a qbd_sdk batch's cutoffDate is a fiscal year start (day 1 of the fiscal year start month: the
 * batch's fiscalYearStartMonth, else the company's); 422 IMPORT_CUTOFF_NOT_FY_START {cutoffDate, fiscalYearStartMonth}.
 * With the package's last date, it is not after it less a day (the opening entries are dated cutoff - 1): 422
 * IMPORT_CUTOFF_AFTER_LAST {cutoffDate, lastDate}.
 */
async function assertCutoff(ex: DbOrTx, tenantId: string, companyId: string, options: BatchOptions, lastDate?: string | null): Promise<void> {
  const cutoff = options.cutoffDate;
  if (!cutoff) return;
  let month = options.fiscalYearStartMonth;
  if (month === undefined) {
    const [co] = await ex.select({ m: companies.fiscalYearStartMonth }).from(companies)
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
    month = co?.m ?? 1;
  }
  if (Number(cutoff.slice(5, 7)) !== month || cutoff.slice(8, 10) !== '01') {
    throw AppError.unprocessableEntity('The history cutoff must be the first day of a fiscal year.', 'IMPORT_CUTOFF_NOT_FY_START',
      { field: 'options.cutoffDate', cutoffDate: cutoff, fiscalYearStartMonth: month });
  }
  if (lastDate && lastDate < addDays(cutoff, -1)) {
    throw AppError.unprocessableEntity('The package ends before its history cutoff.', 'IMPORT_CUTOFF_AFTER_LAST',
      { field: 'options.cutoffDate', cutoffDate: cutoff, lastDate });
  }
}

/**
 * U-275 (plan review finding 12b): a qbd_sdk batch is refused while a committed
 * batch of the company holds live transactions mapped from its source scope,
 * whatever its package hash (409 IMPORT_ALREADY_COMMITTED with sourceScope).
 */
async function assertBatchScopeFree(ex: DbOrTx, b: { tenantId: string; companyId: string; id?: string; sourceSystem: string; options: unknown }): Promise<void> {
  const scope = ((b.options as BatchOptions | null) ?? {}).sourceScope;
  if (!scope) return;
  await assertScopeNotCommitted(ex, b.tenantId, b.companyId, b.sourceSystem, scope, b.id);
}

/** P35.1 review E-M2: the stored code of a commit or undo rolled back by a deadlock or lock timeout (retryable). */
export const IMPORT_RETRY = 'IMPORT_RETRY';

export interface BatchError {
  code: string;
  message: string;
  status?: number;
  rowNumber?: number;
  /** U-268: the column at fault (IMPORT_UNKNOWN_REF), when one cell is to blame. */
  field?: string;
  sessionId?: string;
  details?: Record<string, unknown>;
}

export interface BatchProgress { step: string; done: number; total: number }

type BatchRow = typeof importBatches.$inferSelect;
type SessionRow = typeof importSessions.$inferSelect;

// ── Progress (in memory while a job runs) ─────────────────────────

const progressByBatch = new Map<string, BatchProgress>();

function setProgress(batchId: string, step: string, done: number, total: number): void {
  progressByBatch.set(batchId, { step, done, total });
}

// ── DTOs ──────────────────────────────────────────────────────────

function sessionSummary(s: SessionRow) {
  const dto = toSessionDto(s as never);
  return {
    id: dto.id, kind: dto.kind, sourceSystem: dto.sourceSystem, role: dto.role, status: dto.status,
    originalFilename: dto.originalFilename, rowCount: dto.rowCount, errorCount: dto.errorCount,
    reportDate: dto.reportDate, dateFrom: dto.dateFrom, dateTo: dto.dateTo,
    commitResult: dto.commitResult, committedAt: dto.committedAt,
  };
}

/**
 * U-267: the part of a stored tie-out the batch DTO shows; the row lists stay
 * out of GET and the list (S8): POST .../tieout answers them.
 */
export function tieoutSummary(stored: unknown): Record<string, unknown> | null {
  if (!stored || typeof stored !== 'object') return null;
  const t = stored as Record<string, unknown>;
  const len = (k: string) => (Array.isArray(t[k]) ? (t[k] as unknown[]).length : 0);
  if (t['version'] === 2) {
    // U-309 (imports-tieout-v2): per check its status and count; the difference lists stay out of GET.
    const checks = Array.isArray(t['checks']) ? (t['checks'] as Array<Record<string, unknown>>) : [];
    return {
      version: 2, asOf: t['asOf'] ?? null, computedAt: t['computedAt'] ?? null, books: t['books'] ?? null,
      controlDates: t['controlDates'] ?? [], differenceCount: t['differenceCount'] ?? null, missingCount: t['missingCount'] ?? null,
      allZero: t['allZero'] === true, verifiedAt: t['verifiedAt'] ?? null,
      checks: checks.map((c) => ({ check: c['check'], required: c['required'], status: c['status'], differenceCount: c['differenceCount'] })),
    };
  }
  return {
    asOf: t['asOf'] ?? null, computedAt: t['computedAt'] ?? null, books: t['books'] ?? null,
    referenceTrialBalance: t['referenceTrialBalance'] ?? null, balanceRows: t['balanceRows'] ?? [], totals: t['totals'] ?? null,
    differenceCount: t['differenceCount'] ?? null, allZero: t['allZero'] === true, verifiedAt: t['verifiedAt'] ?? null,
    counts: { accounts: len('accounts'), arItems: len('arItems'), apItems: len('apItems'), inventoryItems: len('inventoryItems') },
  };
}

export function toBatchDto(b: BatchRow, sessions: SessionRow[], dateCheck?: BatchDateCheck | null) {
  return {
    // U-266: on create and GET of one batch (not in the list).
    ...(dateCheck ? { dateCheck } : {}),
    id: b.id,
    companyId: b.companyId,
    sourceSystem: b.sourceSystem,
    kind: b.kind as BatchKind,
    status: b.status as BatchStatus,
    options: (b.options as BatchOptions | null) ?? {},
    result: (b.result as Record<string, unknown> | null) ?? null,
    error: (b.error as BatchError | null) ?? null,
    backupRef: b.backupRef,
    companyWasEmpty: b.companyWasEmpty,
    conversionDate: b.conversionDate,
    historyFrom: b.historyFrom,
    tieout: tieoutSummary(b.tieout),
    spotCheck: b.spotCheck ?? null,
    verifiedAt: b.verifiedAt ? b.verifiedAt.toISOString() : null,
    verifiedBy: b.verifiedBy,
    createdBy: b.createdBy,
    createdAt: b.createdAt.toISOString(),
    updatedAt: b.updatedAt.toISOString(),
    committedBy: b.committedBy,
    committedAt: b.committedAt ? b.committedAt.toISOString() : null,
    undoneBy: b.undoneBy,
    undoneAt: b.undoneAt ? b.undoneAt.toISOString() : null,
    sessions: sortSessionsForCommit(sessions).map(sessionSummary),
  };
}

export type BatchDto = ReturnType<typeof toBatchDto>;

// ── Helpers ───────────────────────────────────────────────────────

/** True when the company has no transactions at all (any status). */
export async function isCompanyEmpty(ex: DbOrTx, tenantId: string, companyId: string): Promise<boolean> {
  const [row] = await ex.select({ id: transactions.id }).from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.companyId, companyId))).limit(1);
  return !row;
}

/** Transaction-scoped advisory lock for imports of one company; false when another transaction holds it. */
export async function tryCompanyImportLock(tx: Tx, companyId: string): Promise<boolean> {
  const r = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`import-batch:${companyId}`}, 0)) AS ok`);
  return (r.rows as Array<{ ok: boolean }>)[0]?.ok === true;
}

/** U-310 (review B1): 409 IMPORT_COMPANY_NOT_EMPTY unless the company has no transactions (any status). */
async function assertCompanyEmptyForImport(ex: DbOrTx, tenantId: string, companyId: string): Promise<void> {
  if (!(await isCompanyEmpty(ex, tenantId, companyId))) {
    throw AppError.conflict('This import needs a company with no transactions.', 'IMPORT_COMPANY_NOT_EMPTY');
  }
}

/** True when the batch must go into an empty company: options.requireEmptyCompany, and always for qbd_sdk (U-310). */
function needsEmptyCompany(b: { kind: string }, options: BatchOptions): boolean {
  return options.requireEmptyCompany === true || b.kind === 'qbd_sdk';
}

/**
 * U-310: 409 IMPORT_BUSY while another batch of the company is committing or
 * undoing. Run before a commit's or undo's closed-period check, which the
 * write fence would otherwise answer with IMPORT_RUNNING.
 */
async function assertNoOtherBatchRunning(tenantId: string, companyId: string, batchId: string): Promise<void> {
  const [other] = await db.select({ id: importBatches.id, status: importBatches.status }).from(importBatches).where(and(
    eq(importBatches.tenantId, tenantId), eq(importBatches.companyId, companyId), ne(importBatches.id, batchId),
    inArray(importBatches.status, ['committing', 'undoing']),
  )).limit(1);
  if (other) throw busy({ batchId: other.id, status: other.status });
}

function busy(details?: Record<string, unknown>): AppError {
  return AppError.conflict('Another import or undo is running for this company. Try again when it has finished.', 'IMPORT_BUSY', details);
}

/** Pairwise overlap of journal files inside one batch (409 IMPORT_PERIOD_OVERLAP). */
function assertNoOverlapWithin(sessions: SessionRow[]): void {
  const gl = sessions.filter((s) => s.role === 'post' && JOURNAL_SESSION_KINDS.includes(s.kind) && s.dateFrom && s.dateTo);
  for (let i = 0; i < gl.length; i++) {
    for (let j = i + 1; j < gl.length; j++) {
      const a = gl[i]!;
      const b = gl[j]!;
      if (a.dateFrom! <= b.dateTo! && b.dateFrom! <= a.dateTo!) {
        throw AppError.conflict('Two journal files in this import cover the same dates.', 'IMPORT_PERIOD_OVERLAP', {
          batchId: null, sessionIds: [a.id, b.id],
          from: a.dateFrom! > b.dateFrom! ? a.dateFrom : b.dateFrom,
          to: a.dateTo! < b.dateTo! ? a.dateTo : b.dateTo,
        });
      }
    }
  }
}

/** Re-import refusals against committed batches (U-263), for every 'post' session. */
async function assertSessionsImportable(ex: DbOrTx, tenantId: string, companyId: string, sessions: SessionRow[]): Promise<void> {
  assertNoOverlapWithin(sessions);
  const ids = sessions.map((s) => s.id);
  for (const s of sessions) {
    if (s.role !== 'post') continue;
    if (s.rowHash) await assertNotAlreadyCommitted(ex, tenantId, companyId, s.rowHash, s.id);
    // U-266: journal files only (an open-item file's document dates never overlap a journal); U-274: SDK packages too.
    if (JOURNAL_SESSION_KINDS.includes(s.kind)) {
      await assertNoCommittedOverlap(ex, tenantId, companyId, s.sourceSystem, s.dateFrom, s.dateTo, ids);
    }
  }
}

/** Errors that block a commit: those found at upload, except the ones the commit itself settles. */
// U-268: IMPORT_UNKNOWN_REF too (a chart, name or item file of the same batch may bring the reference).
const RECHECKED_AT_COMMIT = new Set(['IMPORT_UNKNOWN_ACCOUNT', 'IMPORT_LOCKED_PERIOD', 'IMPORT_UNKNOWN_REF']);

function assertNoBlockingErrors(sessions: SessionRow[]): void {
  for (const s of sessions) {
    const errs = ((s.validationErrors as Array<{ code: string; rowNumber: number }> | null) ?? [])
      .filter((e) => !RECHECKED_AT_COMMIT.has(e.code));
    if (errs.length > 0) {
      throw AppError.conflict(`Cannot commit — ${errs.length} validation error(s) outstanding.`, 'IMPORT_HAS_ERRORS', {
        sessionId: s.id, errors: errs.slice(0, 25),
      });
    }
  }
}

export async function loadBatch(ex: DbOrTx, tenantId: string, companyId: string, id: string, forUpdate = false): Promise<BatchRow> {
  const q = ex.select().from(importBatches).where(and(
    eq(importBatches.id, id), eq(importBatches.tenantId, tenantId), eq(importBatches.companyId, companyId),
  ));
  const [b] = forUpdate ? await q.for('update') : await q;
  if (!b) throw AppError.notFound('Import batch not found.');
  return b;
}

export async function loadSessions(ex: DbOrTx, batchId: string, forUpdate = false): Promise<SessionRow[]> {
  const q = ex.select().from(importSessions).where(eq(importSessions.batchId, batchId)).orderBy(asc(importSessions.createdAt));
  return forUpdate ? await q.for('update') : await q;
}

/**
 * U-265: every account id of an accountMap is an account of the company (or a
 * tenant-wide one): 400 IMPORT_ACCOUNT_MAP_INVALID {keys} otherwise.
 */
async function assertAccountMap(ex: DbOrTx, tenantId: string, companyId: string, map: Record<string, string> | undefined): Promise<void> {
  const entries = Object.entries(map ?? {}).filter(([, v]) => v !== 'create');
  if (entries.length === 0) return;
  const ids = [...new Set(entries.map(([, v]) => v))];
  const found = await ex.select({ id: accounts.id }).from(accounts).where(and(
    eq(accounts.tenantId, tenantId), or(eq(accounts.companyId, companyId), isNull(accounts.companyId)), inArray(accounts.id, ids),
  ));
  const ok = new Set(found.map((a) => a.id));
  const bad = entries.filter(([, v]) => !ok.has(v)).map(([k]) => k);
  if (bad.length > 0) {
    throw AppError.badRequest('The account map names an account that is not in this company.', 'IMPORT_ACCOUNT_MAP_INVALID', { keys: bad.slice(0, 100) });
  }
}

/**
 * U-265: refusals of inventory postings no closing-date password can lift,
 * checked before the 202: inventory turned off while the batch brings in
 * inventory items or a valuation (409 IMPORT_INVENTORY_OFF), and opening
 * stock dated on or before the closing date (409 INVENTORY_PERIOD_CLOSED).
 */
async function assertInventoryReady(tenantId: string, companyId: string, sessions: SessionRow[]): Promise<void> {
  const posting = sessions.filter((s) => s.role === 'post');
  const valuations = posting.filter((s) => s.kind === 'inventory_valuation' && s.rowCount > 0);
  let parts = false;
  for (const s of posting.filter((x) => x.kind === 'items')) {
    const rows = (await loadParsedRows(db, s)) as Array<{ itemType?: string | null }>;
    if (rows.some((r) => r.itemType === 'inventory_part')) { parts = true; break; }
  }
  if (!parts && valuations.length === 0) return;
  const [co] = await db.select({ on: companies.inventoryEnabled, lockDate: companies.lockDate }).from(companies)
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
  if (co?.on !== true) {
    throw AppError.conflict('This import brings in inventory items. Turn on inventory for the company first.', 'IMPORT_INVENTORY_OFF');
  }
  const lockDate = co.lockDate ? String(co.lockDate).slice(0, 10) : null;
  const early = valuations.find((s) => lockDate && s.reportDate && s.reportDate <= lockDate);
  if (early) {
    throw AppError.conflict(
      `Opening inventory is dated ${early.reportDate}, on or before the closing date (${lockDate}). Inventory in a closed period can't change.`,
      'INVENTORY_PERIOD_CLOSED', { closingDate: lockDate, sessionId: early.id },
    );
  }
}

/**
 * U-276: a staged package's refusals before the 202 (the job checks the cap
 * again): 400 IMPORT_BATCH_EMPTY when nothing was staged; 422
 * IMPORT_TOO_MANY_TRANSACTIONS above the cap; the list and control refusals
 * of checkPackageRows (review S6), naming the row; with inventory parts or a
 * valuation, 409 IMPORT_INVENTORY_OFF while company inventory is off, and 409
 * INVENTORY_PERIOD_CLOSED when the opening stock date (the package's last
 * date) is on or before the closing date (no password lifts it).
 */
async function assertPackageReady(
  tenantId: string, companyId: string, sessions: SessionRow[], manifest?: PackageManifest, accountMap?: Record<string, string>,
): Promise<void> {
  const pkg = sessions.find((s) => s.kind === QBD_SDK_PACKAGE_KIND);
  if (!pkg || pkg.rowCount === 0) throw AppError.badRequest('Nothing was staged for this import.', 'IMPORT_BATCH_EMPTY');
  await assertPackageComplete(db, pkg.id, manifest);
  const facts = await packageFacts(db, pkg.id);
  assertTxnCap(facts.txns);
  // Review S6: the list and control refusals, named by row, before the 202 (the job runs them again). E-S6: a last
  // date after today, E-M1: "create" for a system-role account.
  await checkPackageRows(db, pkg.id, pkg.dateTo, accountMap);
  if (!facts.inventoryParts && !facts.valuation) return;
  const [co] = await db.select({ on: companies.inventoryEnabled, lockDate: companies.lockDate }).from(companies)
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
  if (co?.on !== true) {
    throw AppError.conflict('This import brings in inventory items. Turn on inventory for the company first.', 'IMPORT_INVENTORY_OFF');
  }
  const lockDate = co.lockDate ? String(co.lockDate).slice(0, 10) : null;
  if (facts.valuation && lockDate && pkg.dateTo && pkg.dateTo <= lockDate) {
    throw AppError.conflict(
      `Opening inventory is dated ${pkg.dateTo}, on or before the closing date (${lockDate}). Inventory in a closed period can't change.`,
      'INVENTORY_PERIOD_CLOSED', { closingDate: lockDate, sessionId: pkg.id },
    );
  }
}

/** P35.1 review E-S1: a qbd_sdk commit's package manifest (importPackageManifestSchema). */
export interface PackageManifest { chunks: number; chunksSha256: string }

/**
 * P35.1 review E-S1: the staged chunks are the whole package. Always: their seqs are exactly 0..N-1 (no gap,
 * none missing at the start). With a manifest: N is manifest.chunks and the SHA-256 of the chunks' sha256 values
 * concatenated in seq order is manifest.chunksSha256 (a missing last chunk is seen only this way). 422
 * IMPORT_PACKAGE_INCOMPLETE {reason gap|count|hash, chunks, expectedChunks?, missingSeqs? (up to 20)}.
 */
export async function assertPackageComplete(ex: DbOrTx, sessionId: string, manifest?: PackageManifest): Promise<void> {
  const r = await ex.execute(sql`SELECT count(*)::int AS n, min(row_no)::int AS lo, max(row_no)::int AS hi
    FROM import_rows WHERE session_id = ${sessionId}::uuid`);
  const { n, lo, hi } = (r.rows as Array<{ n: number; lo: number | null; hi: number | null }>)[0]!;
  const incomplete = (reason: 'gap' | 'count' | 'hash', extra: Record<string, unknown>) => AppError.unprocessableEntity(
    'The staged package is not complete. Stage it again.', 'IMPORT_PACKAGE_INCOMPLETE', { reason, chunks: n, ...extra });
  if (n > 0 && (lo !== 0 || hi !== n - 1)) {
    const m = await ex.execute(sql`SELECT s::int AS seq FROM generate_series(0, ${hi}::int) s
      WHERE NOT EXISTS (SELECT 1 FROM import_rows r WHERE r.session_id = ${sessionId}::uuid AND r.row_no = s) ORDER BY s LIMIT 20`);
    throw incomplete('gap', { missingSeqs: (m.rows as Array<{ seq: number }>).map((x) => x.seq) });
  }
  if (!manifest) return;
  if (manifest.chunks !== n) throw incomplete('count', { expectedChunks: manifest.chunks });
  const h = await ex.execute(sql`SELECT encode(sha256(convert_to(COALESCE(string_agg(data->>'sha256', '' ORDER BY row_no), ''), 'UTF8')), 'hex') AS sha
    FROM import_rows WHERE session_id = ${sessionId}::uuid`);
  if ((h.rows as Array<{ sha: string }>)[0]?.sha !== manifest.chunksSha256) throw incomplete('hash', { expectedChunks: manifest.chunks });
}

// ── Dates (U-266, qbd-dates-v1) ───────────────────────────────────

/** A file whose date does not fit the conversion date (IMPORT_DATE_MISMATCH details.files). */
export interface DateMismatchFile {
  sessionId: string;
  kind: string;
  role: string;
  originalFilename: string;
  reportDate: string | null;
  /** not_conversion_date: dated another day; no_date: the file has no report date; after_conversion: a posted trial balance after it. */
  reason: 'not_conversion_date' | 'no_date' | 'after_conversion';
}

export interface BatchDateWarning {
  /** IMPORT_HISTORY_GAP: no journal rows between the opening balances and the first journal row. IMPORT_JOURNAL_BEFORE_OPENING: journal rows on or before the opening balance date (they count twice). */
  code: 'IMPORT_HISTORY_GAP' | 'IMPORT_JOURNAL_BEFORE_OPENING';
  message: string;
  openingBalanceDate: string;
  firstJournalDate: string;
  /** IMPORT_HISTORY_GAP: whole days with no rows between the two dates. */
  days?: number;
}

/** U-266: what the batch's dates mean for the commit, shown before it (create, GET) and kept in result.dateCheck. */
export interface BatchDateCheck {
  conversionDate: string | null;
  historyFrom: string | null;
  /** Journal rows dated before historyFrom: never posted. */
  historySkipped: number;
  /** The earliest posted trial balance (the opening balances), or null. */
  openingBalanceDate: string | null;
  /** The first journal row that posts (on or after historyFrom), or null. */
  firstJournalDate: string | null;
  warnings: BatchDateWarning[];
}

const isoDay = (iso: string): number => {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y!, m! - 1, d!) / 86_400_000;
};

/** Report dates of a session that must be the conversion date (reference trial balances, open items, valuation). */
function mustBeConversionDate(s: SessionRow): boolean {
  if (s.kind === 'trial_balance') return s.role === 'reference';
  return s.kind === 'open_invoices' || s.kind === 'unpaid_bills' || s.kind === 'inventory_valuation';
}

const MAX_LISTED_ROWS = 500;

/**
 * U-266: the date refusals, before any commit (at create and again before the
 * 202). Inert without conversionDate and historyFrom, so other batches and the
 * old one-session commit are unchanged.
 * - 400 IMPORT_BAD_DATE: historyFrom after conversionDate.
 * - 422 IMPORT_DATE_MISMATCH {conversionDate, files[]}: a reference trial
 *   balance, an open-item report or an inventory valuation not dated the
 *   conversion date (or with no date), or a posted trial balance after it.
 * - 422 IMPORT_JOURNAL_AFTER_CONVERSION {conversionDate, rows[{sessionId,
 *   rowNumber, code, message, date}] (<= 500), rowCount}: journal rows after it.
 */
async function assertBatchDates(ex: DbOrTx, sessions: SessionRow[], options: BatchOptions): Promise<void> {
  const conv = options.conversionDate;
  if (conv && options.historyFrom && options.historyFrom > conv) {
    throw AppError.badRequest(`The history start (${options.historyFrom}) is after the conversion date (${conv}).`, 'IMPORT_BAD_DATE', {
      historyFrom: options.historyFrom, conversionDate: conv,
    });
  }
  if (!conv) return;
  const files: DateMismatchFile[] = [];
  for (const s of sessions) {
    const base = { sessionId: s.id, kind: s.kind, role: s.role, originalFilename: s.originalFilename, reportDate: s.reportDate };
    if (mustBeConversionDate(s)) {
      if (!s.reportDate) files.push({ ...base, reason: 'no_date' });
      else if (s.reportDate !== conv) files.push({ ...base, reason: 'not_conversion_date' });
    } else if (s.kind === 'trial_balance' && s.role === 'post' && s.reportDate && s.reportDate > conv) {
      files.push({ ...base, reason: 'after_conversion' });
    }
  }
  if (files.length > 0) {
    throw AppError.unprocessableEntity(
      `${files.length} file(s) are not dated the conversion date (${conv}): ${files.map((f) => f.originalFilename).join(', ')}.`,
      'IMPORT_DATE_MISMATCH', { conversionDate: conv, files },
    );
  }
  const late = sessions.filter((s) => s.role === 'post' && s.kind === 'gl_transactions' && s.dateTo && s.dateTo > conv);
  if (late.length === 0) return;
  const r = await ex.execute(sql`
    SELECT r.session_id::text AS "sessionId", (r.data->>'rowNumber')::int AS "rowNumber", r.data->>'date' AS date,
           count(*) OVER ()::int AS total
    FROM import_rows r
    WHERE r.session_id IN (${sql.join(late.map((s) => sql`${s.id}::uuid`), sql`, `)}) AND r.data->>'date' > ${conv}
    ORDER BY r.session_id, r.row_no LIMIT ${MAX_LISTED_ROWS}`);
  const rows = r.rows as Array<{ sessionId: string; rowNumber: number; date: string; total: number }>;
  const rowCount = rows[0]?.total ?? 0;
  if (rowCount === 0) return;
  throw AppError.unprocessableEntity(
    `${rowCount} journal row(s) are dated after the conversion date (${conv}). Export the journal through the conversion date.`,
    'IMPORT_JOURNAL_AFTER_CONVERSION', {
      conversionDate: conv, rowCount,
      rows: rows.map((x) => ({
        sessionId: x.sessionId, rowNumber: x.rowNumber, date: x.date, code: 'IMPORT_JOURNAL_AFTER_CONVERSION',
        message: `Dated ${x.date}, after the conversion date ${conv}.`,
      })),
    },
  );
}

/**
 * U-266: rows skipped by historyFrom, the opening balance date, the first
 * journal row that posts, and the warnings (never refusals): a gap between
 * the opening balances and that row, or journal rows on or before the
 * opening balances. Reads import_rows, so only while they exist (draft,
 * failed); a committed batch keeps it in result.dateCheck.
 */
export async function computeDateCheck(ex: DbOrTx, sessions: SessionRow[], options: BatchOptions): Promise<BatchDateCheck> {
  const from = options.historyFrom ?? null;
  const gl = sessions.filter((s) => s.role === 'post' && s.kind === 'gl_transactions' && s.dateFrom);
  let historySkipped = 0;
  let firstJournalDate: string | null = null;
  if (gl.length > 0) {
    const ids = sql.join(gl.map((s) => sql`${s.id}::uuid`), sql`, `);
    const r = await ex.execute(sql`
      SELECT count(*) FILTER (WHERE ${from}::text IS NOT NULL AND r.data->>'date' < ${from})::int AS skipped,
             min(r.data->>'date') FILTER (WHERE ${from}::text IS NULL OR r.data->>'date' >= ${from}) AS first
      FROM import_rows r WHERE r.session_id IN (${ids})`);
    const row = (r.rows as Array<{ skipped: number; first: string | null }>)[0];
    historySkipped = row?.skipped ?? 0;
    firstJournalDate = row?.first ?? null;
  }
  const tbs = sessions.filter((s) => s.role === 'post' && s.kind === 'trial_balance' && s.reportDate).map((s) => s.reportDate!).sort();
  const openingBalanceDate = tbs[0] ?? null;
  const warnings: BatchDateWarning[] = [];
  if (openingBalanceDate && firstJournalDate) {
    const days = isoDay(firstJournalDate) - isoDay(openingBalanceDate) - 1;
    if (days > 0) {
      warnings.push({
        code: 'IMPORT_HISTORY_GAP', openingBalanceDate, firstJournalDate, days,
        message: `The journal starts ${firstJournalDate}, ${days} day(s) after the opening balances of ${openingBalanceDate}. Anything entered in between is missing.`,
      });
    } else if (days < 0) {
      warnings.push({
        code: 'IMPORT_JOURNAL_BEFORE_OPENING', openingBalanceDate, firstJournalDate,
        message: `The journal has rows on or before the opening balances of ${openingBalanceDate}; they count twice. Start the history the day after (historyFrom).`,
      });
    }
  }
  return { conversionDate: options.conversionDate ?? null, historyFrom: from, historySkipped, openingBalanceDate, firstJournalDate, warnings };
}

// ── Create ────────────────────────────────────────────────────────

export interface CreateBatchInput {
  sourceSystem: string;
  kind: BatchKind;
  sessionIds: string[];
  options?: BatchOptions;
}

export async function createBatch(tenantId: string, companyId: string, userId: string, input: CreateBatchInput): Promise<BatchDto> {
  const ids = Array.from(new Set(input.sessionIds));
  const options = input.options ?? {};
  // U-274: a qbd_sdk batch starts with no sessions; its package is staged (stageChunk). The schema refuses
  // sessionIds for it and packageSha256 elsewhere; checked here too for callers that skip the schema.
  if (input.kind === 'qbd_sdk') {
    if (ids.length > 0 || !options.packageSha256 || !options.sourceScope) {
      throw AppError.badRequest('A QuickBooks Desktop SDK import takes its package hash and source scope and no uploaded files.', 'IMPORT_BATCH_KIND_MISMATCH');
    }
    if (input.sourceSystem !== 'quickbooks_desktop') {
      throw AppError.badRequest('A QuickBooks Desktop SDK import comes from QuickBooks Desktop.', 'IMPORT_SOURCE_MISMATCH');
    }
  } else if (ids.length === 0 || options.packageSha256 !== undefined || options.sourceScope !== undefined || options.cutoffDate !== undefined
    || options.digestVersion !== undefined || options.inventoryHistory !== undefined || options.cashBasisCheck !== undefined) {
    throw AppError.badRequest('An import groups one or more uploaded files.', 'IMPORT_BATCH_KIND_MISMATCH');
  }
  return await db.transaction(async (tx) => {
    const sessions = ids.length === 0 ? [] : await tx.select().from(importSessions).where(and(
      eq(importSessions.tenantId, tenantId), eq(importSessions.companyId, companyId), inArray(importSessions.id, ids),
    )).orderBy(asc(importSessions.id)).for('update');
    if (sessions.length !== ids.length) throw AppError.notFound('Import session not found.');
    for (const s of sessions) {
      if (s.batchId) {
        throw AppError.conflict('This file already belongs to another import.', 'IMPORT_SESSION_IN_BATCH',
          { sessionId: s.id, batchId: s.batchId });
      }
      if (s.status !== 'uploaded') {
        throw AppError.conflict(`Session is already ${s.status}; it can't join an import.`, 'IMPORT_TERMINAL', { sessionId: s.id, status: s.status });
      }
      if (s.sourceSystem !== input.sourceSystem) {
        throw AppError.badRequest('Every file of an import comes from the same source system.', 'IMPORT_SOURCE_MISMATCH', { sessionId: s.id });
      }
    }
    await assertSessionsImportable(tx, tenantId, companyId, sessions);
    // U-274: a package a committed batch holds is refused before anything is staged.
    if (options.packageSha256) await assertNotAlreadyCommitted(tx, tenantId, companyId, options.packageSha256);
    await assertBatchScopeFree(tx, { tenantId, companyId, sourceSystem: input.sourceSystem, options });
    // U-310 (review B1): a QuickBooks Desktop SDK import goes only into a company with no transactions.
    if (input.kind === 'qbd_sdk') await assertCompanyEmptyForImport(tx, tenantId, companyId);
    if (options.fiscalYearStartMonth !== undefined && !(await isCompanyEmpty(tx, tenantId, companyId))) {
      throw AppError.conflict('The fiscal year can only be set by an import into a company with no transactions.', 'IMPORT_FISCAL_YEAR_LOCKED');
    }
    await assertAccountMap(tx, tenantId, companyId, options.accountMap);
    await assertBatchDates(tx, sessions, options);
    await assertCutoff(tx, tenantId, companyId, options);
    const [b] = await tx.insert(importBatches).values({
      tenantId, companyId, sourceSystem: input.sourceSystem, kind: input.kind, status: 'draft',
      options: options as never,
      conversionDate: options.conversionDate ?? null,
      historyFrom: options.historyFrom ?? null,
      createdBy: userId,
    }).returning();
    if (ids.length > 0) {
      await tx.update(importSessions).set({ batchId: b!.id, updatedAt: new Date() }).where(inArray(importSessions.id, ids));
    }
    const after = await loadSessions(tx, b!.id);
    return toBatchDto(b!, after, await computeDateCheck(tx, after, options));
  });
}

// ── Stage (U-274, imports-sdk-v1) ─────────────────────────────────

export interface StageChunkInput {
  seq: number;
  sha256: string;
  part: { type: 'lists' | 'txns' | 'links' | 'controls'; rows: Array<Record<string, unknown>> };
}

export interface StageChunkResult {
  batchId: string;
  sessionId: string;
  seq: number;
  /** True when this (batch, seq) already held the same chunk: nothing changed. */
  duplicate: boolean;
  package: { chunks: number; rowCount: number; dateFrom: string | null; dateTo: string | null };
}

/** The most bytes one staged chunk's part may hold (its JSON as sent; the stage route's parser enforces it too). */
export const STAGE_CHUNK_MAX_BYTES = IMPORT_STAGE_PART_MAX_BYTES;

/**
 * P35.1 review E-S2: the most one package may stage in total (running sums kept on the package session, so a
 * batch can not grow without bound chunk by chunk): 413 IMPORT_PACKAGE_TOO_LARGE. Sized well above the
 * largest package the desktop builds (100,000 transactions, 500,000 list rows, a digest control per transaction).
 */
export const STAGE_PACKAGE_MAX_ROWS = 4_000_000;
export const STAGE_PACKAGE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** The caps in force (mutable for tests only). */
export const stageLimits = { maxRows: STAGE_PACKAGE_MAX_ROWS, maxBytes: STAGE_PACKAGE_MAX_BYTES };

/** P35.1 review E-S4: the earliest staged date (a later bound is today + 1 year, see stagedDateBounds). */
export const STAGE_MIN_DATE = '1900-01-01';

/** The staged date bounds: 1900-01-01 .. today (UTC) + 1 year. */
export function stagedDateBounds(now = new Date()): { min: string; max: string } {
  const max = new Date(Date.UTC(now.getUTCFullYear() + 1, now.getUTCMonth(), now.getUTCDate()));
  // 29 February + 1 year rolls to 1 March: still a calendar date.
  return { min: STAGE_MIN_DATE, max: max.toISOString().slice(0, 10) };
}

/**
 * The staged dates that set the package's range and the tie-out's control dates: a transaction's or a link's date,
 * a control's asOf (top level of a row). A due date (txns header) is a document's term, not a posting date: unbounded.
 */
const STAGED_DATE_FIELDS = ['date', 'asOf'] as const;

/**
 * P35.1 review E-S4: every staged date in 1900-01-01 .. today + 1 year (a year 1000-9999 date made thousands of
 * tie-out control dates, a year 9999 or < 1000 one a 500): 422 IMPORT_STAGE_DATE_OUT_OF_RANGE {seq, partType,
 * index, field, date, min, max} for the first one outside, and nothing of the chunk is kept.
 */
function assertStagedDates(input: StageChunkInput, now = new Date()): void {
  const { min, max } = stagedDateBounds(now);
  input.part.rows.forEach((row, index) => {
    for (const field of STAGED_DATE_FIELDS) {
      const d = row[field];
      if (typeof d !== 'string') continue;
      if (d < min || d > max) {
        throw AppError.unprocessableEntity(`A date in chunk ${input.seq} is outside ${min} to ${max}.`, 'IMPORT_STAGE_DATE_OUT_OF_RANGE',
          { seq: input.seq, partType: input.part.type, index, field, date: d, min, max });
      }
    }
  });
}

/** What the stage route measured of the request's `part` (middleware/import-stage-body.ts) and who sends it. */
export interface StageRequestFacts {
  /** SHA-256 of the exact `part` bytes received. */
  partSha256: string;
  /** Their length. */
  partBytes: number;
  /** An import admin (owner, super admin) may stage into any draft of the company; others only into their own. */
  mayStageAny: boolean;
}

/** Running totals of a package session (import_sessions.options). */
interface PackageTotals { stagedBytes?: number }

/** What import_rows.data holds for a staged chunk (row_no = seq). */
interface StagedChunk {
  type: StageChunkInput['part']['type'];
  sha256: string;
  /** SHA-256 of the chunk's canonical JSON, computed here: a resend is the same chunk only when both hashes match. */
  digest: string;
  dateFrom: string | null;
  dateTo: string | null;
  rows: Array<Record<string, unknown>>;
}

/**
 * U-276: each row of a chunk against its part's strict row schema
 * (importStagedRowSchemas), before anything is kept: 422
 * IMPORT_STAGE_ROW_INVALID {seq, partType, errors [{index, path, code,
 * message}] (<= 100), errorCount}. Messages are the schema's (never a row value).
 */
function assertStagedRows(input: StageChunkInput): void {
  const schema = importStagedRowSchemas[input.part.type];
  const errors: Array<{ index: number; path: string; code: string; message: string }> = [];
  let errorCount = 0;
  input.part.rows.forEach((row, index) => {
    const r = schema.safeParse(row);
    if (r.success) return;
    for (const issue of r.error.issues) {
      errorCount++;
      if (errors.length < 100) errors.push({ index, path: issue.path.join('.'), code: issue.code, message: issue.message });
    }
  });
  if (errorCount > 0) {
    throw AppError.unprocessableEntity(`${errorCount} problem(s) in the rows of chunk ${input.seq}.`, 'IMPORT_STAGE_ROW_INVALID',
      { seq: input.seq, partType: input.part.type, errors, errorCount });
  }
}

/**
 * U-274: stages one chunk of a qbd_sdk batch's package into import_rows
 * (row_no = seq) under the batch's package session, made on the first chunk
 * (kind qbd_sdk_package, row_hash = the package SHA-256, so a committed
 * package is refused as a re-import). Under the batch row lock, so it is
 * serialised with other chunks and with the commit claim. The same (batch,
 * seq) with the same chunk answers again (duplicate); another chunk under a
 * used seq is 409 IMPORT_STAGE_CONFLICT. The package's date range (txns rows'
 * dates) is kept on the session and checked against committed journals and
 * packages (409 IMPORT_PERIOD_OVERLAP) as each chunk arrives.
 */
export async function stageChunk(
  tenantId: string, companyId: string, userId: string, batchId: string, input: StageChunkInput, facts: StageRequestFacts,
): Promise<StageChunkResult> {
  const digest = crypto.createHash('sha256').update(canonicalJson(input.part), 'utf8').digest('hex');
  const bytes = facts.partBytes;
  if (bytes > STAGE_CHUNK_MAX_BYTES) {
    throw new AppError(413, `A staged chunk may hold at most ${STAGE_CHUNK_MAX_BYTES} bytes; send smaller chunks.`,
      'IMPORT_STAGE_TOO_LARGE', { seq: input.seq, bytes, maxBytes: STAGE_CHUNK_MAX_BYTES });
  }
  // P35.1 review E-S1: the chunk's sha256 is the SHA-256 of the exact part bytes received.
  if (input.sha256 !== facts.partSha256) {
    throw AppError.unprocessableEntity(`Chunk ${input.seq} does not match its sha256; send it again.`, 'IMPORT_STAGE_HASH_MISMATCH',
      { seq: input.seq });
  }
  assertStagedRows(input);
  assertStagedDates(input);
  let dateFrom: string | null = null;
  let dateTo: string | null = null;
  if (input.part.type === 'txns') {
    const today = latestToday();
    for (const [index, r] of input.part.rows.entries()) {
      const d = r['date'] as string;
      if (dateFrom === null || d < dateFrom) dateFrom = d;
      // P35.1 review E-S6: the package's last date (dateTo: the opening stock date, the inventory freeze date and the
      // tie-out's last control date) is its latest transaction that is not a void, and is never after today.
      if (r['voided'] === true) continue;
      if (d > today) {
        throw AppError.unprocessableEntity(`A transaction in chunk ${input.seq} is dated after today (${today}); the package's last date can not be in the future.`,
          'IMPORT_DATE_IN_FUTURE', { seq: input.seq, partType: 'txns', index, field: 'date', date: d, today, sourceId: String(r['sourceId'] ?? '') });
      }
      if (dateTo === null || d > dateTo) dateTo = d;
    }
  }
  return await db.transaction(async (tx) => {
    const b = await loadBatch(tx, tenantId, companyId, batchId, true);
    // P35.1 review E-S1: only the person who started the import, or an import admin, adds to it.
    if (!facts.mayStageAny && b.createdBy !== userId) {
      throw AppError.forbidden('Only the person who started this import, or a company administrator, can add to it.', 'IMPORT_ADMIN_REQUIRED');
    }
    if (b.kind !== 'qbd_sdk') {
      throw AppError.conflict('Only a QuickBooks Desktop SDK import takes staged chunks.', 'IMPORT_BATCH_KIND_MISMATCH',
        { batchId, kind: b.kind });
    }
    if (b.status !== 'draft' && b.status !== 'failed') {
      throw AppError.conflict(`This import is ${b.status}; it takes no more chunks.`, 'IMPORT_BATCH_NOT_DRAFT', { batchId, status: b.status });
    }
    const packageSha256 = ((b.options as BatchOptions | null) ?? {}).packageSha256 ?? null;
    if (!packageSha256) throw AppError.conflict('This import has no package hash.', 'IMPORT_BATCH_KIND_MISMATCH', { batchId });
    await assertNotAlreadyCommitted(tx, tenantId, companyId, packageSha256);
    await assertBatchScopeFree(tx, b);
    // U-310 (review B1): checked again at every chunk (an entry may have been posted since the create).
    await assertCompanyEmptyForImport(tx, tenantId, companyId);
    let [s] = await tx.select().from(importSessions)
      .where(and(eq(importSessions.batchId, batchId), eq(importSessions.kind, QBD_SDK_PACKAGE_KIND))).limit(1).for('update');
    if (!s) {
      [s] = await tx.insert(importSessions).values({
        tenantId, companyId, kind: QBD_SDK_PACKAGE_KIND, sourceSystem: b.sourceSystem, status: 'uploaded',
        originalFilename: 'QuickBooks Desktop package', fileHash: packageSha256, rowHash: packageSha256, role: 'post',
        batchId, createdBy: userId, rowCount: 0, errorCount: 0,
      }).returning();
    }
    const session = s!;
    const data: StagedChunk = { type: input.part.type, sha256: input.sha256, digest, dateFrom, dateTo, rows: input.part.rows };
    const inserted = await tx.insert(importRows).values({ sessionId: session.id, rowNo: input.seq, data: data as never })
      .onConflictDoNothing().returning({ rowNo: importRows.rowNo });
    let duplicate = false;
    if (inserted.length === 0) {
      const [held] = await tx.select({ data: importRows.data }).from(importRows)
        .where(and(eq(importRows.sessionId, session.id), eq(importRows.rowNo, input.seq)));
      const prev = held?.data as Partial<StagedChunk> | undefined;
      if (!prev || prev.sha256 !== input.sha256 || prev.digest !== digest) {
        throw AppError.conflict(`Chunk ${input.seq} of this import was already staged with other content.`, 'IMPORT_STAGE_CONFLICT',
          { batchId, seq: input.seq });
      }
      duplicate = true;
    }
    let current = session;
    if (!duplicate) {
      const from = dateFrom && (!session.dateFrom || dateFrom < session.dateFrom) ? dateFrom : session.dateFrom;
      const to = dateTo && (!session.dateTo || dateTo > session.dateTo) ? dateTo : session.dateTo;
      // P35.1 review E-S2: the package's running rows and bytes, under the batch row lock.
      const totals = (session.options as PackageTotals | null) ?? {};
      const rowCount = session.rowCount + input.part.rows.length;
      const stagedBytes = (totals.stagedBytes ?? 0) + bytes;
      if (rowCount > stageLimits.maxRows || stagedBytes > stageLimits.maxBytes) {
        throw new AppError(413, 'This package is larger than one import takes.', 'IMPORT_PACKAGE_TOO_LARGE', {
          seq: input.seq, rowCount, bytes: stagedBytes, maxRows: stageLimits.maxRows, maxBytes: stageLimits.maxBytes,
        });
      }
      [current] = await tx.update(importSessions).set({
        rowCount, dateFrom: from, dateTo: to, options: { ...totals, stagedBytes } as never, updatedAt: new Date(),
      }).where(eq(importSessions.id, session.id)).returning() as [SessionRow];
      // The package's dates against committed journals and packages, as each chunk widens them.
      await assertNoCommittedOverlap(tx, tenantId, companyId, current.sourceSystem, current.dateFrom, current.dateTo, [current.id]);
      await tx.update(importBatches).set({ updatedAt: new Date() }).where(eq(importBatches.id, batchId));
    }
    const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(importRows).where(eq(importRows.sessionId, current.id));
    return {
      batchId, sessionId: current.id, seq: input.seq, duplicate,
      package: { chunks: n?.n ?? 0, rowCount: current.rowCount, dateFrom: current.dateFrom, dateTo: current.dateTo },
    };
  });
}

// ── Delete a staged package (U-310 leftover, imports-historical-v1) ─

/**
 * DELETE /imports/batches/:id: a qbd_sdk batch that is draft or failed goes,
 * with its package session and every staged chunk, in one transaction under
 * the batch row lock (so a chunk or a commit claim can not slip in). Nothing
 * was posted by such a batch, so nothing in the books changes. Audited (one
 * row: kind, status, chunks and rows; never row content). 409
 * IMPORT_BATCH_KIND_MISMATCH for another kind (its sessions are uploads:
 * DELETE /imports/:sessionId), 409 IMPORT_BATCH_NOT_DRAFT {status} once
 * committing, committed, undoing or undone.
 */
export async function deleteBatch(tenantId: string, companyId: string, userId: string, id: string): Promise<{ batchId: string; deleted: true }> {
  return await db.transaction(async (tx) => {
    const b = await loadBatch(tx, tenantId, companyId, id, true);
    if (b.kind !== 'qbd_sdk') {
      throw AppError.conflict('Only a QuickBooks Desktop SDK import can be deleted this way; delete its uploaded files instead.',
        'IMPORT_BATCH_KIND_MISMATCH', { batchId: id, kind: b.kind });
    }
    if (b.status !== 'draft' && b.status !== 'failed') {
      throw AppError.conflict(`This import is ${b.status}; only a draft or failed import can be deleted.`, 'IMPORT_BATCH_NOT_DRAFT',
        { batchId: id, status: b.status });
    }
    const { chunks, rows } = await removeStagedBatch(tx, tenantId, id);
    await auditLog(tenantId, 'delete', 'import_batch', id, { kind: b.kind, status: b.status }, {
      deleted: true, chunks, rows, companyId,
    }, userId, tx);
    progressByBatch.delete(id);
    return { batchId: id, deleted: true as const };
  });
}

/** A draft or failed qbd_sdk batch with its package session and staged chunks, under the caller's batch row lock. */
async function removeStagedBatch(tx: Tx, tenantId: string, id: string): Promise<{ chunks: number; rows: number }> {
  const sessions = await tx.select({ id: importSessions.id, rowCount: importSessions.rowCount }).from(importSessions)
    .where(and(eq(importSessions.batchId, id), eq(importSessions.tenantId, tenantId))).for('update');
  const ids = sessions.map((s) => s.id);
  let chunks = 0;
  if (ids.length > 0) {
    chunks = (await tx.delete(importRows).where(inArray(importRows.sessionId, ids)).returning({ n: importRows.rowNo })).length;
    await tx.delete(importSessions).where(inArray(importSessions.id, ids));
  }
  await tx.delete(importBatches).where(and(eq(importBatches.id, id), eq(importBatches.tenantId, tenantId)));
  return { chunks, rows: sessions.reduce((s, x) => s + x.rowCount, 0) };
}

/** U-318: a staged package left uncommitted this long (no chunk, commit or change since) is deleted. */
export const STALE_DRAFT_DAYS = 30;

/**
 * U-318 (imports-staged-pii-v1): the recovery sweep's purge of staged packages nobody finished. Every qbd_sdk batch
 * still draft or failed whose last change is older than `days` goes with its package session and staged chunks (as
 * DELETE /imports/batches/:id: nothing was posted by it). A batch locked right now is left for the next sweep.
 * Audited per batch (kind, status, counts; never row content). Returns how many went.
 */
export async function purgeStaleDrafts(days = STALE_DRAFT_DAYS): Promise<number> {
  const stale = await db.select({ id: importBatches.id, tenantId: importBatches.tenantId, companyId: importBatches.companyId })
    .from(importBatches).where(and(
      eq(importBatches.kind, 'qbd_sdk'), inArray(importBatches.status, ['draft', 'failed']),
      sql`${importBatches.updatedAt} < now() - make_interval(days => ${days})`,
    ));
  let purged = 0;
  let failed = 0;
  for (const s of stale) {
    // One batch's failure (a lock, a lost connection) never stops the sweep: it is retried at the next start.
    let done = false;
    try {
      done = await db.transaction(async (tx) => {
      const [b] = await tx.select({ status: importBatches.status }).from(importBatches).where(and(
        eq(importBatches.id, s.id), eq(importBatches.tenantId, s.tenantId), eq(importBatches.kind, 'qbd_sdk'),
        inArray(importBatches.status, ['draft', 'failed']),
        sql`${importBatches.updatedAt} < now() - make_interval(days => ${days})`,
      )).for('update', { skipLocked: true });
      if (!b) return false;
      const { chunks, rows } = await removeStagedBatch(tx, s.tenantId, s.id);
      await auditLog(s.tenantId, 'delete', 'import_batch', s.id, { kind: 'qbd_sdk', status: b.status }, {
        deleted: true, reason: 'expired', days, chunks, rows, companyId: s.companyId,
      }, undefined, tx);
      return true;
      });
    } catch (e) {
      failed++;
      console.error('[imports] an unfinished staged import could not be deleted; it is retried at the next start:', errorSummaryForLog(e));
    }
    if (done) {
      progressByBatch.delete(s.id);
      purged++;
    }
  }
  if (failed > 0) console.error(`[imports] stale staged imports: ${purged} deleted, ${failed} left for the next start`);
  return purged;
}

// ── Company state for a preflight (U-274) ─────────────────────────

export interface CompanyPostingState {
  asOf: string | null;
  /** The latest date of a posted transaction of the company (or company-less), outside excludeBatchId; null: none. */
  latestPostingDate: string | null;
  /** With asOf: whether any asset, liability or equity account has a non-zero balance on asOf from those postings. */
  balanceSheetNonZero: boolean | null;
}

/**
 * U-274: what an import's preflight needs before staging a whole history into
 * a company that already has books (a P31 conversion registers no journal
 * dates, so the overlap refusal alone can not see it): the latest posting
 * date and whether the balance sheet is non-zero on a date. Posted
 * transactions of the company (and company-less ones), every source,
 * optionally without one batch's own postings. Exact sums, no rounding.
 */
export async function companyPostingState(
  tenantId: string, companyId: string, q: { asOf?: string; excludeBatchId?: string },
): Promise<CompanyPostingState> {
  const excl = q.excludeBatchId ? sql`AND t.import_batch_id IS DISTINCT FROM ${q.excludeBatchId}::uuid` : sql``;
  const scope = sql`t.tenant_id = ${tenantId} AND (t.company_id = ${companyId} OR t.company_id IS NULL) AND t.status = 'posted'`;
  const latest = await db.execute(sql`SELECT max(t.txn_date)::text AS d FROM transactions t WHERE ${scope} ${excl}`);
  let balanceSheetNonZero: boolean | null = null;
  if (q.asOf) {
    const r = await db.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM journal_lines jl
        JOIN transactions t ON t.id = jl.transaction_id AND t.tenant_id = jl.tenant_id
        JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
        WHERE jl.tenant_id = ${tenantId} AND ${scope} ${excl} AND t.txn_date <= ${q.asOf}::date
          AND a.account_type IN ('asset', 'liability', 'equity')
        GROUP BY jl.account_id HAVING SUM(jl.debit - jl.credit) <> 0
      ) AS nz`);
    balanceSheetNonZero = (r.rows as Array<{ nz: boolean }>)[0]?.nz === true;
  }
  return {
    asOf: q.asOf ?? null,
    latestPostingDate: (latest.rows as Array<{ d: string | null }>)[0]?.d ?? null,
    balanceSheetNonZero,
  };
}

// ── Read ──────────────────────────────────────────────────────────

export async function getBatch(tenantId: string, companyId: string, id: string): Promise<{
  batch: BatchDto; progress: BatchProgress | null; error?: BatchError;
}> {
  const b = await loadBatch(db, tenantId, companyId, id);
  const sessions = await loadSessions(db, id);
  // U-266: live while the parsed rows exist (draft, failed), else as the commit kept it.
  const kept = ((b.result as Record<string, unknown> | null)?.['dateCheck'] as BatchDateCheck | undefined) ?? null;
  const dateCheck = b.status === 'draft' || b.status === 'failed'
    ? await computeDateCheck(db, sessions, (b.options as BatchOptions | null) ?? {})
    : kept;
  const batch = toBatchDto(b, sessions, dateCheck);
  const running = b.status === 'committing' || b.status === 'undoing';
  const progress = running
    ? (progressByBatch.get(id) ?? { step: 'waiting', done: 0, total: 0 })
    : null;
  // error: a failed commit (status failed), or a failed undo (back at committed with the error).
  return { batch, progress, ...(batch.error && (b.status === 'failed' || b.status === 'committed') ? { error: batch.error } : {}) };
}

function encodeCursor(b: { createdAt: Date; id: string }): string {
  return Buffer.from(`${b.createdAt.toISOString()}|${b.id}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: string; id: string } {
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const [createdAt, id] = text.split('|');
  if (!createdAt || !id || Number.isNaN(Date.parse(createdAt)) || !/^[0-9a-f-]{36}$/i.test(id)) {
    throw AppError.badRequest('Invalid cursor.', 'INVALID_CURSOR');
  }
  return { createdAt, id };
}

export async function listBatches(tenantId: string, companyId: string, q: { limit: number; cursor?: string }): Promise<{
  batches: BatchDto[]; nextCursor: string | null;
}> {
  const after = q.cursor ? decodeCursor(q.cursor) : null;
  const rows = await db.select().from(importBatches).where(and(
    eq(importBatches.tenantId, tenantId), eq(importBatches.companyId, companyId),
    after ? sql`(${importBatches.createdAt}, ${importBatches.id}) < (${after.createdAt}::timestamptz, ${after.id}::uuid)` : undefined,
  )).orderBy(desc(importBatches.createdAt), desc(importBatches.id)).limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const sessions = page.length > 0
    ? await db.select().from(importSessions).where(inArray(importSessions.batchId, page.map((b) => b.id)))
    : [];
  const byBatch = new Map<string, SessionRow[]>();
  for (const s of sessions) {
    const list = byBatch.get(s.batchId!) ?? [];
    list.push(s);
    byBatch.set(s.batchId!, list);
  }
  return {
    batches: page.map((b) => toBatchDto(b, byBatch.get(b.id) ?? [])),
    nextCursor: rows.length > q.limit ? encodeCursor(page[page.length - 1]!) : null,
  };
}

// ── Commit ────────────────────────────────────────────────────────

export interface CommitRequest {
  tenantId: string;
  companyId: string;
  userId: string;
  batchId: string;
  backupRef?: string | null;
  /** P35.1 review E-S1: a qbd_sdk commit's optional package manifest. */
  manifest?: PackageManifest;
  /** The closed-period context the job posts with (copied; the request's own is wiped when it answers). */
  lockContext?: LockDateContext;
  /** Set by the synchronous closed-period check (U-262): audited once, by the job, for the whole batch. */
  override?: LockOverride;
  /**
   * U-265: the old one-session POST /imports/:id/commit. Its sessions keep their
   * behaviour (suspense for unmapped accounts, one contact per kind); a batch
   * from POST /imports/batches is strict.
   */
  legacy?: boolean;
  /** U-351: create the payees of cash rows the company doesn't have (commit body createPayees). */
  createPayees?: boolean;
}

// ── Closed periods (U-262) ────────────────────────────────────────

/** The earliest date a commit posts on: trial balance report dates and journal first dates of 'post' sessions. */
function earliestPostingDate(sessions: SessionRow[], historyFrom?: string): string | null {
  let min: string | null = null;
  for (const s of sessions) {
    if (s.role !== 'post') continue;
    // U-266: journal rows before historyFrom never post; a file wholly before it posts nothing.
    if (s.kind === 'gl_transactions' && historyFrom && s.dateTo && s.dateTo < historyFrom) continue;
    const glFrom = s.dateFrom && historyFrom && s.dateFrom < historyFrom ? historyFrom : s.dateFrom;
    // Open items (U-264) post on their document dates: dateFrom is the earliest.
    const d = s.kind === 'trial_balance' ? s.reportDate
      : s.kind === 'gl_transactions' ? glFrom
        // U-268: spreadsheet documents post on their own dates too.
        : s.kind === 'open_invoices' || s.kind === 'unpaid_bills' || s.kind === 'transactions' ? s.dateFrom
          // U-265: opening stock is dated the valuation's report date.
          : s.kind === 'inventory_valuation' && s.rowCount > 0 ? s.reportDate
            // U-274: a staged SDK package posts from its first transaction date.
            : s.kind === QBD_SDK_PACKAGE_KIND ? s.dateFrom : null;
    if (d && (min === null || d < min)) min = d;
  }
  return min;
}

/**
 * The synchronous closed-period check before the 202 (review S2): the
 * earliest posting date against the closing date, with the request's
 * closing-date password or staff confirmation. 423 TB_PERIOD_LOCKED, 403
 * CLOSING_PASSWORD_INVALID (audited as a failed attempt; the route's limiter
 * answers 429). A permitted override is returned, not audited: the job writes
 * one closing_date_override row for the whole batch.
 */
async function closedPeriodCheck(req: CommitRequest, earliest: string | null): Promise<LockOverride | undefined> {
  if (!earliest) return undefined;
  return await checkLockDate(db, req.tenantId, earliest, req.companyId, req.lockContext ?? { userType: 'staff', userId: req.userId }, {
    deferAudit: true,
  });
}

/** The job's own closed-period context: the request's, with per-posting override audits turned off. */
function jobLockContext(req: CommitRequest): LockDateContext {
  const base = req.lockContext ?? { userType: 'staff' as const, userId: req.userId, overrideConfirmed: false };
  const ctx: LockDateContext = { ...base, batchOverrideAudit: true };
  if (base.verifiedClosingPasswordHashes) ctx.verifiedClosingPasswordHashes = new Set(base.verifiedClosingPasswordHashes);
  return ctx;
}

/** The one closing_date_override audit row of a batch commit or undo (U-262). Never the password. */
async function auditBatchOverride(tx: Tx, req: CommitRequest, operation: 'commit' | 'undo'): Promise<void> {
  const o = req.override;
  if (!o) return;
  await auditLog(req.tenantId, 'override', 'closing_date_override', req.batchId,
    { lockDate: o.lockDate, lockDateSetBy: o.lockDateSetBy, lockDateSetAt: o.lockDateSetAt },
    {
      txnDate: o.txnDate, method: o.method, overrideConfirmed: o.method === 'confirmed',
      importBatchId: req.batchId, operation, companyId: req.companyId,
    },
    req.userId, tx);
}

/**
 * Everything checked before the claim, outside any transaction: the batch
 * state, the sessions, the re-import refusals and the company options.
 */
async function precheckCommit(tenantId: string, companyId: string, b: BatchRow, sessions: SessionRow[], manifest?: PackageManifest): Promise<void> {
  if (b.status === 'committed') {
    throw AppError.conflict('This import was already committed.', 'IMPORT_ALREADY_COMMITTED', {
      batchId: b.id, sessionId: null, committedAt: b.committedAt ? b.committedAt.toISOString() : null,
    });
  }
  if (b.status === 'committing' || b.status === 'undoing') throw busy({ batchId: b.id, status: b.status });
  if (b.status === 'undone') {
    throw AppError.conflict('This import was undone. Upload the files again to import them.', 'IMPORT_BATCH_UNDONE', { batchId: b.id });
  }
  if (sessions.length === 0) throw AppError.badRequest('This import has no files.', 'IMPORT_BATCH_EMPTY');
  for (const s of sessions) {
    if (s.status !== 'uploaded') {
      throw AppError.conflict(`Session is already ${s.status}.`, 'IMPORT_TERMINAL', { sessionId: s.id, status: s.status });
    }
  }
  assertNoBlockingErrors(sessions.filter((s) => s.role === 'post'));
  await assertSessionsImportable(db, tenantId, companyId, sessions);
  await assertBatchScopeFree(db, b);
  if (b.kind === 'qbd_sdk') {
    await assertPackageReady(tenantId, companyId, sessions, manifest, ((b.options as BatchOptions | null) ?? {}).accountMap);
    await assertCutoff(db, tenantId, companyId, (b.options as BatchOptions | null) ?? {},
      sessions.find((s) => s.kind === QBD_SDK_PACKAGE_KIND)?.dateTo ?? null);
  }
  await assertInventoryReady(tenantId, companyId, sessions);
  const options = (b.options as BatchOptions | null) ?? {};
  await assertBatchDates(db, sessions, options);
  if (needsEmptyCompany(b, options) || options.fiscalYearStartMonth !== undefined) {
    const empty = await isCompanyEmpty(db, tenantId, companyId);
    if (!empty && needsEmptyCompany(b, options)) {
      throw AppError.conflict('This import needs a company with no transactions.', 'IMPORT_COMPANY_NOT_EMPTY');
    }
    if (!empty && options.fiscalYearStartMonth !== undefined) {
      throw AppError.conflict('The fiscal year can only be set by an import into a company with no transactions.', 'IMPORT_FISCAL_YEAR_LOCKED');
    }
  }
}

/**
 * Claims the batch (draft|failed -> committing) in its own committed
 * transaction, under the company import lock, and claims the request's
 * Idempotency-Key there. 409 IMPORT_BUSY while another import or undo of the
 * company runs.
 */
async function claimForCommit(req: CommitRequest): Promise<void> {
  await db.transaction(async (tx) => {
    if (!(await tryCompanyImportLock(tx, req.companyId))) throw busy();
    const b = await loadBatch(tx, req.tenantId, req.companyId, req.batchId, true);
    const [other] = await tx.select({ id: importBatches.id, status: importBatches.status }).from(importBatches).where(and(
      eq(importBatches.tenantId, req.tenantId), eq(importBatches.companyId, req.companyId), ne(importBatches.id, req.batchId),
      inArray(importBatches.status, ['committing', 'undoing']),
    )).limit(1);
    if (other) throw busy({ batchId: other.id, status: other.status });
    if (b.status !== 'draft' && b.status !== 'failed') {
      if (b.status === 'committed') {
        throw AppError.conflict('This import was already committed.', 'IMPORT_ALREADY_COMMITTED', {
          batchId: b.id, sessionId: null, committedAt: b.committedAt ? b.committedAt.toISOString() : null,
        });
      }
      throw busy({ batchId: b.id, status: b.status });
    }
    // P35.1 review E-S1: the package is checked whole again under the batch row lock (no chunk can arrive now).
    if (b.kind === 'qbd_sdk') {
      const [pkg] = await tx.select({ id: importSessions.id }).from(importSessions)
        .where(and(eq(importSessions.batchId, b.id), eq(importSessions.kind, QBD_SDK_PACKAGE_KIND))).limit(1);
      if (pkg) await assertPackageComplete(tx, pkg.id, req.manifest);
    }
    await tx.update(importBatches).set({
      status: 'committing', error: null, backupRef: req.backupRef ?? b.backupRef ?? null, updatedAt: new Date(),
    }).where(eq(importBatches.id, req.batchId));
    await claimAndRecord(tx, 'import_batch', req.batchId);
  });
}

/** Starts a commit: checks, claims, schedules the job. The route answers 202 {batchId}. */
export async function startCommit(req: CommitRequest): Promise<{ batchId: string }> {
  await settleStaleBatches(req.tenantId, req.companyId);
  const b = await loadBatch(db, req.tenantId, req.companyId, req.batchId);
  const sessions = await loadSessions(db, req.batchId);
  await precheckCommit(req.tenantId, req.companyId, b, sessions, req.manifest);
  // P35.1 review E-S7: a qbd_sdk batch is never undone (its undo is the restore of the backup taken first).
  if (b.kind === 'qbd_sdk' && !req.backupRef) {
    throw AppError.badRequest('Back up the company before this import, and send the name of the backup.', 'IMPORT_BACKUP_REQUIRED', { batchId: b.id });
  }
  await assertNoOtherBatchRunning(req.tenantId, req.companyId, req.batchId);
  req.override = await closedPeriodCheck(req, earliestPostingDate(sessions, ((b.options as BatchOptions | null) ?? {}).historyFrom));
  // Marked running before the claim commits, so no moment shows it 'committing' with no job here (S6).
  const mine = !progressByBatch.has(req.batchId);
  setProgress(req.batchId, 'queued', 0, sessions.length);
  try {
    await claimForCommit(req);
  } catch (e) {
    if (mine) progressByBatch.delete(req.batchId);
    throw e;
  }
  scheduleCommitJob(req);
  return { batchId: req.batchId };
}

/** Test hook: the promise of the last scheduled job. */
export const __batchJobs: { last?: Promise<unknown> } = {};

/** Test hooks (NODE_ENV=test only): run inside the job transaction (after each session; after the undo's delete). */
export const __batchTestHooks: {
  afterSession?: (info: { batchId: string; sessionId: string }) => void | Promise<void>;
  afterUndoDelete?: (info: { batchId: string }) => void | Promise<void>;
} = {};

const NO_DEAD_LINKS: DeadLinks = {
  paymentApplications: [], billPaymentApplications: [], vendorCreditApplications: [], depositLines: [], taxLines: [], settlementLines: [],
};

/**
 * U-310 (c): deletes every row a commit that did not finish left stamped with
 * the batch (its own transactions, lines, applications, artifacts, and the
 * accounts, contacts, items and tags it created, with stored balances moved
 * back exactly) through the batch-row delete, and sets the batch's final
 * status, in ONE transaction, while the batch is still 'committing'. The
 * commit posts in one transaction, so a rollback leaves nothing and this
 * deletes nothing; it is the guarantee for a commit that leaves rows. Never
 * runs the undo-blocker check: nothing outside the batch could use its rows
 * while the write fence stood. False when the batch was no longer committing.
 */
async function failCommittingBatch(
  tenantId: string, batchId: string, to: { status: 'failed'; error: BatchError | { code: string; message: string } }, tx?: Tx,
): Promise<boolean> {
  const work = async (t: Tx) => {
    const [held] = await t.select({ status: importBatches.status }).from(importBatches)
      .where(and(eq(importBatches.id, batchId), eq(importBatches.tenantId, tenantId))).for('update');
    if (held?.status !== 'committing') return false;
    const created = await loadCreatedSets(t, tenantId, batchId, true);
    await deleteBatchRows(t, tenantId, created, NO_DEAD_LINKS);
    // Sessions a partial commit marked committed are uploaded again, so the failed batch can be retried.
    await t.update(importSessions).set({ status: 'uploaded', activeCommit: false, commitResult: null, committedAt: null, updatedAt: new Date() })
      .where(and(eq(importSessions.batchId, batchId), eq(importSessions.status, 'committed')));
    await t.update(importBatches).set({ status: to.status, error: to.error as never, updatedAt: new Date() })
      .where(eq(importBatches.id, batchId));
    return true;
  };
  return tx ? work(tx) : db.transaction(work);
}

function scheduleCommitJob(req: CommitRequest): void {
  __batchJobs.last = runWithoutIdempotency(() => new Promise<void>((resolve) => {
    setImmediate(() => {
      void runCommitJob(req).catch(() => undefined).finally(resolve);
    });
  }));
}

/**
 * P31 review M6: the message a stored batch error carries. The error is kept
 * in the company file (and its backups and transfer files), so it says only
 * the code and the row: never the thrown message, which can name an account,
 * an item or a contact, or carry an amount. The request that ran the job
 * synchronously (the old one-session commit) still answers the full error.
 */
export function storedErrorMessage(code: string, rowNumber?: number): string {
  return `The import stopped${rowNumber !== undefined ? ` at row ${rowNumber}` : ''} (${code}).`;
}

/**
 * P35.1 review E-M5: the detail keys a stored batch error keeps (positions, ids, codes, counts, dates and the
 * mapping lists the desktop maps from: source account keys, valuation item names and balances, file names); every
 * other key a service put in its error's details is dropped (an original message, a lower layer's names, memos or
 * amounts), since the stored error is kept in the company file, its backups and transfer files.
 */
export const STORED_ERROR_DETAIL_KEYS: ReadonlySet<string> = new Set([
  'part', 'seq', 'rowInChunk', 'sourceId', 'field', 'partType', 'index', 'path', 'errors', 'errorCount', 'lineIndex',
  'sessionId', 'sessionIds', 'batchId', 'status', 'kind', 'reason', 'code', 'check', 'chunks', 'expectedChunks', 'missingSeqs',
  'unmappedAccountKeys', 'unmappedCount', 'accounts', 'keys', 'refs', 'refCount', 'rows', 'rowCount', 'files', 'blockers', 'blockerCount',
  'conversionDate', 'historyFrom', 'lastDate', 'closingDate', 'date', 'asOf', 'from', 'to', 'min', 'max', 'count', 'committedAt',
  'accountId', 'itemId', 'contactId', 'transactionId', 'txnId', 'lineId', 'txnType', 'sourceScope', 'sourceSystem', 'sourceType',
  'entityKind', 'entityId', 'existingSessionId', 'existingTransactionId', 'reconciliationId', 'statementDate', 'latestLineDate', 'saleDate', 'lockDate',
  'canOverride', 'closingPasswordRequired', 'operation', 'cap', 'maxRows', 'maxBytes', 'bytes', 'today', 'retryable',
  // U-265: the valuation's item mapping list (source item names, as unmappedAccountKeys): the desktop maps from it.
  'items', 'itemCount',
]);

export function storedErrorDetails(details: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) if (STORED_ERROR_DETAIL_KEYS.has(k)) out[k] = v;
  return out;
}

function errorOf(e: unknown, sessionId: string | null): BatchError {
  const pgCode = (e as { code?: unknown; cause?: { code?: unknown } } | null)?.cause?.code ?? (e as { code?: unknown })?.code;
  const constraint = String((e as { constraint?: unknown; cause?: { constraint?: unknown } })?.cause?.constraint
    ?? (e as { constraint?: unknown })?.constraint ?? '');
  if (pgCode === '23505' && constraint.includes('row_hash')) {
    return { code: 'IMPORT_ALREADY_COMMITTED', message: 'This file was already imported into this company.', status: 409, ...(sessionId ? { sessionId } : {}) };
  }
  // P35.1 review E-M2: a deadlock or a lock wait past lock_timeout (or the import fence not free in time) rolled the
  // whole commit back through no fault of the package: retryable, commit it again.
  if (isRetryable(e)) {
    return { code: IMPORT_RETRY, message: storedErrorMessage(IMPORT_RETRY), status: 409, ...(sessionId ? { sessionId } : {}), details: { retryable: true } };
  }
  if (e instanceof AppError) {
    const details = e.details ?? {};
    const rowNumber = typeof details['rowNumber'] === 'number' ? details['rowNumber'] as number : undefined;
    // U-268: the column at fault, beside rowNumber (it stays in details too).
    const field = typeof details['field'] === 'string' ? details['field'] as string : undefined;
    // accountKey (a source account name or number) goes with the message (M6); the
    // mapping lists (unmappedAccountKeys, accounts[].sourceKey) stay: the desktop maps from them.
    const rest = storedErrorDetails(details as Record<string, unknown>);
    const code = e.code ?? 'IMPORT_POST_FAILED';
    return {
      code,
      message: storedErrorMessage(code, rowNumber),
      status: e.statusCode,
      ...(rowNumber !== undefined ? { rowNumber } : {}),
      ...(field !== undefined ? { field } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(Object.keys(rest).length > 0 ? { details: rest } : {}),
    };
  }
  return { code: 'IMPORT_POST_FAILED', message: 'The import could not be posted.', status: 500, ...(sessionId ? { sessionId } : {}) };
}

/** The error a failed job leaves, as an AppError (the old one-session commit rethrows it). */
function toAppError(err: BatchError, original: unknown): unknown {
  if (original instanceof AppError) return original;
  if (err.code === 'IMPORT_ALREADY_COMMITTED') return new AppError(409, err.message, err.code, err.details);
  if (err.code === IMPORT_RETRY) {
    return new AppError(409, 'Someone else was changing the same records at the same moment. Nothing was imported; commit the import again.',
      IMPORT_RETRY, err.details);
  }
  return original;
}

/**
 * The commit job: ONE database transaction under the company import lock.
 * Returns the per-session results; on failure marks the batch failed (in a
 * separate statement, after the rollback) and rethrows.
 */
export async function runCommitJob(req: CommitRequest): Promise<Record<string, ImportCommitResult>> {
  const { tenantId, companyId, userId, batchId } = req;
  let currentSession: string | null = null;
  const run = async () => db.transaction(async (tx) => {
    if (!(await tryCompanyImportLock(tx, companyId))) throw busy();
    // P35.1 review E-M3: the fence key exclusive: postings under way finish first, later ones are refused.
    await holdImportFenceExclusive(tx, companyId);
    const b = await loadBatch(tx, tenantId, companyId, batchId);
    const options = (b.options as BatchOptions | null) ?? {};
    const sessions = sortSessionsForCommit(await loadSessions(tx, batchId, true));
    const posting = sessions.filter((s) => s.role === 'post');
    // U-266: the re-import refusals again, under the company lock: another batch may have committed an
    // overlapping journal between this batch's precheck and its claim (only identical rows have an index).
    await assertSessionsImportable(tx, tenantId, companyId, sessions);
    // U-275: the same source scope again, under the company lock.
    await assertBatchScopeFree(tx, b);
    const dateCheck = await computeDateCheck(tx, sessions, options);
    const companyWasEmpty = await isCompanyEmpty(tx, tenantId, companyId);
    if (needsEmptyCompany(b, options) && !companyWasEmpty) {
      throw AppError.conflict('This import needs a company with no transactions.', 'IMPORT_COMPANY_NOT_EMPTY');
    }
    const priorValues: BatchPriorValues = {};
    if (options.fiscalYearStartMonth !== undefined) {
      if (!companyWasEmpty) {
        throw AppError.conflict('The fiscal year can only be set by an import into a company with no transactions.', 'IMPORT_FISCAL_YEAR_LOCKED');
      }
      const [co] = await tx.select({ m: companies.fiscalYearStartMonth }).from(companies)
        .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId))).for('update');
      priorValues.fiscalYearStartMonth = co?.m ?? null;
      await tx.update(companies).set({ fiscalYearStartMonth: options.fiscalYearStartMonth, updatedAt: new Date() })
        .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
    }

    const results: Record<string, ImportCommitResult> = {};
    // U-264: open-item files in the batch send A/R and A/P history to the before-conversion accounts.
    const shared = newBatchShared(posting.map((s) => s.kind), {
      strict: !req.legacy, accountMap: options.accountMap, classMap: options.classMap, historyFrom: options.historyFrom,
      skipDuplicates: options.skipDuplicates, createPayees: req.createPayees,
    });
    // U-276: a package's inventory asset history goes to "Inventory before conversion" (its opening stock clears it).
    if (b.kind === 'qbd_sdk') shared.inventory = true;
    let done = 0;
    for (const s of posting) {
      currentSession = s.id;
      setProgress(batchId, s.kind, done, posting.length);
      const pkg = s.kind === QBD_SDK_PACKAGE_KIND;
      const sessionCtx = {
        tx, tenantId, companyId, userId, batchId, priorValues, shared,
        // A package reports its own steps' counts (U-276); a file session keeps the batch's session count.
        progress: (step: string, d: number, t: number) => setProgress(batchId, `${step} ${d}/${t}`, pkg ? d : done, pkg ? t : posting.length),
      };
      // U-276 (imports-historical-v1): the staged package posts as history, under a job marker that carries the
      // batch kind (the ledger's historical mode takes only a qbd_sdk job of the company).
      const r = pkg
        ? await runAsImportJob({ tenantId, companyId, batchId, kind: b.kind }, () => commitHistoricalPackage(sessionCtx, {
          sessionId: s.id, sourceSystem: b.sourceSystem, sourceScope: options.sourceScope ?? '', lastDate: s.dateTo,
          ...(options.accountMap ? { accountMap: options.accountMap } : {}),
          ...(options.digestVersion === 3 ? { purchaseLineNames: true } : {}),
          ...(options.inventoryHistory === true ? { inventoryHistory: true } : {}),
        }))
        : await commitSessionInBatch(sessionCtx, s);
      results[s.id] = r;
      const now = new Date();
      await tx.update(importSessions).set({
        status: 'committed', commitResult: r as never, committedAt: now, updatedAt: now, activeCommit: true,
      }).where(eq(importSessions.id, s.id));
      done++;
      if (process.env['NODE_ENV'] === 'test' && __batchTestHooks.afterSession) {
        await __batchTestHooks.afterSession({ batchId, sessionId: s.id });
      }
    }
    currentSession = null;
    // U-266: a conversion whose conversion-date trial balance carries an inventory asset balance needs the
    // valuation file. Checked after the posting (the batch's chart and inventory parts name the asset
    // accounts); a refusal rolls all of it back. Accounting Power has no valuation kind.
    if (b.kind === 'conversion' && !req.legacy && b.sourceSystem !== 'accounting_power'
      && !posting.some((s) => s.kind === 'inventory_valuation')) {
      const tbs = sessions.filter((s) => s.kind === 'trial_balance'
        && (s.role === 'reference' || (options.conversionDate !== undefined && s.reportDate === options.conversionDate)));
      if (tbs.length > 0) {
        await assertValuationNotNeeded({ tx, tenantId, companyId, userId, batchId, priorValues, shared, progress: () => undefined }, tbs);
      }
    }
    // Reference files are never posted; they become part of the record.
    const refs = sessions.filter((s) => s.role !== 'post').map((s) => s.id);
    if (refs.length > 0) {
      await tx.update(importSessions).set({ status: 'committed', committedAt: new Date(), updatedAt: new Date() })
        .where(inArray(importSessions.id, refs));
    }
    // P31 review S7: a spreadsheet documents batch (kind transactions) has no tie-out (no conversion date,
    // no reference trial balance), so nothing reads its parsed rows after the commit: they go now, in the
    // commit transaction (a failed commit keeps them for the retry). Conversion batches keep theirs until
    // verify or undo (the tie-out needs them); one-session batches (the old commit) keep the old behaviour.
    if (b.kind === 'transactions') {
      const ids = sessions.map((s) => s.id);
      if (ids.length > 0) {
        await tx.delete(importRows).where(inArray(importRows.sessionId, ids));
        await tx.update(importSessions).set({ parsedRows: null, updatedAt: new Date() })
          .where(and(inArray(importSessions.id, ids), sql`${importSessions.parsedRows} IS NOT NULL`));
      }
    }
    // U-267: how the commit resolved merged and mapped chart rows, for the tie-out.
    if (shared.aliases.size > 0) priorValues.accountAliases = Object.fromEntries(shared.aliases);
    // What undo compares against (database clock, review: one stamp in SQL).
    priorValues.stamps = await takeCommitStamps(tx, tenantId, batchId, Object.keys(priorValues.accounts ?? {}));
    await auditBatchOverride(tx, req, 'commit');
    const now = new Date();
    await tx.update(importBatches).set({
      status: 'committed', result: { sessions: results, ...batchSharedResult(shared), ...(req.legacy ? {} : { dateCheck }) } as never, error: null,
      priorValues: priorValues as never, companyWasEmpty,
      committedAt: now, committedBy: userId, updatedAt: now,
    }).where(eq(importBatches.id, batchId));
    return results;
  });

  const jobCtx = req.lockContext ? jobLockContext(req) : undefined;
  // U-310: the job's own writes pass the import write fence for its company.
  const marker = { tenantId, companyId, batchId };
  try {
    // The batch routes pass an explicit context; the old one-session commit
    // runs in its request, which carries none (the hard 423, as before).
    return await runAsImportJob(marker, () => (jobCtx ? runWithLockContext(jobCtx, run) : run()));
  } catch (e) {
    const err = errorOf(e, currentSession);
    // U-310 (c): rows of the batch left behind are deleted and the batch is failed in one transaction,
    // which ends the fence; never the undo-blocker check (a failed commit's rows were never used).
    await runAsImportJob(marker, () => failCommittingBatch(tenantId, batchId, { status: 'failed', error: err }));
    throw toAppError(err, e);
  } finally {
    progressByBatch.delete(batchId);
    if (req.lockContext) clearLockContextSecrets(req.lockContext);
    if (jobCtx) clearLockContextSecrets(jobCtx);
  }
}

/**
 * The old POST /imports/:id/commit (U-261): the session commits as a
 * one-session batch (kind 'single'), synchronously. 409
 * IMPORT_SESSION_IN_BATCH when the session already belongs to a batch.
 * A failure leaves the session 'failed' with its error, as before, and
 * posts nothing.
 */
export async function commitSingleSession(
  tenantId: string, companyId: string, userId: string, sessionId: string,
): Promise<{ batchId: string; result: ImportCommitResult }> {
  await settleStaleBatches(tenantId, companyId);
  const batchId = await db.transaction(async (tx) => {
    const [s] = await tx.select().from(importSessions).where(and(
      eq(importSessions.id, sessionId), eq(importSessions.tenantId, tenantId), eq(importSessions.companyId, companyId),
    )).for('update');
    if (!s) throw AppError.notFound('Import session not found.');
    if (s.batchId) {
      const [held] = await tx.select({ kind: importBatches.kind, status: importBatches.status }).from(importBatches)
        .where(eq(importBatches.id, s.batchId));
      if (held?.kind === 'single' && held.status === 'committing') {
        throw AppError.conflict('Another commit for this session is already in progress.', 'IMPORT_COMMIT_IN_PROGRESS');
      }
      throw AppError.conflict('This file already belongs to an import; commit the import instead.', 'IMPORT_SESSION_IN_BATCH',
        { sessionId, batchId: s.batchId });
    }
    if (s.status !== 'uploaded') {
      throw AppError.conflict('Another commit for this session is already in progress.', 'IMPORT_COMMIT_IN_PROGRESS');
    }
    if (s.role === 'post') {
      if (s.rowHash) await assertNotAlreadyCommitted(tx, tenantId, companyId, s.rowHash, s.id);
      await assertNoCommittedOverlap(tx, tenantId, companyId, s.sourceSystem, s.dateFrom, s.dateTo, [s.id]);
    }
    if (!(await tryCompanyImportLock(tx, companyId))) throw busy();
    const [running] = await tx.select({ id: importBatches.id, status: importBatches.status }).from(importBatches).where(and(
      eq(importBatches.tenantId, tenantId), eq(importBatches.companyId, companyId), inArray(importBatches.status, ['committing', 'undoing']),
    )).limit(1);
    if (running) throw busy({ batchId: running.id, status: running.status });
    const [b] = await tx.insert(importBatches).values({
      tenantId, companyId, sourceSystem: s.sourceSystem, kind: 'single', status: 'committing', options: {} as never, createdBy: userId,
    }).returning();
    await tx.update(importSessions).set({ batchId: b!.id, updatedAt: new Date() }).where(eq(importSessions.id, sessionId));
    return b!.id;
  });
  try {
    const results = await runCommitJob({ tenantId, companyId, userId, batchId, legacy: true });
    return { batchId, result: results[sessionId] ?? { created: 0 } };
  } catch (e) {
    // Stored with the session: code and row only (M6); the response still carries the full error.
    const message = errorOf(e, sessionId).message;
    await db.update(importSessions).set({
      status: 'failed', commitResult: { error: message, created: 0 } as never, updatedAt: new Date(),
    }).where(eq(importSessions.id, sessionId));
    throw e;
  }
}

// ── Undo (U-261, review B2) ───────────────────────────────────────

function undoBlocked(blockers: UndoBlocker[]): AppError {
  return AppError.conflict('Something imported has been used since, so this import can\'t be undone. Restore the backup taken before the import instead.',
    'IMPORT_UNDO_BLOCKED', { blockers: blockers.slice(0, 100), blockerCount: blockers.length });
}

/**
 * U-351: the payees a transactions commit created (priorValues.createdPayees) never block an undo. One that a
 * record outside the batch points at, or that was edited since, is kept (returned in `kept`); its blockers go.
 * Every other blocker stays: other batch kinds, and other records of this one, fail closed as before.
 */
function keepUsedPayees<T extends { blockers: UndoBlocker[] }>(found: T, createdPayees: string[] | undefined): T & { kept: string[] } {
  const soft = new Set(createdPayees ?? []);
  if (soft.size === 0) return { ...found, kept: [] };
  const hits = (b: UndoBlocker) => (b.target && soft.has(b.target) ? b.target : b.kind === 'contacts' && soft.has(b.id) ? b.id : null);
  const kept = new Set<string>();
  const blockers = found.blockers.filter((b) => {
    const id = hits(b);
    if (id) kept.add(id);
    return !id;
  });
  return { ...found, blockers, kept: [...kept] };
}

/** The earliest date of a transaction the batch posted (the undo changes balances from then on). */
async function earliestBatchTxnDate(ex: DbOrTx, tenantId: string, batchId: string): Promise<string | null> {
  const r = await ex.execute(sql`SELECT MIN(txn_date)::text AS d FROM transactions WHERE tenant_id = ${tenantId} AND import_batch_id = ${batchId}`);
  return (r.rows as Array<{ d: string | null }>)[0]?.d ?? null;
}

/**
 * Starts an undo: the batch must be committed; the closed-period check and
 * the blockers run synchronously (409 IMPORT_UNDO_BLOCKED before any
 * claim); then committed -> undoing in its own transaction and 202. The job
 * re-checks the blockers under the lock and ends undone, or back at
 * committed with error.
 */
export async function startUndo(req: CommitRequest): Promise<{ batchId: string }> {
  await settleStaleBatches(req.tenantId, req.companyId);
  const b = await loadBatch(db, req.tenantId, req.companyId, req.batchId);
  if (b.status === 'committing' || b.status === 'undoing') throw busy({ batchId: b.id, status: b.status });
  if (b.status === 'undone') throw AppError.conflict('This import was already undone.', 'IMPORT_BATCH_UNDONE', { batchId: b.id });
  if (b.status !== 'committed') {
    throw AppError.conflict('Only a committed import can be undone.', 'IMPORT_BATCH_NOT_COMMITTED', { batchId: b.id, status: b.status });
  }
  // U-310 (plan Q-P351q): a QuickBooks Desktop SDK import went into an empty company behind a verified backup;
  // taking it out is restoring that backup, never the batch undo.
  if (b.kind === 'qbd_sdk') {
    throw AppError.conflict('Restore the backup taken before this import instead.', 'IMPORT_UNDO_USE_RESTORE',
      { batchId: b.id, backupRef: b.backupRef ?? null });
  }
  await assertNoOtherBatchRunning(req.tenantId, req.companyId, req.batchId);
  req.override = await closedPeriodCheck(req, await earliestBatchTxnDate(db, req.tenantId, req.batchId));
  const prior0 = (b.priorValues as BatchPriorValues | null) ?? {};
  const stamps = prior0.stamps ?? {};
  await db.transaction(async (tx) => {
    const created = await loadCreatedSets(tx, req.tenantId, req.batchId);
    const { blockers } = keepUsedPayees(await findUndoBlockers(tx, req.tenantId, req.batchId, created, stamps), prior0.createdPayees);
    if (blockers.length > 0) throw undoBlocked(blockers);
  });
  const mine = !progressByBatch.has(req.batchId);
  setProgress(req.batchId, 'undo queued', 0, 1);
  try {
    await db.transaction(async (tx) => {
      if (!(await tryCompanyImportLock(tx, req.companyId))) throw busy();
      const locked = await loadBatch(tx, req.tenantId, req.companyId, req.batchId, true);
      const [other] = await tx.select({ id: importBatches.id, status: importBatches.status }).from(importBatches).where(and(
        eq(importBatches.tenantId, req.tenantId), eq(importBatches.companyId, req.companyId), ne(importBatches.id, req.batchId),
        inArray(importBatches.status, ['committing', 'undoing']),
      )).limit(1);
      if (other) throw busy({ batchId: other.id, status: other.status });
      if (locked.status !== 'committed') throw busy({ batchId: locked.id, status: locked.status });
      await tx.update(importBatches).set({ status: 'undoing', error: null, updatedAt: new Date() }).where(eq(importBatches.id, req.batchId));
      await claimAndRecord(tx, 'import_batch', req.batchId);
    });
  } catch (e) {
    if (mine) progressByBatch.delete(req.batchId);
    throw e;
  }
  __batchJobs.last = runWithoutIdempotency(() => new Promise<void>((resolve) => {
    setImmediate(() => { void runUndoJob(req).catch(() => undefined).finally(resolve); });
  }));
  return { batchId: req.batchId };
}

/** The undo job: ONE transaction under the company import lock. On failure the batch goes back to committed with error. */
export async function runUndoJob(req: CommitRequest): Promise<void> {
  const { tenantId, companyId, userId, batchId } = req;
  const jobCtx = jobLockContext(req);
  const run = () => db.transaction(async (tx) => {
    if (!(await tryCompanyImportLock(tx, companyId))) throw busy();
    // P35.1 review E-M3: as the commit job.
    await holdImportFenceExclusive(tx, companyId);
    const b = await loadBatch(tx, tenantId, companyId, batchId, true);
    const prior = (b.priorValues as BatchPriorValues | null) ?? {};
    setProgress(batchId, 'checking', 0, 3);
    // Lock the batch's transactions first, then look for blockers (review B2).
    const created = await loadCreatedSets(tx, tenantId, batchId, true);
    const { blockers, dead, kept } = keepUsedPayees(await findUndoBlockers(tx, tenantId, batchId, created, prior.stamps ?? {}), prior.createdPayees);
    if (blockers.length > 0) throw undoBlocked(blockers);
    // U-351: a payee the commit created that something else uses (or that was edited) stays, as the company's own.
    if (kept.length > 0) {
      created.contacts = created.contacts.filter((id) => !kept.includes(id));
      await tx.execute(sql`UPDATE contacts SET import_batch_id = NULL WHERE tenant_id = ${tenantId} AND import_batch_id = ${batchId}
        AND id = ANY(${`{${kept.join(',')}}`}::uuid[])`);
    }
    // The closed-period rule for every date the undo changes (the request's context; one audit row below).
    const dates = (await tx.execute(sql`SELECT DISTINCT txn_date::text AS d FROM transactions WHERE tenant_id = ${tenantId} AND import_batch_id = ${batchId}`)).rows as Array<{ d: string }>;
    for (const { d } of dates) await checkLockDate(tx, tenantId, d, companyId, undefined, { deferAudit: true });

    setProgress(batchId, 'deleting', 1, 3);
    const images = await beforeImages(tx, tenantId, created);
    await deleteBatchRows(tx, tenantId, created, dead);
    if (process.env['NODE_ENV'] === 'test' && __batchTestHooks.afterUndoDelete) {
      await __batchTestHooks.afterUndoDelete({ batchId });
    }

    setProgress(batchId, 'restoring', 2, 3);
    for (const [id, a] of Object.entries(prior.accounts ?? {})) {
      await tx.execute(sql`UPDATE accounts SET name = ${a.name}, account_type = ${a.accountType}, detail_type = ${a.detailType},
        description = ${a.description}, parent_id = ${a.parentId}, updated_at = now() WHERE tenant_id = ${tenantId} AND id = ${id}`);
    }
    for (const [id, a] of Object.entries(prior.adoptedSystemAccounts ?? {})) {
      await tx.execute(sql`UPDATE accounts SET system_tag = ${a.systemTag}, is_system = ${a.isSystem ?? false}, updated_at = now()
        WHERE tenant_id = ${tenantId} AND id = ${id}`);
    }
    // U-265 (Q-77): contacts the batch made 'both' go back to their kind, while still 'both'.
    for (const [id, c] of Object.entries(prior.contacts ?? {})) {
      await tx.execute(sql`UPDATE contacts SET contact_type = ${c.contactType}, updated_at = now()
        WHERE tenant_id = ${tenantId} AND id = ${id} AND contact_type = 'both'`);
    }
    if (prior.fiscalYearStartMonth !== undefined) {
      await tx.update(companies).set({ fiscalYearStartMonth: prior.fiscalYearStartMonth, updatedAt: new Date() })
        .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
    }
    // U-264: the counters open items with no number advanced go back, each
    // only while it still reads what the commit left (a number taken since,
    // or a prefix changed since, stays).
    const inv = prior.counters?.invoice;
    if (inv && inv.after !== null) {
      await tx.execute(sql`UPDATE companies SET invoice_next_number = ${inv.before}, updated_at = now()
        WHERE tenant_id = ${tenantId} AND id = ${companyId} AND invoice_next_number = ${inv.after}`);
    }
    // U-351: each bank account's check counter numbered imported checks moved, while it still reads `after`.
    for (const [acct, c] of Object.entries(prior.counters?.checks ?? {})) {
      if (c.after === null) continue;
      await tx.execute(c.before === null
        ? sql`UPDATE companies SET check_settings = check_settings #- ARRAY['nextCheckNumbers', ${acct}]::text[], updated_at = now()
            WHERE tenant_id = ${tenantId} AND id = ${companyId} AND (check_settings->'nextCheckNumbers'->>${acct}) = ${String(c.after)}`
        : sql`UPDATE companies SET check_settings = jsonb_set(check_settings, ARRAY['nextCheckNumbers', ${acct}]::text[], to_jsonb(${c.before}::int)),
              updated_at = now()
            WHERE tenant_id = ${tenantId} AND id = ${companyId} AND (check_settings->'nextCheckNumbers'->>${acct}) = ${String(c.after)}`);
    }
    const cm = prior.counters?.creditMemo;
    if (cm && cm.after !== null) {
      await tx.execute(cm.before === null
        ? sql`UPDATE companies SET document_numbers = CASE
              WHEN (document_numbers->'credit_memo') - 'next' = '{}'::jsonb THEN document_numbers - 'credit_memo'
              ELSE document_numbers #- '{credit_memo,next}' END, updated_at = now()
            WHERE tenant_id = ${tenantId} AND id = ${companyId} AND (document_numbers->'credit_memo'->>'next') = ${String(cm.after)}`
        : sql`UPDATE companies SET document_numbers = jsonb_set(document_numbers, '{credit_memo,next}', to_jsonb(${cm.before}::int)),
              updated_at = now()
            WHERE tenant_id = ${tenantId} AND id = ${companyId} AND (document_numbers->'credit_memo'->>'next') = ${String(cm.after)}`);
    }

    // One audit row per deleted record with its before-image, then one for the batch.
    const rows: Parameters<typeof auditLogMany>[1][number][] = [];
    for (const t of images.transactions as Array<Record<string, unknown>>) rows.push({ action: 'delete', entityType: 'transaction', entityId: String(t['id']), before: t, after: { importBatchUndo: batchId } });
    for (const [type, list] of [['account', images.accounts], ['contact', images.contacts], ['item', images.items], ['tag', images.tags], ['tag_group', images.tag_groups]] as const) {
      for (const r of list as Array<Record<string, unknown>>) rows.push({ action: 'delete', entityType: type, entityId: String(r['id']), before: r, after: { importBatchUndo: batchId } });
    }
    if (rows.length > 0) await auditLogMany(tenantId, rows, userId, tx);
    await auditBatchOverride(tx, req, 'undo');
    await auditLog(tenantId, 'update', 'import_batch', batchId, { status: 'committed' }, {
      status: 'undone', deleted: {
        transactions: created.txns.length, accounts: created.accounts.length, contacts: created.contacts.length,
        items: created.items.length, tags: created.tags.length, tagGroups: created.tagGroups.length,
        externalIds: created.externalIds.length,
      },
      removedLinks: {
        paymentApplications: dead.paymentApplications.length, billPaymentApplications: dead.billPaymentApplications.length,
        vendorCreditApplications: dead.vendorCreditApplications.length, depositLines: dead.depositLines.length, taxLines: dead.taxLines.length,
        settlementStampsCleared: dead.settlementLines,
      },
      backupRef: req.backupRef ?? null,
    }, userId, tx);

    // Sessions stay as the record, marked undone; their parsed rows go (privacy, S8).
    const sessionIds = (await tx.select({ id: importSessions.id }).from(importSessions).where(eq(importSessions.batchId, batchId))).map((s) => s.id);
    if (sessionIds.length > 0) {
      await tx.update(importSessions).set({ status: 'undone', activeCommit: false, updatedAt: new Date() }).where(inArray(importSessions.id, sessionIds));
      await tx.delete(importRows).where(inArray(importRows.sessionId, sessionIds));
    }
    const now = new Date();
    await tx.update(importBatches).set({
      status: 'undone', undoneAt: now, undoneBy: userId, updatedAt: now, error: null,
      result: { ...((b.result as Record<string, unknown> | null) ?? {}), undo: { backupRef: req.backupRef ?? null } } as never,
    }).where(eq(importBatches.id, batchId));
  });
  try {
    // U-310: the undo's own writes pass the import write fence for its company.
    await runAsImportJob({ tenantId, companyId, batchId }, () => runWithLockContext(jobCtx, run));
  } catch (e) {
    const err = errorOf(e, null);
    await db.update(importBatches).set({ status: 'committed', error: err as never, updatedAt: new Date() })
      .where(and(eq(importBatches.id, batchId), eq(importBatches.status, 'undoing')));
    throw toAppError(err, e);
  } finally {
    progressByBatch.delete(batchId);
    if (req.lockContext) clearLockContextSecrets(req.lockContext);
    clearLockContextSecrets(jobCtx);
  }
}

// ── Engine start ──────────────────────────────────────────────────

/**
 * On engine start (U-261): a batch left 'committing' by a crash or restart
 * is 'failed' (its transaction rolled back with the process), and one left
 * 'undoing' is 'committed' again. A batch whose company import lock is held
 * by a live transaction (another server process still running it) is left
 * alone. Returns how many batches were settled.
 */
export async function recoverInterruptedBatches(): Promise<number> {
  const stale = await db.select({ id: importBatches.id, tenantId: importBatches.tenantId, companyId: importBatches.companyId, status: importBatches.status })
    .from(importBatches).where(inArray(importBatches.status, ['committing', 'undoing']));
  return settleBatches(stale, 0, 'The engine stopped while this import was running; nothing was posted.');
}

/**
 * P31 review S6: a running state older than this, with no job in this
 * process and the company import lock free, is stale. The age keeps another
 * server process's batch alone in the moment between its claim and its job
 * taking the lock (a job holds the lock for as long as it runs).
 */
export const STALE_BATCH_AFTER_MS = 60_000;

/**
 * P31 review S6: settles a company's batches a job left 'committing' or
 * 'undoing' when its final status write failed (for example a lost
 * connection), the way the engine start does, so the company's imports are
 * not IMPORT_BUSY until a restart. Called before a commit or undo starts.
 */
export async function settleStaleBatches(tenantId: string, companyId: string): Promise<number> {
  const stale = await db.select({ id: importBatches.id, tenantId: importBatches.tenantId, companyId: importBatches.companyId, status: importBatches.status })
    .from(importBatches).where(and(
      eq(importBatches.tenantId, tenantId), eq(importBatches.companyId, companyId),
      inArray(importBatches.status, ['committing', 'undoing']),
      sql`${importBatches.updatedAt} < now() - make_interval(secs => ${STALE_BATCH_AFTER_MS / 1000})`,
    ));
  if (stale.length === 0) return 0;
  return settleBatches(stale, STALE_BATCH_AFTER_MS, 'The import stopped before it finished; nothing was posted.');
}

// U-310: a write refused for a batch a job left running is settled first (lost final status write).
setStaleImportSettler(settleStaleBatches);

/**
 * 'committing' -> 'failed' (IMPORT_INTERRUPTED), 'undoing' -> 'committed';
 * under the company import lock. U-310: a 'committing' batch's leftover rows
 * are deleted through the batch-row delete in the same transaction
 * (failCommittingBatch; no undo-blocker check), so the fence ends with zero
 * batch rows. An undo runs in one transaction, so 'undoing' left nothing.
 */
async function settleBatches(
  stale: Array<{ id: string; tenantId: string; companyId: string; status: string }>, minAgeMs: number, message: string,
): Promise<number> {
  let settled = 0;
  for (const s of stale) {
    if (progressByBatch.has(s.id)) continue;
    const done = await runAsImportJob({ tenantId: s.tenantId, companyId: s.companyId, batchId: s.id }, () => db.transaction(async (tx) => {
      if (!(await tryCompanyImportLock(tx, s.companyId))) return false;
      const [still] = await tx.select({ id: importBatches.id }).from(importBatches).where(and(
        eq(importBatches.id, s.id), eq(importBatches.status, s.status),
        minAgeMs > 0 ? sql`${importBatches.updatedAt} < now() - make_interval(secs => ${minAgeMs / 1000})` : undefined,
      )).for('update');
      if (!still) return false;
      if (s.status === 'committing') {
        return failCommittingBatch(s.tenantId, s.id, { status: 'failed', error: { code: 'IMPORT_INTERRUPTED', message } }, tx);
      }
      await tx.update(importBatches).set({ status: 'committed', updatedAt: new Date() }).where(eq(importBatches.id, s.id));
      return true;
    }));
    if (done) settled++;
  }
  return settled;
}
