// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Report Packs — pack CRUD, run creation, and transient-artifact reads.
// Tenant-scoped and audit-logged. Company is pinned on the pack.

import { and, eq, inArray, isNull, asc, desc, notExists, sql } from 'drizzle-orm';
import {
  MEMORIZED_REPORT_ID,
  PACK_MAX_COUNT,
  TAX_ESTIMATOR_REPORT_IDS,
  getReportDef,
  resolvePreset,
  reportPackItemOptionsSchema,
  type PeriodPreset,
  type ReportPackItemOptions,
  renderPackFilename,
} from '@kis-books/shared';
import { db, type Tx } from '../db/index.js';
import { reportPacks, reportPackItems, reportPackRuns, reportDefinitions, tenants, companies } from '../db/schema/index.js';
import { hiddenAccountIds } from './visibility.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { enqueueReportPack } from './extraction/queue.js';
import { getProviderForTenant } from './storage/storage-provider.factory.js';
import { tenantStorageKey } from './storage/storage-keys.js';
import { decryptBuffer, encryptBuffer } from '../utils/encryption.js';

// Transient PDF artifacts live for 60 minutes after a successful render.
const ARTIFACT_TTL_MS = 60 * 60 * 1000;
// R4-01: an artifact holding the Tax Estimate section (personal return information) is
// stored ENCRYPTED (utils/encryption.ts, AES-256-GCM; key suffix `.pdf.enc`) and kept for
// 15 minutes only — long enough to download what was just generated. It is a storage
// object, not a DB column, so it is not in the key-rotation sweep: an artifact that no
// longer decrypts (key rotated within its lifetime) answers 410 like an expired one.
const TAX_ARTIFACT_TTL_MS = 15 * 60 * 1000;
const ENCRYPTED_SUFFIX = '.enc';

/** Does this item list contain a Tax Estimator section (R4-01 gate)? */
export function hasTaxEstimateItem(items: ReadonlyArray<{ reportId: string }>): boolean {
  return items.some((i) => TAX_ESTIMATOR_REPORT_IDS.includes(i.reportId));
}

// How long to wait for the Redis queue to accept a job before falling back to
// inline generation. A healthy local Redis enqueues in well under this.
const ENQUEUE_TIMEOUT_MS = 2500;

export interface PackItemInput {
  reportId: string;
  options?: ReportPackItemOptions;
}

export interface CreatePackInput {
  name: string;
  description?: string | null;
  periodPreset?: PeriodPreset;
  customRangeStart?: string | null;
  customRangeEnd?: string | null;
  asOfMode?: 'range-end' | 'custom';
  asOfCustom?: string | null;
  defaultBasis?: 'accrual' | 'cash';
  defaultTagId?: string | null;
  coverPage?: boolean;
  toc?: boolean;
  pageNumbers?: boolean;
  pageFooter?: string | null;
  filenameTemplate?: string;
  onError?: 'skip' | 'fail';
  /** Optional SSARS-21 engagement letter rendered as the first pack section. */
  letterId?: string | null;
  items: PackItemInput[];
}

export interface UpdatePackInput extends CreatePackInput {
  /**
   * report-packs-memorized-v1: the pack's `updatedAt` as the caller read it.
   * When sent and the pack changed since, 409 STALE {updatedAt}. Optional
   * (the stamp is required only in desktop LAN mode, stale-required-v1).
   */
  expectedUpdatedAt?: string;
}

export interface CreateRunInput {
  rangeStart?: string;
  rangeEnd?: string;
  asOfDate?: string;
}

/** What the requester may see — recorded on the run for the worker. */
export interface RunPermissions {
  /** attachments:read — statement files and transaction attachments. */
  attachments: boolean;
  /** transactions:read — the Transaction Report section. */
  transactions: boolean;
  /**
   * Tax Estimator Phase 13: the requester passed the Tax Estimator gates (client 404,
   * TAX_ESTIMATOR_V1, tax_estimator resource, firm membership). The worker still
   * re-derives the firm scope from `requestedBy` at render time.
   */
  taxEstimate?: boolean;
  /** The requesting user (recorded on the run for the tax-estimate section). */
  requestedBy?: string | null;
}

type PackRow = typeof reportPacks.$inferSelect;
type PackItemRow = typeof reportPackItems.$inferSelect;
type PackRunRow = typeof reportPackRuns.$inferSelect;
/**
 * A pack item as read. `missing` (report-packs-memorized-v1): a memorized-report
 * item whose saved report was deleted (or never belonged to the pack's company);
 * false on every other item.
 */
export type PackItemView = PackItemRow & { missing: boolean; hiddenRefs?: true };
type Exec = typeof db | Tx;

/** Validate + normalize incoming pack items (membership, options, cap). */
function normalizeItems(items: PackItemInput[]): Array<{ reportId: string; options: ReportPackItemOptions }> {
  if (items.length > PACK_MAX_COUNT) {
    throw AppError.badRequest(`A report pack can contain at most ${PACK_MAX_COUNT} reports`, 'PACK_TOO_MANY_ITEMS');
  }
  return items.map((item, index) => {
    if (!getReportDef(item.reportId)) {
      throw AppError.badRequest(`Unknown report id: ${item.reportId}`, 'PACK_UNKNOWN_REPORT');
    }
    const options = reportPackItemOptionsSchema.parse(item.options ?? {});
    const memorized = item.reportId === MEMORIZED_REPORT_ID;
    if (memorized && !options.definitionId) {
      throw AppError.badRequest('Pick a memorized report for this section.', 'PACK_UNKNOWN_DEFINITION', { index });
    }
    if (!memorized && (options.definitionId !== undefined || options.ownPeriod !== undefined)) {
      throw AppError.badRequest('definitionId and ownPeriod apply only to a memorized-report section', 'VALIDATION_ERROR', { index });
    }
    return { reportId: item.reportId, options };
  });
}

/** The ids among `ids` that are live saved reports of the company. */
async function liveDefinitionIds(exec: Exec, tenantId: string, companyId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await exec.select({ id: reportDefinitions.id }).from(reportDefinitions).where(and(
    eq(reportDefinitions.tenantId, tenantId),
    eq(reportDefinitions.companyId, companyId),
    isNull(reportDefinitions.deletedAt),
    inArray(reportDefinitions.id, [...new Set(ids.map((i) => i.toLowerCase()))]),
  ));
  return new Set(rows.map((r) => r.id.toLowerCase()));
}

/**
 * Checks on what the items name (report-packs-memorized-v1): every
 * memorized-report section names a live saved report of the pack's company
 * (else 400 PACK_UNKNOWN_DEFINITION {index}), and no item names an account
 * hidden from the viewer (403 SENSITIVE_ACCOUNT; the pack routes serve
 * restricted viewers).
 */
async function assertItemRefs(
  exec: Exec,
  tenantId: string,
  companyId: string,
  items: ReadonlyArray<{ reportId: string; options: ReportPackItemOptions }>,
): Promise<void> {
  const wanted = items.flatMap((it, index) => (it.options.definitionId ? [{ index, id: it.options.definitionId }] : []));
  const live = await liveDefinitionIds(exec, tenantId, companyId, wanted.map((w) => w.id));
  const bad = wanted.find((w) => !live.has(w.id.toLowerCase()));
  if (bad) {
    throw AppError.badRequest('That memorized report no longer exists. Pick another one.', 'PACK_UNKNOWN_DEFINITION', { index: bad.index });
  }
  const accountIds = items.map((it) => it.options.accountId).filter((x): x is string => !!x);
  if (accountIds.length > 0) {
    const hidden = new Set(await hiddenAccountIds());
    if (accountIds.some((a) => hidden.has(a.toLowerCase()))) {
      throw AppError.forbidden('This pack names an account hidden for your role', 'SENSITIVE_ACCOUNT');
    }
  }
}

/** 403 for a change to a pack that names an account hidden from the viewer (U-33, as saved reports: Q-309). */
function sensitivePack(): AppError {
  return AppError.forbidden('This pack uses an account hidden for your role, so you can\'t change it.', 'SENSITIVE_DEFINITION');
}

/** Refuses a change (replace, delete, duplicate) to a pack whose stored items name an account hidden from the viewer. */
async function assertNoHiddenItemRefs(items: ReadonlyArray<{ optionsJson: unknown }>): Promise<void> {
  const named = items.map((it) => (it.optionsJson as ReportPackItemOptions | null)?.accountId).filter((x): x is string => !!x);
  if (named.length === 0) return;
  const hidden = new Set(await hiddenAccountIds());
  if (named.some((a) => hidden.has(a.toLowerCase()))) throw sensitivePack();
}

/** Mark memorized-report items whose saved report is gone (`missing`). */
async function withMissing(exec: Exec, tenantId: string, companyId: string, items: PackItemRow[]): Promise<PackItemView[]> {
  const ids = items
    .filter((it) => it.reportId === MEMORIZED_REPORT_ID)
    .map((it) => (it.optionsJson as ReportPackItemOptions | null)?.definitionId)
    .filter((x): x is string => typeof x === 'string');
  const live = await liveDefinitionIds(exec, tenantId, companyId, ids);
  // U-33: an account hidden from the viewer is never named in a reply; the item says hiddenRefs instead (and the
  // pack can't be changed by that viewer, assertNoHiddenItemRefs). Empty outside a request (the generator, jobs).
  const hidden = new Set(await hiddenAccountIds());
  return items.map((it) => {
    const options = (it.optionsJson ?? {}) as ReportPackItemOptions;
    const hiddenAccount = !!options.accountId && hidden.has(options.accountId.toLowerCase());
    const view: PackItemView = hiddenAccount
      ? { ...it, optionsJson: Object.fromEntries(Object.entries(options).filter(([k]) => k !== 'accountId')), missing: false, hiddenRefs: true }
      : { ...it, missing: false };
    if (it.reportId !== MEMORIZED_REPORT_ID) return view;
    const id = options.definitionId;
    return { ...view, missing: !(typeof id === 'string' && live.has(id.toLowerCase())) };
  });
}

/** The pack's stored items, unredacted (internal: copies and checks). */
async function storedItems(exec: Exec, packId: string): Promise<PackItemRow[]> {
  return exec.select().from(reportPackItems).where(eq(reportPackItems.packId, packId)).orderBy(asc(reportPackItems.sortOrder));
}

/** 409 STALE when `expected` is sent and is not the pack's `updatedAt`. */
function assertNotStale(row: { updatedAt: Date }, expected: string | null | undefined): void {
  if (expected === undefined || expected === null) return;
  const wanted = Date.parse(expected);
  if (Number.isNaN(wanted) || row.updatedAt.getTime() !== wanted) {
    throw AppError.conflict(
      'Someone else changed this pack. Reload it to see their changes.',
      'STALE',
      { updatedAt: row.updatedAt.toISOString() },
    );
  }
}

// updatedAt moves forward by at least a millisecond on every change, so a
// stamp read as JSON (millisecond precision) always tells two versions apart.
const NEXT_UPDATED_AT = sql`date_trunc('milliseconds', greatest(clock_timestamp(), ${reportPacks.updatedAt} + interval '1 millisecond'))`;

/**
 * `includeTaxEstimate: false` (callers outside the Tax Estimator gates, R4-01) leaves out
 * every pack that contains the Tax Estimate section, so its configuration (the taxpayer
 * id) is not listed to them.
 */
export async function listPacks(
  tenantId: string,
  companyId: string,
  opts: { includeTaxEstimate?: boolean } = {},
): Promise<Array<PackRow & { itemCount: number }>> {
  const includeTax = opts.includeTaxEstimate ?? true;
  const rows = await db
    .select({
      pack: reportPacks,
      itemCount: sql<number>`count(${reportPackItems.id})::int`,
    })
    .from(reportPacks)
    .leftJoin(reportPackItems, eq(reportPackItems.packId, reportPacks.id))
    .where(and(
      eq(reportPacks.tenantId, tenantId),
      eq(reportPacks.companyId, companyId),
      isNull(reportPacks.deletedAt),
      includeTax ? undefined : notExists(
        db.select({ one: sql`1` }).from(reportPackItems)
          .where(and(eq(reportPackItems.packId, reportPacks.id), inArray(reportPackItems.reportId, [...TAX_ESTIMATOR_REPORT_IDS]))),
      ),
    ))
    .groupBy(reportPacks.id)
    .orderBy(desc(reportPacks.updatedAt));
  return rows.map((r) => ({ ...r.pack, itemCount: r.itemCount }));
}

async function loadPackOrThrow(tenantId: string, id: string): Promise<PackRow> {
  const pack = await db.query.reportPacks.findFirst({
    where: and(eq(reportPacks.id, id), eq(reportPacks.tenantId, tenantId), isNull(reportPacks.deletedAt)),
  });
  if (!pack) throw AppError.notFound('Report pack not found');
  return pack;
}

/** The live pack, locked FOR UPDATE in `tx` (404 when missing or deleted). */
async function lockPackOrThrow(tx: Tx, tenantId: string, id: string): Promise<PackRow> {
  const [pack] = await tx.select().from(reportPacks)
    .where(and(eq(reportPacks.id, id), eq(reportPacks.tenantId, tenantId), isNull(reportPacks.deletedAt)))
    .for('update')
    .limit(1);
  if (!pack) throw AppError.notFound('Report pack not found');
  return pack;
}

export async function getPack(
  tenantId: string,
  id: string,
): Promise<PackRow & { items: PackItemView[] }> {
  const pack = await loadPackOrThrow(tenantId, id);
  const items = await db.select().from(reportPackItems)
    .where(eq(reportPackItems.packId, id))
    .orderBy(asc(reportPackItems.sortOrder));
  return { ...pack, items: await withMissing(db, tenantId, pack.companyId, items) };
}

function packValues(companyId: string, input: CreatePackInput) {
  return {
    companyId,
    name: input.name,
    description: input.description ?? null,
    periodPreset: input.periodPreset ?? 'this-month',
    customRangeStart: input.customRangeStart ?? null,
    customRangeEnd: input.customRangeEnd ?? null,
    asOfMode: input.asOfMode ?? 'range-end',
    asOfCustom: input.asOfCustom ?? null,
    defaultBasis: input.defaultBasis ?? 'accrual',
    defaultTagId: input.defaultTagId ?? null,
    coverPage: input.coverPage ?? true,
    toc: input.toc ?? true,
    pageNumbers: input.pageNumbers ?? true,
    pageFooter: (input.pageFooter && input.pageFooter.trim()) ? input.pageFooter.trim() : null,
    filenameTemplate: input.filenameTemplate ?? '{pack}-{date}',
    onError: input.onError ?? 'skip',
    letterId: input.letterId ?? null,
  };
}

async function insertItems(packId: string, items: Array<{ reportId: string; options: ReportPackItemOptions }>, exec: Exec = db): Promise<void> {
  if (items.length === 0) return;
  await exec.insert(reportPackItems).values(
    items.map((it, i) => ({ packId, sortOrder: i, reportId: it.reportId, optionsJson: it.options })),
  );
}

export async function createPack(
  tenantId: string,
  companyId: string,
  userId: string,
  input: CreatePackInput,
): Promise<PackRow & { items: PackItemView[] }> {
  const items = normalizeItems(input.items);
  await assertItemRefs(db, tenantId, companyId, items);
  const pack = await db.transaction(async (tx) => {
    const [row] = await tx.insert(reportPacks).values({
      tenantId,
      createdBy: userId,
      ...packValues(companyId, input),
    }).returning();
    await insertItems(row!.id, items, tx);
    await auditLog(tenantId, 'create', 'report_pack', row!.id, null, row, userId, tx);
    return row!;
  });
  return getPack(tenantId, pack.id);
}

export async function updatePack(
  tenantId: string,
  id: string,
  userId: string,
  input: UpdatePackInput,
): Promise<PackRow & { items: PackItemView[] }> {
  const items = normalizeItems(input.items);
  // One transaction with the pack row locked: the stale check, the update and
  // the item replace are one change (report-packs-memorized-v1).
  await db.transaction(async (tx) => {
    const before = await lockPackOrThrow(tx, tenantId, id);
    assertNotStale(before, input.expectedUpdatedAt);
    await assertNoHiddenItemRefs(await storedItems(tx, id));
    await assertItemRefs(tx, tenantId, before.companyId, items);
    const [updated] = await tx.update(reportPacks)
      .set({ ...packValues(before.companyId, input), updatedAt: NEXT_UPDATED_AT as unknown as Date })
      .where(and(eq(reportPacks.id, id), eq(reportPacks.tenantId, tenantId)))
      .returning();
    // Replace items (reorder) — delete then re-insert in the new order.
    await tx.delete(reportPackItems).where(eq(reportPackItems.packId, id));
    await insertItems(id, items, tx);
    await auditLog(tenantId, 'update', 'report_pack', id, before, updated, userId, tx);
  });
  return getPack(tenantId, id);
}

/** `expectedUpdatedAt` (optional): 409 STALE when the pack changed since it was read. */
export async function softDeletePack(tenantId: string, id: string, userId: string, expectedUpdatedAt?: string | null): Promise<void> {
  await db.transaction(async (tx) => {
    const before = await lockPackOrThrow(tx, tenantId, id);
    assertNotStale(before, expectedUpdatedAt);
    await assertNoHiddenItemRefs(await storedItems(tx, id));
    await tx.update(reportPacks)
      .set({ deletedAt: new Date() })
      .where(and(eq(reportPacks.id, id), eq(reportPacks.tenantId, tenantId)));
    await auditLog(tenantId, 'delete', 'report_pack', id, before, null, userId, tx);
  });
}

export async function duplicatePack(
  tenantId: string,
  id: string,
  userId: string,
): Promise<PackRow & { items: PackItemView[] }> {
  const source = { ...(await loadPackOrThrow(tenantId, id)), items: await storedItems(db, id) };
  await assertNoHiddenItemRefs(source.items);
  const [pack] = await db.insert(reportPacks).values({
    tenantId,
    createdBy: userId,
    companyId: source.companyId,
    name: `${source.name} (copy)`,
    description: source.description,
    periodPreset: source.periodPreset,
    customRangeStart: source.customRangeStart,
    customRangeEnd: source.customRangeEnd,
    asOfMode: source.asOfMode,
    asOfCustom: source.asOfCustom,
    defaultBasis: source.defaultBasis,
    defaultTagId: source.defaultTagId,
    coverPage: source.coverPage,
    toc: source.toc,
    pageNumbers: source.pageNumbers,
    pageFooter: source.pageFooter,
    filenameTemplate: source.filenameTemplate,
    onError: source.onError,
    letterId: source.letterId,
  }).returning();
  if (source.items.length > 0) {
    await db.insert(reportPackItems).values(
      source.items.map((it) => ({
        packId: pack!.id,
        sortOrder: it.sortOrder,
        reportId: it.reportId,
        optionsJson: it.optionsJson,
      })),
    );
  }
  await auditLog(tenantId, 'create', 'report_pack', pack!.id, null, pack, userId);
  return getPack(tenantId, pack!.id);
}

/** Resolve the concrete {rangeStart,rangeEnd,asOfDate} a run will use. */
function resolveRunDates(pack: PackRow, input: CreateRunInput): { rangeStart: string; rangeEnd: string; asOfDate: string } {
  let rangeStart = input.rangeStart;
  let rangeEnd = input.rangeEnd;
  if (!rangeStart || !rangeEnd) {
    if (pack.periodPreset === 'custom') {
      rangeStart = rangeStart ?? pack.customRangeStart ?? '';
      rangeEnd = rangeEnd ?? pack.customRangeEnd ?? '';
    } else {
      const resolved = resolvePreset(pack.periodPreset as PeriodPreset);
      rangeStart = rangeStart ?? resolved.start;
      rangeEnd = rangeEnd ?? resolved.end;
    }
  }
  if (!rangeStart || !rangeEnd) {
    throw AppError.badRequest('Report pack has no resolvable date range; supply rangeStart/rangeEnd', 'PACK_NO_RANGE');
  }
  const asOfDate = input.asOfDate
    ?? (pack.asOfMode === 'custom' ? (pack.asOfCustom ?? rangeEnd) : rangeEnd);
  return { rangeStart, rangeEnd, asOfDate };
}

export async function createRun(
  tenantId: string,
  companyId: string,
  packId: string,
  userId: string,
  input: CreateRunInput,
  permissions: RunPermissions = { attachments: false, transactions: false },
): Promise<PackRunRow> {
  const pack = await loadPackOrThrow(tenantId, packId);
  const { rangeStart, rangeEnd, asOfDate } = resolveRunDates(pack, input);
  const [run] = await db.insert(reportPackRuns).values({
    packId,
    tenantId,
    companyId,
    rangeStart,
    rangeEnd,
    asOfDate,
    status: 'queued',
    progress: 0,
    allowAttachments: permissions.attachments,
    allowTransactions: permissions.transactions,
    allowTaxEstimate: permissions.taxEstimate ?? false,
    requestedBy: permissions.requestedBy ?? null,
  }).returning();
  // Prefer the background worker (Redis-backed queue) so the heavy multi-render
  // stays off the request path. But appliance deployments may not run a
  // separate worker/Redis — if the queue can't be reached within a short
  // window, fall back to generating inline in THIS API process (fire-and-
  // forget; the client polls run status) so the run still completes instead of
  // dead-ending on "worker/Redis unavailable".
  let queued = false;
  try {
    await Promise.race([
      enqueueReportPack({ runId: run!.id, tenantId }),
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('enqueue timeout')), ENQUEUE_TIMEOUT_MS);
        t.unref?.();
      }),
    ]);
    queued = true;
    // Enqueue succeeds even when no worker consumes the queue (worker
    // container down / older image). Without this the run would sit 'queued'
    // forever and the UI poll would never finish.
    scheduleReportPackWatchdog(run!.id);
  } catch (err) {
    console.warn(`[report-pack] queue unavailable for run ${run!.id}; generating inline:`, err instanceof Error ? err.message : err);
  }
  if (!queued) {
    void (async () => {
      try {
        const { generateReportPackRun } = await import('./report-pack-generate.service.js');
        await generateReportPackRun(run!.id);
      } catch (genErr) {
        // generateReportPackRun marks the run failed on throw; log for ops.
        console.error(`[report-pack] inline generation failed for run ${run!.id}:`, genErr);
      }
    })();
  }
  await auditLog(tenantId, 'create', 'report_pack_run', run!.id, null, run, userId);
  return run!;
}

// Grace period before the API takes over a run no worker has claimed. A
// healthy idle worker claims within a second or two; the worker renders one
// pack at a time, so a run queued behind a long render is also taken over —
// the claim is a compare-and-swap, so the two can never both render it.
// Mirrors the statement-parse and bill-capture watchdogs.
export const REPORT_PACK_WATCHDOG_MS = 30_000;

function scheduleReportPackWatchdog(runId: string): void {
  const timer = setTimeout(() => { void runReportPackWatchdog(runId); }, REPORT_PACK_WATCHDOG_MS);
  // Don't keep the event loop alive on shutdown for a pending watchdog.
  timer.unref?.();
}

/** Generate in-process a run that is still 'queued' (no worker claimed it). */
export async function runReportPackWatchdog(runId: string): Promise<void> {
  try {
    const run = await db.query.reportPackRuns.findFirst({
      where: eq(reportPackRuns.id, runId),
      columns: { status: true },
    });
    if (run?.status !== 'queued') return;
    console.warn(`[report-pack] no worker claimed run ${runId} within ${REPORT_PACK_WATCHDOG_MS}ms; generating inline`);
    const { generateReportPackRun } = await import('./report-pack-generate.service.js');
    await generateReportPackRun(runId, { onlyIfQueued: true });
  } catch (err) {
    // generateReportPackRun marks the run failed on throw; log for ops.
    console.error(`[report-pack] watchdog generation failed for run ${runId}:`, err);
  }
}

export async function getRun(tenantId: string, runId: string): Promise<PackRunRow> {
  const run = await db.query.reportPackRuns.findFirst({
    where: and(eq(reportPackRuns.id, runId), eq(reportPackRuns.tenantId, tenantId)),
  });
  if (!run) throw AppError.notFound('Report pack run not found');
  return run;
}

/** The report ids of a pack's items (R4-01 gate on runs: is the pack tax-bearing?). */
export async function packItemReportIds(packId: string): Promise<string[]> {
  const rows = await db.select({ reportId: reportPackItems.reportId }).from(reportPackItems).where(eq(reportPackItems.packId, packId));
  return rows.map((r) => r.reportId);
}

/**
 * Store a run's merged PDF. `encrypt` (a run carrying the Tax Estimate section) stores
 * AES-256-GCM ciphertext under `<runId>.pdf.enc`. Returns the storage key and expiry.
 */
export async function storeRunArtifact(
  tenantId: string,
  runId: string,
  pdf: Buffer,
  opts: { encrypt: boolean },
): Promise<{ key: string; expiresAt: Date; byteSize: number }> {
  const key = reportPackArtifactKey(tenantId, runId, opts.encrypt);
  const body = opts.encrypt ? Buffer.from(encryptBuffer(pdf), 'utf8') : pdf;
  const provider = await getProviderForTenant(tenantId);
  await provider.upload(key, body, {
    fileName: `${runId}.pdf${opts.encrypt ? ENCRYPTED_SUFFIX : ''}`,
    mimeType: opts.encrypt ? 'application/octet-stream' : 'application/pdf',
    sizeBytes: body.length,
  });
  return { key, expiresAt: new Date(Date.now() + (opts.encrypt ? TAX_ARTIFACT_TTL_MS : ARTIFACT_TTL_MS)), byteSize: pdf.length };
}

/** Read the transient PDF for download. Throws 410 if expired/swept. */
export async function readRunArtifact(
  tenantId: string,
  runId: string,
): Promise<{ buffer: Buffer; filename: string; pageCount: number | null }> {
  const run = await getRun(tenantId, runId);
  if (run.status !== 'succeeded' && run.status !== 'partial') {
    throw AppError.badRequest(`Report pack run is not ready (status: ${run.status})`, 'PACK_RUN_NOT_READY');
  }
  if (!run.transientKey || !run.expiresAt || run.expiresAt.getTime() <= Date.now()) {
    throw new AppError(410, 'Report pack PDF has expired; regenerate it', 'PACK_ARTIFACT_EXPIRED');
  }
  const pack = await db.query.reportPacks.findFirst({ where: eq(reportPacks.id, run.packId) });
  const provider = await getProviderForTenant(tenantId);
  const stored = await provider.download(run.transientKey);
  let buffer = stored;
  if (run.transientKey.endsWith(ENCRYPTED_SUFFIX)) {
    try {
      buffer = decryptBuffer(stored.toString('utf8'));
    } catch {
      throw new AppError(410, 'Report pack PDF can no longer be read; regenerate it', 'PACK_ARTIFACT_EXPIRED');
    }
  }
  const [tenant, company] = await Promise.all([
    db.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { name: true } }),
    db.query.companies.findFirst({
      where: and(eq(companies.tenantId, tenantId), eq(companies.id, run.companyId)),
      columns: { businessName: true },
    }),
  ]);
  const filename = renderPackFilename(pack?.filenameTemplate, {
    pack: pack?.name ?? 'report-pack',
    tenant: tenant?.name ?? null,
    company: company?.businessName ?? null,
    rangeStart: run.rangeStart,
    rangeEnd: run.rangeEnd,
    asOfDate: run.asOfDate,
  });
  return { buffer, filename, pageCount: run.pageCount };
}

/** Storage key for a run's transient artifact (shared with the worker); `.pdf.enc` when encrypted. */
export function reportPackArtifactKey(tenantId: string, runId: string, encrypted = false): string {
  return tenantStorageKey(tenantId, 'reports', 'packs', 'transient', `${runId}.pdf${encrypted ? ENCRYPTED_SUFFIX : ''}`);
}

export { ARTIFACT_TTL_MS, TAX_ARTIFACT_TTL_MS };
