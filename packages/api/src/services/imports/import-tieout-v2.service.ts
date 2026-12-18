// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Tie-out of a staged-package import (U-309, imports-tieout-v2; ClientLedger
 * P35.1). For qbd_sdk batches; P31 batch kinds keep import-tieout.service's
 * tie-out (v1) unchanged.
 *
 * The package's `controls` rows are the source's own figures; the books are
 * the whole company (the batch went into an empty company, U-310). Every
 * figure is an exact decimal string, every difference carries the source ids
 * (translated through the external id map, U-275) and the engine record id,
 * never a name.
 *
 * Control dates: every fiscal year-end from the one containing the package's
 * first date up to before its last date (L), then L (the fiscal year start
 * month of the company). A batch with a cutoffDate (imports-cutoff-v1) starts
 * at cutoff - 1 instead: the documents it carries are dated earlier, its
 * opening entries on cutoff - 1. Checks, per date where they apply:
 *
 *   required (verify refuses unless every one is `match`):
 *   - whole_company: the company had no transactions at commit.
 *   - trial_balance (every date): per account, trial balance presentation
 *     (balance sheet cumulative, income and expense fiscal year to date,
 *     earlier years' income in the retained earnings account), debit − credit.
 *     Source accounts that became one engine account are one row (all their
 *     ids in sourceKeys); the inventory asset accounts and "Inventory before
 *     conversion" are one group (entityKind account_group, group inventory).
 *   - ar_aging / ap_aging (every date): open A/R per customer (debit
 *     positive) and open A/P per vendor (credit positive); a job's row rolls
 *     up to its customer (the external id map, else the row's parentKey).
 *   - inventory (L): per item, quantity and value (earlier dates are not
 *     compared: slice A keeps no per-item history before L).
 *   - open_doc (L): per document (key = source transaction id), its open
 *     balance in the open-items sign (A/R debit positive, A/P credit
 *     positive); names each document that differs. With a cutoff, also at
 *     cutoff - 1 when the package supplies open_doc rows dated then.
 *   - sales_tax_owed (L): per agency (the parentKey of the staged per-item
 *     rows, the agency vendor's source id), accrual basis.
 *   - sales_tax_unassigned (L): Sales Tax Payable not owed to an agency:
 *     books = the Sales Tax Payable balance − Σ owed; source = −Σ trial
 *     balance controls of the source accounts that are Sales Tax Payable −
 *     Σ sales_tax_liability controls. So owed + unassigned = the balance on
 *     both sides.
 *   - reconciled (latest date per account): Σ (debit − credit) of the lines
 *     in completed reconciliations per bank or card account.
 *   - digest (L): per transaction, the SHA-256 of the canonical form
 *     (packages/shared/src/utils/import-digest.ts) of what posted, against
 *     the staged digest control by source transaction id.
 *   - outside_entries (L): transactions of the company not from this batch
 *     dated on or before L (must be none).
 *   information (never gating): txn_count (per source type and date), cash_pl
 *   (cash-basis profit and loss per account for the fiscal year to each date,
 *   income credit − debit, expenses debit − credit; not_comparable on a
 *   batch with a cutoff; required on a batch with options.cashBasisCheck and
 *   no cutoff, U-333), and `info`.
 *
 * Status per check and date: match | differs | not_supplied. not_supplied:
 * the package has no row of the check's control kind on that date while the
 * books have something to compare (an empty side on both is a match); a
 * required check not supplied is code TIEOUT_CONTROL_MISSING and blocks
 * verify like a difference.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { sql, type SQL } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
import { db, type DbOrTx } from '../../db/index.js';
import { AppError } from '../../utils/errors.js';
import { arOpenItemsAsOf } from '../ar-open-items.js';
import { apOpenItemsAsOf } from '../ap-open-items.js';
import { getFiscalYearStart, cashBasisLinesWith, executeCashBasis } from '../report.service.js';
import { inventoryAssetAccountIds, QBD_SDK_PACKAGE_KIND } from './imports.service.js';
import type { importBatches, importSessions } from '../../db/schema/index.js';

const BaseDecimal = DecimalLib.default || DecimalLib;
const Decimal = BaseDecimal.clone({ precision: 40, rounding: BaseDecimal.ROUND_HALF_UP });
type Dec = InstanceType<typeof Decimal>;

type BatchRow = typeof importBatches.$inferSelect;
type SessionRow = typeof importSessions.$inferSelect;

/**
 * Where the tie-out reads: one read transaction with nested loops and JIT off (as executeCashBasis), else the pool.
 * Right after a large commit the tables' statistics are stale and the planner's nested loops took 30-40 s for one
 * check on 10,000 transactions (under 0.3 s once analyzed); hash joins keep every check fast either way.
 */
const readStore = new AsyncLocalStorage<DbOrTx>();
const X = (): DbOrTx => readStore.getStore() ?? db;

/**
 * P35.1 review E-S4: the statement timeout of the tie-out's read transaction (SET LOCAL), so one run can not hold a
 * connection without bound. Mutable for tests only.
 */
export const tieoutLimits = { statementTimeoutMs: 120_000 };

/** Test hook (NODE_ENV=test only): runs first inside the tie-out's read transaction, under its timeout. */
export const __tieoutReadTestHooks: { inReads?: (tx: DbOrTx) => Promise<void> } = {};

/**
 * P35.1 review E-S4: with lockBatchId, one tie-out run per batch at a time (a transaction-scoped advisory lock on
 * the batch; 409 IMPORT_BUSY {batchId, operation: tieout} while another runs). A statement over the timeout is 503
 * TIEOUT_TIMEOUT {batchId?, timeoutMs}.
 */
export async function withTieoutReads<T>(fn: () => Promise<T>, opts: { lockBatchId?: string } = {}): Promise<T> {
  try {
    return await db.transaction(async (tx) => {
      if (opts.lockBatchId) {
        const r = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`import-tieout:${opts.lockBatchId}`}, 0)) AS ok`);
        if ((r.rows as Array<{ ok: boolean }>)[0]?.ok !== true) {
          throw AppError.conflict('The tie-out of this import is already running. Try again when it has finished.', 'IMPORT_BUSY',
            { batchId: opts.lockBatchId, operation: 'tieout' });
        }
      }
      await tx.execute(sql`SELECT set_config('enable_nestloop', 'off', true), set_config('jit', 'off', true),
        set_config('statement_timeout', ${String(tieoutLimits.statementTimeoutMs)}, true)`);
      if (process.env['NODE_ENV'] === 'test' && __tieoutReadTestHooks.inReads) await __tieoutReadTestHooks.inReads(tx);
      return readStore.run(tx, fn);
    });
  } catch (e) {
    const code = (e as { code?: unknown; cause?: { code?: unknown } } | null)?.cause?.code ?? (e as { code?: unknown } | null)?.code;
    if (code === '57014') {
      throw new AppError(503, 'The tie-out took too long. Try again later.', 'TIEOUT_TIMEOUT', {
        ...(opts.lockBatchId ? { batchId: opts.lockBatchId } : {}), timeoutMs: tieoutLimits.statementTimeoutMs,
      });
    }
    throw e;
  }
}

export const TIEOUT_V2_CHECKS = [
  'whole_company', 'trial_balance', 'ar_aging', 'ap_aging', 'inventory', 'open_doc', 'sales_tax_owed', 'sales_tax_unassigned',
  'reconciled', 'digest', 'outside_entries', 'txn_count', 'cash_pl',
] as const;
export type TieoutV2CheckName = typeof TIEOUT_V2_CHECKS[number];
const INFORMATIONAL = new Set<TieoutV2CheckName>(['txn_count', 'cash_pl']);

export type TieoutV2Status = 'match' | 'differs' | 'not_supplied' | 'not_comparable';
export type TieoutV2EntityKind = 'account' | 'account_group' | 'contact' | 'agency' | 'item' | 'transaction';
export type TieoutV2Reason = 'differs' | 'books_only' | 'source_only' | 'unresolved_key' | 'duplicate_control';

export interface TieoutV2Difference {
  check: TieoutV2CheckName;
  asOf: string;
  /** The source ids of the compared record (a key set: every source id that became it), sorted. */
  sourceKeys: string[];
  entityKind: TieoutV2EntityKind | null;
  entityId: string | null;
  /** inventory: the inventory asset accounts and "Inventory before conversion". */
  group: 'inventory' | null;
  reason: TieoutV2Reason;
  sourceExact: string | null;
  booksExact: string | null;
  diffExact: string | null;
  sourceQuantity?: string | null;
  booksQuantity?: string | null;
  quantityDiff?: string | null;
  sourceCount?: number | null;
  booksCount?: number | null;
  /** digest: the transaction's date in the books, the books digest and its canonical string (ids, never names). */
  date?: string | null;
  booksSha256?: string | null;
  sourceSha256?: string | null;
  booksCanonical?: string | null;
}

export interface TieoutV2Date {
  asOf: string;
  status: TieoutV2Status;
  /** Rows of the check's control kind on this date. */
  sourceRows: number;
  sourceTotalExact: string | null;
  booksTotalExact: string | null;
  differenceCount: number;
}

export interface TieoutV2Check {
  check: TieoutV2CheckName;
  required: boolean;
  status: TieoutV2Status;
  /** TIEOUT_CONTROL_MISSING when a date is not supplied; else null. */
  code: string | null;
  dates: TieoutV2Date[];
  differenceCount: number;
  /** The first differences (TIEOUT_V2_LIST_LIMIT), by date then source key. */
  differences: TieoutV2Difference[];
  truncated: boolean;
}

export interface TieoutV2KeySet { entityKind: 'account' | 'contact' | 'tag'; entityId: string; group: 'inventory' | null; sourceKeys: string[] }

export interface TieoutV2Info {
  /** Staged rows read, per control kind. */
  controlRows: Record<string, number>;
  /** Sales Tax Payable lines (dated on or before L) of transactions with no sales tax rows or payment lines (U-276 review M1). */
  salesTaxPayableWithoutTaxRows: { count: number; amountExact: string };
  /** From the commit: reconciled lines left uncleared because the source only cleared them, and the opening reconciliations. */
  clearedNotReconciled: number | null;
  openingReconciliations: { accounts: number; lines: number; otherAccountLines: number } | null;
  /** "Inventory before conversion" at L: the source's own gap between its inventory asset and its valuation. */
  historyInventoryAtLast: { accountId: string; booksExact: string } | null;
  /** Transactions of the company not from this batch (any date): the entries a restore would lose. */
  entriesNotFromImport: number;
  /** Engine records several source records became (the digest's key sets); single-id records are left out. */
  keySets: TieoutV2KeySet[];
}

export interface TieoutV2 {
  version: 2;
  batchId: string;
  /** L, the package's last date. */
  asOf: string;
  /** The first date the control dates count from: cutoff - 1 with a cutoff, else the package's first date. */
  firstDate: string | null;
  /** imports-cutoff-v1: the batch's history cutoff, null without one. */
  cutoffDate: string | null;
  /** U-315: the digest version the digest check compared (the batch's digestVersion; 1 when it has none). */
  digestVersion: 1 | 2 | 3;
  computedAt: string;
  books: 'company' | 'batch';
  fiscalYearStartMonth: number;
  controlDates: Array<{ asOf: string; fiscalYearEnd: boolean }>;
  checks: TieoutV2Check[];
  info: TieoutV2Info;
  /** Differences of the required checks. */
  differenceCount: number;
  /** (check, date) pairs of required checks not supplied. */
  missingCount: number;
  /** True only when every required check matches at every date. */
  allZero: boolean;
  verifiedAt: string | null;
  /**
   * P35.1 review E-S4: stored only (never answered; publicTieout strips it): the engine ids of every transaction the
   * digest and open_doc checks found different, which the drill-down (GET .../transactions?check=) reads instead of
   * computing the tie-out again.
   */
  drillDown?: { digest: string[]; open_doc: string[] };
}

/** A tie-out as answered: without the stored drill-down lists. */
export function publicTieout<T extends object>(t: T): T {
  if (!('drillDown' in t)) return t;
  const { drillDown: _d, ...rest } = t as T & { drillDown?: unknown };
  return rest as T;
}

export const TIEOUT_V2_LIST_LIMIT = 100;

/** Test hook (NODE_ENV=test only): milliseconds per section of the last computeTieoutV2 (the perf test reports them). */
export const __tieoutV2Timings: Record<string, number> = {};
let mark = 0;
const lap = (name: string) => {
  if (process.env['NODE_ENV'] !== 'test') return;
  const now = Date.now();
  __tieoutV2Timings[name] = (__tieoutV2Timings[name] ?? 0) + (now - mark);
  mark = now;
};

const ZERO = new Decimal(0);
const D = (x: unknown): Dec => new Decimal(x === null || x === undefined || x === '' ? '0' : String(x));
/** Exact, at least 2 places. */
const fmt = (d: Dec): string => d.toFixed(Math.max(2, d.decimalPlaces()));
const fmtQ = (d: Dec): string => d.toFixed(Math.max(0, d.decimalPlaces()));
const byUtf8 = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const SQL_ESC = (x: SQL) => sql`replace(replace(replace(replace(replace(${x}, '%', '%25'), '|', '%7C'), ';', '%3B'), ',', '%2C'), '+', '%2B')`;

/** U-315: the digest version a batch compares (options.digestVersion; absent, as on every batch before it: 1). U-331: 3. */
export function batchDigestVersion(b: { options: unknown }): 1 | 2 | 3 {
  const v = ((b.options as { digestVersion?: number } | null) ?? {}).digestVersion;
  return v === 2 || v === 3 ? v : 1;
}

// ── Dates ─────────────────────────────────────────────────────────

function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** The last day of the fiscal year containing `d`. */
export function fiscalYearEnd(d: string, startMonth: number): string {
  const y = Number(d.slice(0, 4));
  const m = Number(d.slice(5, 7));
  const endMonth = startMonth <= 1 ? 12 : startMonth - 1;
  const year = m > endMonth ? y + 1 : y;
  return addDays(`${endMonth === 12 ? year + 1 : year}-${String(endMonth === 12 ? 1 : endMonth + 1).padStart(2, '0')}-01`, -1);
}

/** The first day of the fiscal year containing `d`. */
function fiscalYearStart(d: string, startMonth: number): string {
  return addDays(fiscalYearEnd(addDays(fiscalYearEnd(d, startMonth), -366), startMonth), 1);
}

/** Every fiscal year-end from the one containing `first` up to before `last`, then `last`. */
export function controlDates(first: string | null, last: string, startMonth: number): Array<{ asOf: string; fiscalYearEnd: boolean }> {
  const out: Array<{ asOf: string; fiscalYearEnd: boolean }> = [];
  if (first) {
    for (let e = fiscalYearEnd(first, startMonth); e < last; e = fiscalYearEnd(addDays(e, 1), startMonth)) out.push({ asOf: e, fiscalYearEnd: true });
  }
  out.push({ asOf: last, fiscalYearEnd: fiscalYearEnd(last, startMonth) === last });
  return out;
}

// ── Controls and the external id map ──────────────────────────────

interface Control { kind: string; asOf: string; key: string; parentKey: string | null; amount: string | null; quantity: string | null; count: number | null }

async function loadControls(sessionId: string): Promise<Control[]> {
  const r = await X().execute(sql`
    SELECT e->>'kind' AS kind, e->>'asOf' AS as_of, e->>'key' AS key, e->>'parentKey' AS parent_key, e->>'amount' AS amount,
      e->>'quantity' AS quantity, (e->>'count')::bigint AS count
    FROM import_rows r CROSS JOIN LATERAL jsonb_array_elements(r.data->'rows') e
    WHERE r.session_id = ${sessionId}::uuid AND r.data->>'type' = 'controls' AND e->>'kind' <> 'digest'
    ORDER BY r.row_no`);
  return (r.rows as Array<Record<string, string | number | null>>).map((x) => ({
    kind: String(x['kind']), asOf: String(x['as_of']), key: String(x['key']), parentKey: (x['parent_key'] as string | null) ?? null,
    amount: (x['amount'] as string | null) ?? null, quantity: (x['quantity'] as string | null) ?? null,
    count: x['count'] === null || x['count'] === undefined ? null : Number(x['count']),
  }));
}

interface Scope { tenantId: string; companyId: string; sourceSystem: string; sourceScope: string }
type ListKind = 'account' | 'contact' | 'item' | 'tag';

/** The external id map of the batch's scope for list records: source id -> entity, entity -> its source ids. */
class ExtMap {
  readonly toEntity = new Map<ListKind, Map<string, string>>();
  readonly toSource = new Map<string, string[]>();

  static async load(s: Scope): Promise<ExtMap> {
    const m = new ExtMap();
    const r = await X().execute(sql`
      SELECT DISTINCT entity_kind, entity_id::text AS entity_id, source_id FROM import_external_ids
      WHERE tenant_id = ${s.tenantId} AND company_id = ${s.companyId} AND source_system = ${s.sourceSystem}
        AND source_scope = ${s.sourceScope} AND entity_kind IN ('account', 'contact', 'item', 'tag')`);
    for (const x of r.rows as Array<{ entity_kind: ListKind; entity_id: string; source_id: string }>) {
      let k = m.toEntity.get(x.entity_kind);
      if (!k) m.toEntity.set(x.entity_kind, (k = new Map()));
      k.set(x.source_id, x.entity_id);
      const key = `${x.entity_kind}:${x.entity_id}`;
      m.toSource.set(key, [...(m.toSource.get(key) ?? []), x.source_id]);
    }
    for (const [k, v] of m.toSource) m.toSource.set(k, v.sort(byUtf8));
    return m;
  }

  entity(kind: ListKind, sourceId: string | null | undefined): string | null {
    return sourceId ? (this.toEntity.get(kind)?.get(sourceId) ?? null) : null;
  }

  sources(kind: ListKind, entityId: string | null): string[] {
    return entityId ? (this.toSource.get(`${kind}:${entityId}`) ?? []) : [];
  }
}

/** Transaction external ids of the scope for the given engine ids or source ids. */
async function txnSources(s: Scope, opts: { entityIds?: string[]; sourceIds?: string[] }): Promise<Array<{ entityId: string; sourceId: string; sourceType: string }>> {
  const ids = opts.entityIds ?? [];
  const src = opts.sourceIds ?? [];
  if (ids.length === 0 && src.length === 0) return [];
  const r = await X().execute(sql`
    SELECT entity_id::text AS entity_id, source_id, source_type FROM import_external_ids
    WHERE tenant_id = ${s.tenantId} AND company_id = ${s.companyId} AND source_system = ${s.sourceSystem}
      AND source_scope = ${s.sourceScope} AND entity_kind = 'transaction'
      AND (entity_id = ANY(${pgUuids(ids)}::uuid[]) OR source_id = ANY(${pgTexts(src)}::text[]))`);
  return (r.rows as Array<{ entity_id: string; source_id: string; source_type: string }>).map((x) => ({
    entityId: x.entity_id, sourceId: x.source_id, sourceType: x.source_type,
  }));
}

const pgTexts = (xs: string[]) => `{${xs.map((x) => `"${x.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
const pgUuids = (xs: string[]) => `{${xs.filter((x) => /^[0-9a-f-]{36}$/i.test(x)).join(',')}}`;

// ── Building a check ──────────────────────────────────────────────

interface Side { amount: Dec; quantity?: Dec | null; count?: number | null }
interface Group { entityKind: TieoutV2EntityKind | null; entityId: string | null; group: 'inventory' | null; sourceKeys: Set<string>; reason?: TieoutV2Reason }

class CheckBuilder {
  readonly dates: TieoutV2Date[] = [];
  readonly diffs: TieoutV2Difference[] = [];
  /** required: overrides the check's default (U-333: cash_pl on a batch with options.cashBasisCheck). */
  constructor(readonly check: TieoutV2CheckName, private readonly requiredOverride?: boolean) {}

  /**
   * Compares the source and books sides of one date, keyed by group. supplied: the package has rows of the kind on
   * this date. withQuantity: quantities are compared too.
   */
  compare(asOf: string, rows: number, groups: Map<string, Group>, source: Map<string, Side>, books: Map<string, Side>, withQuantity = false): void {
    let st = ZERO, bt = ZERO, n = 0;
    const keys = new Set([...source.keys(), ...books.keys()]);
    const booksSomething = [...books.values()].some((b) => !b.amount.isZero() || (withQuantity && b.quantity && !b.quantity.isZero()));
    if (rows === 0 && booksSomething) {
      for (const b of books.values()) bt = bt.plus(b.amount);
      this.dates.push({ asOf, status: 'not_supplied', sourceRows: 0, sourceTotalExact: null, booksTotalExact: fmt(bt), differenceCount: 0 });
      return;
    }
    for (const k of keys) {
      const s = source.get(k);
      const b = books.get(k);
      const sa = s?.amount ?? ZERO, ba = b?.amount ?? ZERO;
      st = st.plus(sa);
      bt = bt.plus(ba);
      const sq = s?.quantity ?? ZERO, bq = b?.quantity ?? ZERO;
      const amountOff = !sa.equals(ba);
      const qtyOff = withQuantity && !sq.equals(bq);
      const g = groups.get(k);
      const unresolved = g?.reason === 'unresolved_key';
      if (!amountOff && !qtyOff && !unresolved) continue;
      if (unresolved && sa.isZero() && !qtyOff && (!withQuantity || sq.isZero())) continue;
      n++;
      this.diffs.push({
        check: this.check, asOf, sourceKeys: [...(g?.sourceKeys ?? [])].sort(byUtf8), entityKind: g?.entityKind ?? null, entityId: g?.entityId ?? null,
        group: g?.group ?? null, reason: g?.reason ?? (!s ? 'books_only' : !b ? 'source_only' : 'differs'),
        sourceExact: fmt(sa), booksExact: fmt(ba), diffExact: fmt(ba.minus(sa)),
        ...(withQuantity ? { sourceQuantity: fmtQ(sq), booksQuantity: fmtQ(bq), quantityDiff: fmtQ(bq.minus(sq)) } : {}),
        ...(s?.count !== undefined || b?.count !== undefined ? { sourceCount: s?.count ?? null, booksCount: b?.count ?? null } : {}),
      });
    }
    this.dates.push({
      asOf, status: n > 0 ? 'differs' : 'match', sourceRows: rows, sourceTotalExact: fmt(st), booksTotalExact: fmt(bt), differenceCount: n,
    });
  }

  /** Lists pushed already in their order (by date in the books, then source id) are kept so. */
  private presorted = false;

  /** A date with a computed status (no per-key comparison). */
  push(d: TieoutV2Date, diffs: TieoutV2Difference[] = []): void {
    this.dates.push(d);
    this.diffs.push(...diffs);
    if (diffs.length > 0) this.presorted = true;
  }

  build(): TieoutV2Check {
    const required = this.requiredOverride ?? !INFORMATIONAL.has(this.check);
    const status: TieoutV2Status = this.dates.some((d) => d.status === 'not_supplied') ? 'not_supplied'
      : this.dates.some((d) => d.status === 'differs') ? 'differs'
        : this.dates.length > 0 && this.dates.every((d) => d.status === 'not_comparable') ? 'not_comparable' : 'match';
    const differenceCount = this.dates.reduce((s, d) => s + d.differenceCount, 0);
    const sorted = this.presorted ? this.diffs : this.diffs.slice().sort((a, b) => a.asOf.localeCompare(b.asOf)
      || byUtf8(a.sourceKeys.join('+'), b.sourceKeys.join('+')) || String(a.entityId).localeCompare(String(b.entityId)));
    return {
      check: this.check, required, status, code: status === 'not_supplied' ? 'TIEOUT_CONTROL_MISSING' : null, dates: this.dates,
      differenceCount, differences: sorted.slice(0, TIEOUT_V2_LIST_LIMIT), truncated: sorted.length > TIEOUT_V2_LIST_LIMIT,
    };
  }
}

const add = (m: Map<string, Side>, k: string, amount: Dec, quantity?: Dec | null, count?: number | null) => {
  const e = m.get(k);
  m.set(k, {
    amount: (e?.amount ?? ZERO).plus(amount),
    ...(quantity !== undefined ? { quantity: (e?.quantity ?? ZERO).plus(quantity ?? ZERO) } : {}),
    ...(count !== undefined ? { count: (e?.count ?? 0) + (count ?? 0) } : {}),
  });
};

// ── Books side ────────────────────────────────────────────────────

/** Trial balance per account as of asOf (balance sheet cumulative, P&L from fyStart); prior = earlier P&L (debit − credit). */
async function trialBalance(tenantId: string, companyId: string, asOf: string, fyStart: string): Promise<{ nets: Map<string, Dec>; prior: Dec }> {
  const r = await X().execute(sql`
    SELECT jl.account_id::text AS id,
      COALESCE(SUM(CASE WHEN a.account_type IN ('asset', 'liability', 'equity') OR t.txn_date >= ${fyStart}::date
        THEN jl.debit - jl.credit ELSE 0 END), 0)::text AS net,
      COALESCE(SUM(CASE WHEN a.account_type NOT IN ('asset', 'liability', 'equity') AND t.txn_date < ${fyStart}::date
        THEN jl.debit - jl.credit ELSE 0 END), 0)::text AS prior
    FROM journal_lines jl
    JOIN transactions t ON t.id = jl.transaction_id AND t.tenant_id = jl.tenant_id
    JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
    WHERE jl.tenant_id = ${tenantId} AND t.company_id = ${companyId} AND t.status = 'posted' AND t.basis <> 'cash'
      AND jl.is_void_reversal = false AND t.txn_date <= ${asOf}::date
    GROUP BY jl.account_id`);
  const nets = new Map<string, Dec>();
  let prior = ZERO;
  for (const x of r.rows as Array<{ id: string; net: string; prior: string }>) {
    nets.set(x.id, D(x.net));
    prior = prior.plus(D(x.prior));
  }
  return { nets, prior };
}

interface DigestRow { id: string | null; sourceId: string; date: string | null; booksSha: string | null; sourceSha: string | null; dup: boolean; canonical: string | null }

/**
 * The digest comparison in one statement: the books digest of every transaction of the batch that has a source
 * transaction id, full-joined with the staged digest controls. Answers the counts and the mismatches (all of them
 * when `ids`, else the first `limit` by date and source id).
 */
export async function digestComparison(
  s: Scope, batchId: string, sessionId: string, historyInventoryId: string | null, inventoryAccountIds: string[], limit: number | null,
  withIds = false, version: 1 | 2 | 3 = 1,
): Promise<{ books: number; staged: number; mismatches: number; rows: DigestRow[]; ids: string[] }> {
  const esc = (x: SQL) => SQL_ESC(x);
  const r = await X().execute(version !== 1 ? digestV2Sql(s, batchId, sessionId, historyInventoryId, inventoryAccountIds, limit, withIds, version) : sql`
    WITH ext AS (
      SELECT entity_kind, entity_id, source_id, source_type FROM import_external_ids
      WHERE tenant_id = ${s.tenantId} AND company_id = ${s.companyId} AND source_system = ${s.sourceSystem} AND source_scope = ${s.sourceScope}
    ),
    ks AS (
      SELECT entity_kind, entity_id, string_agg(${esc(sql`source_id`)}, '+' ORDER BY source_id COLLATE "C") AS k
      FROM (SELECT DISTINCT entity_kind, entity_id, source_id FROM ext WHERE entity_kind IN ('account', 'contact', 'tag')) e
      GROUP BY entity_kind, entity_id
    ),
    inv AS (
      SELECT string_agg(${esc(sql`source_id`)}, '+' ORDER BY source_id COLLATE "C") AS k
      FROM (SELECT DISTINCT source_id FROM ext WHERE entity_kind = 'account' AND entity_id = ANY(${pgUuids(inventoryAccountIds)}::uuid[])) e
    ),
    akey AS (
      SELECT entity_id, k FROM ks WHERE entity_kind = 'account'
      UNION ALL SELECT ${historyInventoryId}::uuid, (SELECT k FROM inv) WHERE ${historyInventoryId}::uuid IS NOT NULL
    ),
    tx AS (
      SELECT t.id, t.txn_date, t.txn_number, t.status, e.source_id, e.source_type
      FROM transactions t JOIN ext e ON e.entity_kind = 'transaction' AND e.entity_id = t.id
      WHERE t.tenant_id = ${s.tenantId} AND t.company_id = ${s.companyId} AND t.import_batch_id = ${batchId}::uuid
    ),
    rec AS (
      SELECT DISTINCT rl.journal_line_id FROM reconciliation_lines rl
      JOIN reconciliations r ON r.id = rl.reconciliation_id
      WHERE r.tenant_id = ${s.tenantId} AND r.company_id = ${s.companyId} AND r.status = 'complete' AND rl.is_cleared = true
    ),
    ln AS (
      SELECT jl.transaction_id,
        COALESCE(ak.k, '') || ',' || COALESCE(ck.k, '') || ',' || COALESCE(tk.k, '') || ',' ||
        (CASE WHEN (jl.debit - jl.credit) = round(jl.debit - jl.credit, 2) THEN round(jl.debit - jl.credit, 2)::text
              ELSE trim_scale(jl.debit - jl.credit)::text END) || ',' ||
        (CASE WHEN rec.journal_line_id IS NULL THEN '0' ELSE '1' END) AS line
      FROM journal_lines jl
      JOIN tx ON tx.id = jl.transaction_id
      LEFT JOIN akey ak ON ak.entity_id = jl.account_id
      LEFT JOIN ks ck ON ck.entity_kind = 'contact' AND ck.entity_id = jl.contact_id
      LEFT JOIN ks tk ON tk.entity_kind = 'tag' AND tk.entity_id = jl.tag_id
      LEFT JOIN rec ON rec.journal_line_id = jl.id
      WHERE jl.tenant_id = ${s.tenantId} AND jl.is_void_reversal = false AND jl.debit - jl.credit <> 0
    ),
    agg AS (SELECT transaction_id, string_agg(line, ';' ORDER BY line COLLATE "C") AS lines FROM ln GROUP BY transaction_id),
    books AS (
      SELECT tx.id, tx.source_id, tx.txn_date,
        'v1|' || ${esc(sql`tx.source_id`)} || '|' || ${esc(sql`tx.source_type`)} || '|' || to_char(tx.txn_date, 'YYYY-MM-DD') || '|'
          || ${esc(sql`COALESCE(tx.txn_number, '')`)} || '|' || (CASE WHEN tx.status = 'void' THEN 'V' ELSE 'P' END) || '|'
          || (CASE WHEN tx.status = 'void' THEN '' ELSE COALESCE(agg.lines, '') END) AS canonical
      FROM tx LEFT JOIN agg ON agg.transaction_id = tx.id
    ),
    bd AS (SELECT id, source_id, txn_date, canonical, encode(sha256(convert_to(canonical, 'UTF8')), 'hex') AS sha FROM books),
    staged AS (
      SELECT e->>'key' AS key, min(lower(e->>'sha256')) AS sha, count(*)::int AS n, count(DISTINCT lower(e->>'sha256'))::int AS shas
      FROM import_rows r CROSS JOIN LATERAL jsonb_array_elements(r.data->'rows') e
      WHERE r.session_id = ${sessionId}::uuid AND r.data->>'type' = 'controls' AND e->>'kind' = 'digest'
      GROUP BY e->>'key'
    ),
    cmp AS (
      SELECT bd.id::text AS id, COALESCE(bd.source_id, st.key) AS source_id, to_char(bd.txn_date, 'YYYY-MM-DD') AS date,
        bd.sha AS books_sha, st.sha AS source_sha, COALESCE(st.shas > 1, false) AS dup, bd.canonical
      FROM bd FULL JOIN staged st ON st.key = bd.source_id
      WHERE bd.id IS NULL OR st.key IS NULL OR st.shas > 1 OR st.sha IS DISTINCT FROM bd.sha
    )
    SELECT (SELECT count(*)::int FROM bd) AS books, (SELECT count(*)::int FROM staged) AS staged, (SELECT count(*)::int FROM cmp) AS mismatches,
      ${withIds ? sql`COALESCE((SELECT json_agg(id ORDER BY id) FROM cmp WHERE id IS NOT NULL), '[]'::json)` : sql`'[]'::json`} AS ids,
      COALESCE((SELECT json_agg(x) FROM (SELECT * FROM cmp ORDER BY date NULLS LAST, source_id COLLATE "C"
        ${limit === null ? sql`` : sql`LIMIT ${limit}`}) x), '[]'::json) AS rows`);
  const row = (r.rows as Array<{ books: number; staged: number; mismatches: number; ids: string[]; rows: Array<Record<string, unknown>> }>)[0]!;
  return {
    books: row.books, staged: row.staged, mismatches: row.mismatches, ids: row.ids,
    rows: row.rows.map((x) => ({
      id: (x['id'] as string | null) ?? null, sourceId: String(x['source_id']), date: (x['date'] as string | null) ?? null,
      booksSha: (x['books_sha'] as string | null) ?? null, sourceSha: (x['source_sha'] as string | null) ?? null,
      dup: x['dup'] === true, canonical: (x['canonical'] as string | null) ?? null,
    })),
  };
}

/**
 * U-315 (imports-digest-v2): the digest comparison of a batch whose digestVersion is 2. As version 1's statement, with
 * each line's item key set and posted quantity (trim_scale, "" when none) between its class and its amount, and the
 * "v2|" prefix. Every key set (account, contact, tag, item, the inventory group) comes from this batch's external id
 * rows only, so a later batch that maps more source ids to the same record never changes this batch's digests.
 *
 * U-331 (imports-digest-v3): version 3 is the same statement with the prefix "v3|". The purchase-line name rule is the
 * commit's (what posted), so the books side needs no name logic.
 */
function digestV2Sql(
  s: Scope, batchId: string, sessionId: string, historyInventoryId: string | null, inventoryAccountIds: string[], limit: number | null,
  withIds: boolean, version: 2 | 3 = 2,
): SQL {
  const prefix = sql.raw(version === 3 ? `'v3|'` : `'v2|'`);
  const esc = (x: SQL) => SQL_ESC(x);
  return sql`
    WITH ext AS (
      SELECT entity_kind, entity_id, source_id, source_type, import_batch_id FROM import_external_ids
      WHERE tenant_id = ${s.tenantId} AND company_id = ${s.companyId} AND source_system = ${s.sourceSystem} AND source_scope = ${s.sourceScope}
    ),
    -- This batch's rows; a record it has none for (its keys were kept from an earlier batch of the scope by
    -- recordExternalIds, not re-stamped) takes the scope's rows for it.
    mine AS (
      SELECT * FROM ext WHERE import_batch_id = ${batchId}::uuid
      UNION ALL
      SELECT e.* FROM ext e WHERE e.import_batch_id IS DISTINCT FROM ${batchId}::uuid AND NOT EXISTS (
        SELECT 1 FROM ext m WHERE m.import_batch_id = ${batchId}::uuid AND m.entity_kind = e.entity_kind AND m.entity_id = e.entity_id)
    ),
    ks AS (
      SELECT entity_kind, entity_id, string_agg(${esc(sql`source_id`)}, '+' ORDER BY source_id COLLATE "C") AS k
      FROM (SELECT DISTINCT entity_kind, entity_id, source_id FROM mine WHERE entity_kind IN ('account', 'contact', 'tag', 'item')) e
      GROUP BY entity_kind, entity_id
    ),
    inv AS (
      SELECT string_agg(${esc(sql`source_id`)}, '+' ORDER BY source_id COLLATE "C") AS k
      FROM (SELECT DISTINCT source_id FROM mine WHERE entity_kind = 'account' AND entity_id = ANY(${pgUuids(inventoryAccountIds)}::uuid[])) e
    ),
    akey AS (
      SELECT entity_id, k FROM ks WHERE entity_kind = 'account'
      UNION ALL SELECT ${historyInventoryId}::uuid, (SELECT k FROM inv) WHERE ${historyInventoryId}::uuid IS NOT NULL
    ),
    tx AS (
      SELECT t.id, t.txn_date, t.txn_number, t.status, e.source_id, e.source_type
      FROM transactions t JOIN ext e ON e.entity_kind = 'transaction' AND e.entity_id = t.id
      WHERE t.tenant_id = ${s.tenantId} AND t.company_id = ${s.companyId} AND t.import_batch_id = ${batchId}::uuid
    ),
    rec AS (
      SELECT DISTINCT rl.journal_line_id FROM reconciliation_lines rl
      JOIN reconciliations r ON r.id = rl.reconciliation_id
      WHERE r.tenant_id = ${s.tenantId} AND r.company_id = ${s.companyId} AND r.status = 'complete' AND rl.is_cleared = true
    ),
    ln AS (
      SELECT jl.transaction_id,
        COALESCE(ak.k, '') || ',' || COALESCE(ck.k, '') || ',' || COALESCE(tk.k, '') || ',' || COALESCE(ik.k, '') || ',' ||
        COALESCE(trim_scale(jl.quantity)::text, '') || ',' ||
        (CASE WHEN (jl.debit - jl.credit) = round(jl.debit - jl.credit, 2) THEN round(jl.debit - jl.credit, 2)::text
              ELSE trim_scale(jl.debit - jl.credit)::text END) || ',' ||
        (CASE WHEN rec.journal_line_id IS NULL THEN '0' ELSE '1' END) AS line
      FROM journal_lines jl
      JOIN tx ON tx.id = jl.transaction_id
      LEFT JOIN akey ak ON ak.entity_id = jl.account_id
      LEFT JOIN ks ck ON ck.entity_kind = 'contact' AND ck.entity_id = jl.contact_id
      LEFT JOIN ks tk ON tk.entity_kind = 'tag' AND tk.entity_id = jl.tag_id
      LEFT JOIN ks ik ON ik.entity_kind = 'item' AND ik.entity_id = jl.item_id
      LEFT JOIN rec ON rec.journal_line_id = jl.id
      WHERE jl.tenant_id = ${s.tenantId} AND jl.is_void_reversal = false AND jl.debit - jl.credit <> 0
    ),
    agg AS (SELECT transaction_id, string_agg(line, ';' ORDER BY line COLLATE "C") AS lines FROM ln GROUP BY transaction_id),
    books AS (
      SELECT tx.id, tx.source_id, tx.txn_date,
        ${prefix} || ${esc(sql`tx.source_id`)} || '|' || ${esc(sql`tx.source_type`)} || '|' || to_char(tx.txn_date, 'YYYY-MM-DD') || '|'
          || ${esc(sql`COALESCE(tx.txn_number, '')`)} || '|' || (CASE WHEN tx.status = 'void' THEN 'V' ELSE 'P' END) || '|'
          || (CASE WHEN tx.status = 'void' THEN '' ELSE COALESCE(agg.lines, '') END) AS canonical
      FROM tx LEFT JOIN agg ON agg.transaction_id = tx.id
    ),
    bd AS (SELECT id, source_id, txn_date, canonical, encode(sha256(convert_to(canonical, 'UTF8')), 'hex') AS sha FROM books),
    staged AS (
      SELECT e->>'key' AS key, min(lower(e->>'sha256')) AS sha, count(*)::int AS n, count(DISTINCT lower(e->>'sha256'))::int AS shas
      FROM import_rows r CROSS JOIN LATERAL jsonb_array_elements(r.data->'rows') e
      WHERE r.session_id = ${sessionId}::uuid AND r.data->>'type' = 'controls' AND e->>'kind' = 'digest'
      GROUP BY e->>'key'
    ),
    cmp AS (
      SELECT bd.id::text AS id, COALESCE(bd.source_id, st.key) AS source_id, to_char(bd.txn_date, 'YYYY-MM-DD') AS date,
        bd.sha AS books_sha, st.sha AS source_sha, COALESCE(st.shas > 1, false) AS dup, bd.canonical
      FROM bd FULL JOIN staged st ON st.key = bd.source_id
      WHERE bd.id IS NULL OR st.key IS NULL OR st.shas > 1 OR st.sha IS DISTINCT FROM bd.sha
    )
    SELECT (SELECT count(*)::int FROM bd) AS books, (SELECT count(*)::int FROM staged) AS staged, (SELECT count(*)::int FROM cmp) AS mismatches,
      ${withIds ? sql`COALESCE((SELECT json_agg(id ORDER BY id) FROM cmp WHERE id IS NOT NULL), '[]'::json)` : sql`'[]'::json`} AS ids,
      COALESCE((SELECT json_agg(x) FROM (SELECT * FROM cmp ORDER BY date NULLS LAST, source_id COLLATE "C"
        ${limit === null ? sql`` : sql`LIMIT ${limit}`}) x), '[]'::json) AS rows`;
}

/**
 * The document types whose open balance the source reports per document: an open item of another type (a journal
 * entry's A/R line, an unapplied payment) is compared only when the package has a control for it (the aging per name
 * covers it either way).
 */
const OPEN_DOC_TYPES = new Set(['invoice', 'credit_memo', 'bill', 'vendor_credit']);

/** Per transaction, the open A/R (debit positive) plus open A/P (credit positive) as of asOf, and its type. */
async function openByTxn(tenantId: string, companyId: string, asOf: string): Promise<Map<string, { amount: Dec; type: string }>> {
  const out = new Map<string, { amount: Dec; type: string }>();
  const put = (id: string, type: string, v: string) => out.set(id, { amount: (out.get(id)?.amount ?? ZERO).plus(D(v)), type });
  for (const o of await arOpenItemsAsOf(X(), { tenantId, companyId, asOf })) put(o.txnId, o.txnType, o.openExact);
  for (const o of await apOpenItemsAsOf(X(), { tenantId, companyId, asOf })) put(o.txnId, o.txnType, o.openExact);
  return out;
}

export interface TieoutV2Context {
  scope: Scope;
  batchId: string;
  pkg: SessionRow;
  lastDate: string;
  historyInventoryId: string | null;
  inventoryAccountIds: string[];
}

/** What the drill-down and the tie-out share: the package session, L, the history account and the inventory asset accounts. */
export async function tieoutV2Context(b: BatchRow, sessions: SessionRow[]): Promise<TieoutV2Context | null> {
  const pkg = sessions.find((s) => s.kind === QBD_SDK_PACKAGE_KIND);
  if (!pkg || !pkg.dateTo) return null;
  const options = (b.options as { sourceScope?: string } | null) ?? {};
  const result = (b.result as Record<string, unknown> | null) ?? {};
  const history = (result['historyAccounts'] as { inventory?: string | null } | undefined) ?? {};
  return {
    scope: { tenantId: b.tenantId, companyId: b.companyId, sourceSystem: b.sourceSystem, sourceScope: options.sourceScope ?? '' },
    batchId: b.id, pkg, lastDate: pkg.dateTo, historyInventoryId: history.inventory ?? null,
    inventoryAccountIds: await inventoryAssetAccountIds(X(), b.tenantId, b.companyId),
  };
}

/** The engine ids of the documents whose open balance at L differs from the open_doc controls (the drill-down). */
export async function openDocDifferences(
  ctx: TieoutV2Context, controls?: Control[], asOf: string = ctx.lastDate,
): Promise<{ diffs: TieoutV2Difference[]; rows: number; booksSomething: boolean }> {
  const { scope } = ctx;
  const ctl = (controls ?? await loadControls(ctx.pkg.id)).filter((c) => c.kind === 'open_doc' && c.asOf === asOf);
  const open = await openByTxn(scope.tenantId, scope.companyId, asOf);
  const maps = await txnSources(scope, { entityIds: [...open.keys()], sourceIds: ctl.map((c) => c.key) });
  const bySource = new Map(maps.map((m) => [m.sourceId, m.entityId]));
  const byEntity = new Map(maps.map((m) => [m.entityId, m.sourceId]));
  const groups = new Map<string, Group>();
  const source = new Map<string, Side>();
  const books = new Map<string, Side>();
  for (const c of ctl) {
    const id = bySource.get(c.key) ?? null;
    const k = id ?? `?${c.key}`;
    groups.set(k, { entityKind: 'transaction', entityId: id, group: null, sourceKeys: new Set([c.key]), ...(id ? {} : { reason: 'unresolved_key' as const }) });
    add(source, k, D(c.amount));
  }
  let booksSomething = false;
  for (const [id, v] of open) {
    if (v.amount.isZero() || (!groups.has(id) && !OPEN_DOC_TYPES.has(v.type))) continue;
    booksSomething = true;
    if (!groups.has(id)) {
      const sid = byEntity.get(id);
      groups.set(id, { entityKind: 'transaction', entityId: id, group: null, sourceKeys: new Set(sid ? [sid] : []) });
    }
    add(books, id, v.amount);
  }
  const cb = new CheckBuilder('open_doc');
  cb.compare(asOf, ctl.length, groups, source, books);
  return { diffs: cb.diffs, rows: ctl.length, booksSomething };
}

// ── Compute ───────────────────────────────────────────────────────

export async function computeTieoutV2(b: BatchRow, sessions: SessionRow[]): Promise<TieoutV2> {
  return withTieoutReads(() => computeIn(b, sessions), { lockBatchId: b.id });
}

async function computeIn(b: BatchRow, sessions: SessionRow[]): Promise<TieoutV2> {
  mark = Date.now();
  for (const k of Object.keys(__tieoutV2Timings)) delete __tieoutV2Timings[k];
  const ctx = await tieoutV2Context(b, sessions);
  const { tenantId, companyId, id: batchId } = b;
  const fyMonth = await getFiscalYearStart(tenantId, companyId);
  const lastDate = ctx?.lastDate ?? null;
  const cutoff = ((b.options as { cutoffDate?: string } | null) ?? {}).cutoffDate ?? null;
  const firstDate = cutoff ? addDays(cutoff, -1) : (ctx?.pkg.dateFrom ?? null);
  const checks: TieoutV2Check[] = [];
  const whole = new CheckBuilder('whole_company');
  const L = lastDate ?? '0001-01-01';
  whole.push({
    asOf: L, status: b.companyWasEmpty === true ? 'match' : 'differs', sourceRows: 0, sourceTotalExact: null, booksTotalExact: null,
    differenceCount: b.companyWasEmpty === true ? 0 : 1,
  });
  checks.push(whole.build());
  const dates = lastDate ? controlDates(firstDate, lastDate, fyMonth) : [];
  // imports-cutoff-v1: cutoff - 1 (the opening date) is always a control date, also when the company's fiscal year
  // start month is no longer the one the cutoff was checked against.
  const opening = cutoff ? addDays(cutoff, -1) : null;
  if (opening && lastDate && opening < lastDate && !dates.some((d) => d.asOf === opening)) {
    dates.push({ asOf: opening, fiscalYearEnd: fiscalYearEnd(opening, fyMonth) === opening });
    dates.sort((a, b) => a.asOf.localeCompare(b.asOf));
  }
  const info: TieoutV2Info = {
    controlRows: {}, salesTaxPayableWithoutTaxRows: { count: 0, amountExact: '0.00' }, clearedNotReconciled: null, openingReconciliations: null,
    historyInventoryAtLast: null, entriesNotFromImport: 0, keySets: [],
  };
  if (!ctx || !lastDate) {
    // No staged package (never staged, or its rows are gone): every required check is not supplied.
    for (const name of TIEOUT_V2_CHECKS.filter((c) => c !== 'whole_company')) {
      const cb = new CheckBuilder(name);
      cb.push({ asOf: L, status: 'not_supplied', sourceRows: 0, sourceTotalExact: null, booksTotalExact: null, differenceCount: 0 });
      checks.push(cb.build());
    }
    return finish(b, L, firstDate, fyMonth, dates, checks, info);
  }
  const { scope } = ctx;
  const drill: { digest: string[]; open_doc: string[] } = { digest: [], open_doc: [] };
  const controls = await loadControls(ctx.pkg.id);
  for (const c of controls) info.controlRows[c.kind] = (info.controlRows[c.kind] ?? 0) + 1;
  const ext = await ExtMap.load(scope);
  lap('controls');
  const at = (kind: string, asOf: string) => controls.filter((c) => c.kind === kind && c.asOf === asOf);

  // Accounts: the inventory group, retained earnings, Sales Tax Payable.
  const inv = new Set(ctx.inventoryAccountIds);
  if (ctx.historyInventoryId) inv.add(ctx.historyInventoryId);
  const acctRows = await X().execute(sql`SELECT id::text AS id, system_tag FROM accounts
    WHERE tenant_id = ${tenantId} AND (company_id = ${companyId} OR company_id IS NULL) AND system_tag IN ('retained_earnings', 'sales_tax_payable')
    ORDER BY created_at, id`);
  const tagged = acctRows.rows as Array<{ id: string; system_tag: string }>;
  const re = tagged.find((x) => x.system_tag === 'retained_earnings')?.id ?? null;
  const stpIds = new Set(tagged.filter((x) => x.system_tag === 'sales_tax_payable').map((x) => x.id));
  const accountGroup = (accountId: string): string => (inv.has(accountId) ? 'inventory' : accountId);
  const accountMeta = (gk: string): Group => (gk === 'inventory'
    ? { entityKind: 'account_group', entityId: null, group: 'inventory', sourceKeys: new Set([...inv].flatMap((id) => ext.sources('account', id))) }
    : { entityKind: 'account', entityId: gk, group: null, sourceKeys: new Set(ext.sources('account', gk)) });

  // ── Trial balance, every date ──
  const tb = new CheckBuilder('trial_balance');
  let stpBooksAtL = ZERO;
  let historyAtL: Dec | null = null;
  for (const d of dates) {
    const fyStart = fiscalYearStart(d.asOf, fyMonth);
    const { nets, prior } = await trialBalance(tenantId, companyId, d.asOf, fyStart);
    if (!prior.isZero() && re) nets.set(re, (nets.get(re) ?? ZERO).plus(prior));
    const groups = new Map<string, Group>();
    const source = new Map<string, Side>();
    const books = new Map<string, Side>();
    for (const [id, n] of nets) {
      const gk = accountGroup(id);
      if (!groups.has(gk)) groups.set(gk, accountMeta(gk));
      add(books, gk, n);
    }
    if (!prior.isZero() && !re) {
      groups.set('?retained', { entityKind: null, entityId: null, group: null, sourceKeys: new Set() });
      add(books, '?retained', prior);
    }
    const rows = at('trial_balance', d.asOf);
    for (const c of rows) {
      const id = ext.entity('account', c.key);
      const gk = id ? accountGroup(id) : `?${c.key}`;
      if (!groups.has(gk)) groups.set(gk, id ? accountMeta(gk) : { entityKind: 'account', entityId: null, group: null, sourceKeys: new Set([c.key]), reason: 'unresolved_key' });
      add(source, gk, D(c.amount));
    }
    tb.compare(d.asOf, rows.length, groups, source, books);
    if (d.asOf === lastDate) {
      for (const id of stpIds) stpBooksAtL = stpBooksAtL.plus(nets.get(id) ?? ZERO);
      if (ctx.historyInventoryId) historyAtL = nets.get(ctx.historyInventoryId) ?? ZERO;
    }
  }
  checks.push(tb.build());
  lap('trial_balance');
  if (ctx.historyInventoryId && historyAtL) info.historyInventoryAtLast = { accountId: ctx.historyInventoryId, booksExact: fmt(historyAtL) };

  // ── A/R and A/P per customer and vendor, every date ──
  for (const side of ['ar_aging', 'ap_aging'] as const) {
    const cb = new CheckBuilder(side);
    for (const d of dates) {
      const items = side === 'ar_aging'
        ? await arOpenItemsAsOf(X(), { tenantId, companyId, asOf: d.asOf })
        : await apOpenItemsAsOf(X(), { tenantId, companyId, asOf: d.asOf });
      const groups = new Map<string, Group>();
      const source = new Map<string, Side>();
      const books = new Map<string, Side>();
      const meta = (id: string | null): Group => ({ entityKind: id ? 'contact' : null, entityId: id, group: null, sourceKeys: new Set(ext.sources('contact', id)) });
      for (const o of items) {
        const gk = o.contactId ?? '?none';
        if (!groups.has(gk)) groups.set(gk, meta(o.contactId));
        add(books, gk, D(o.openExact));
      }
      const rows = at(side, d.asOf);
      for (const c of rows) {
        // A job's row rolls up to its customer: the external id map folds jobs; parentKey is the fallback.
        const id = ext.entity('contact', c.key) ?? ext.entity('contact', c.parentKey);
        const gk = id ?? `?${c.key}`;
        if (!groups.has(gk)) groups.set(gk, id ? meta(id) : { entityKind: 'contact', entityId: null, group: null, sourceKeys: new Set([c.key]), reason: 'unresolved_key' });
        add(source, gk, D(c.amount));
      }
      cb.compare(d.asOf, rows.length, groups, source, books);
    }
    checks.push(cb.build());
  }

  lap('aging');
  // ── Inventory per item at L (U-332: at every control date for a batch with inventoryHistory) ──
  {
    const cb = new CheckBuilder('inventory');
    const [co] = (await X().execute(sql`SELECT inventory_enabled FROM companies WHERE tenant_id = ${tenantId} AND id = ${companyId}`)).rows as Array<{ inventory_enabled: boolean | null }>;
    const withHistory = ((b.options as { inventoryHistory?: boolean } | null) ?? {}).inventoryHistory === true;
    for (const asOf of withHistory ? dates.map((d) => d.asOf) : [lastDate]) {
      const groups = new Map<string, Group>();
      const source = new Map<string, Side>();
      const books = new Map<string, Side>();
      if (co?.inventory_enabled) {
        const { valuationSummary } = await import('../inventory-report.service.js');
        for (const r of (await valuationSummary(tenantId, asOf, companyId, X())).rows) {
          if (D(r.onHand).isZero() && D(r.value).isZero()) continue;
          groups.set(r.itemId, { entityKind: 'item', entityId: r.itemId, group: null, sourceKeys: new Set(ext.sources('item', r.itemId)) });
          add(books, r.itemId, D(r.value), D(r.onHand));
        }
      }
      const rows = at('inventory_valuation', asOf);
      for (const c of rows) {
        const id = ext.entity('item', c.key);
        const gk = id ?? `?${c.key}`;
        if (!groups.has(gk)) groups.set(gk, id ? { entityKind: 'item', entityId: id, group: null, sourceKeys: new Set(ext.sources('item', id)) }
          : { entityKind: 'item', entityId: null, group: null, sourceKeys: new Set([c.key]), reason: 'unresolved_key' });
        add(source, gk, D(c.amount), D(c.quantity));
      }
      cb.compare(asOf, rows.length, groups, source, books, true);
    }
    checks.push(cb.build());
  }

  lap('inventory');
  // ── Open balance per document at L ──
  {
    const cb = new CheckBuilder('open_doc');
    // imports-cutoff-v1: the documents open at cutoff - 1 are compared there too when the package supplies them.
    if (opening && opening < lastDate && controls.some((c) => c.kind === 'open_doc' && c.asOf === opening)) {
      const o = await openDocDifferences(ctx, controls, opening);
      const src = at('open_doc', opening).reduce((s, c) => s.plus(D(c.amount)), ZERO);
      cb.push({
        asOf: opening, status: o.diffs.length > 0 ? 'differs' : 'match', sourceRows: o.rows, sourceTotalExact: fmt(src), booksTotalExact: null,
        differenceCount: o.diffs.length,
      }, o.diffs.sort((a, b) => byUtf8(a.sourceKeys.join('+'), b.sourceKeys.join('+')) || String(a.entityId).localeCompare(String(b.entityId))));
      drill.open_doc.push(...o.diffs.map((d) => d.entityId).filter((x): x is string => !!x));
    }
    const od = await openDocDifferences(ctx, controls);
    drill.open_doc = [...new Set([...drill.open_doc, ...od.diffs.map((d) => d.entityId).filter((x): x is string => !!x)])].sort();
    if (od.rows === 0 && od.booksSomething) {
      cb.push({ asOf: lastDate, status: 'not_supplied', sourceRows: 0, sourceTotalExact: null, booksTotalExact: null, differenceCount: 0 });
    } else {
      const src = at('open_doc', lastDate).reduce((s, c) => s.plus(D(c.amount)), ZERO);
      cb.push({
        asOf: lastDate, status: od.diffs.length > 0 ? 'differs' : 'match', sourceRows: od.rows, sourceTotalExact: fmt(src), booksTotalExact: null,
        differenceCount: od.diffs.length,
      }, od.diffs.sort((a, b) => byUtf8(a.sourceKeys.join('+'), b.sourceKeys.join('+')) || String(a.entityId).localeCompare(String(b.entityId))));
    }
    checks.push(cb.build());
  }

  lap('open_doc');
  // ── Sales tax per agency and the unassigned balance at L (accrual) ──
  {
    // Owed per agency at L on the accrual basis, as the Sales Tax Liability report's owedAtEnd (sales-tax-report
    // eventsSql accrual + paymentLinesSql): every tax row of a posted transaction dated on or before L, plus
    // adjustments, less paid and opening lines dated on or before L; rows with no tax item are unassigned. Read here
    // (not through the report) so it runs in the tie-out's read transaction.
    const owedRes = await X().execute(sql`
      WITH ev AS (
        SELECT COALESCE(r.agency_id, si.agency_id) AS agency_id, r.tax::numeric AS amt
        FROM transaction_tax_lines r
        JOIN transactions t ON t.id = r.transaction_id AND t.tenant_id = r.tenant_id
        LEFT JOIN sales_tax_items si ON si.id = r.tax_item_id AND si.tenant_id = r.tenant_id
        WHERE r.tenant_id = ${tenantId} AND t.company_id = ${companyId} AND t.status = 'posted' AND r.tax_item_id IS NOT NULL
          AND r.event_date <= ${lastDate}::date
        UNION ALL
        SELECT COALESCE(l.agency_id, si.agency_id), CASE WHEN l.kind = 'adjustment' THEN l.amount::numeric ELSE -l.amount::numeric END
        FROM sales_tax_payment_lines l
        LEFT JOIN transactions t ON t.id = l.transaction_id AND t.tenant_id = l.tenant_id
        LEFT JOIN sales_tax_items si ON si.id = l.tax_item_id AND si.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${tenantId} AND l.company_id = ${companyId} AND (l.transaction_id IS NULL OR t.status = 'posted')
          AND l.tax_item_id IS NOT NULL AND l.line_date <= ${lastDate}::date
      )
      SELECT agency_id::text AS agency_id, COALESCE(SUM(amt), 0)::text AS owed FROM ev GROUP BY agency_id`);
    const liab = { agencies: (owedRes.rows as Array<{ agency_id: string | null; owed: string }>).map((x) => ({ agencyId: x.agency_id, totals: { owedAtEnd: x.owed } })) };
    const ag = await X().execute(sql`SELECT id::text AS id, vendor_id::text AS vendor_id FROM sales_tax_agencies WHERE tenant_id = ${tenantId} AND company_id = ${companyId}`);
    const vendorOf = new Map((ag.rows as Array<{ id: string; vendor_id: string }>).map((x) => [x.id, x.vendor_id]));
    const groups = new Map<string, Group>();
    const source = new Map<string, Side>();
    const books = new Map<string, Side>();
    let owedBooks = ZERO;
    for (const a of liab.agencies) {
      const owed = D(a.totals.owedAtEnd);
      owedBooks = owedBooks.plus(owed);
      const vendor = a.agencyId ? (vendorOf.get(a.agencyId) ?? null) : null;
      const gk = vendor ?? '?none';
      if (!groups.has(gk)) groups.set(gk, { entityKind: vendor ? 'agency' : null, entityId: a.agencyId, group: null, sourceKeys: new Set(ext.sources('contact', vendor)) });
      add(books, gk, owed);
    }
    const rows = at('sales_tax_liability', lastDate);
    let owedSource = ZERO;
    for (const c of rows) {
      owedSource = owedSource.plus(D(c.amount));
      const vendor = ext.entity('contact', c.parentKey);
      const gk = vendor ?? (c.parentKey ? `?${c.parentKey}` : '?none');
      if (!groups.has(gk)) {
        const agencyId = vendor ? ([...vendorOf].find(([, v]) => v === vendor)?.[0] ?? null) : null;
        groups.set(gk, vendor ? { entityKind: 'agency', entityId: agencyId, group: null, sourceKeys: new Set(ext.sources('contact', vendor)) }
          : { entityKind: 'agency', entityId: null, group: null, sourceKeys: new Set(c.parentKey ? [c.parentKey] : []), ...(c.parentKey ? { reason: 'unresolved_key' as const } : {}) });
      }
      add(source, gk, D(c.amount));
    }
    const owedCheck = new CheckBuilder('sales_tax_owed');
    owedCheck.compare(lastDate, rows.length, groups, source, books);
    checks.push(owedCheck.build());

    // Unassigned: the Sales Tax Payable balance not owed to an agency (liability, credit − debit).
    const stpSourceKeys = new Set([...stpIds].flatMap((id) => ext.sources('account', id)));
    const stpSource = at('trial_balance', lastDate).filter((c) => stpSourceKeys.has(c.key)).reduce((s, c) => s.minus(D(c.amount)), ZERO);
    const unBooks = stpBooksAtL.negated().minus(owedBooks);
    const unSource = stpSource.minus(owedSource);
    const un = new CheckBuilder('sales_tax_unassigned');
    const ug = new Map<string, Group>([['stp', { entityKind: 'account', entityId: [...stpIds][0] ?? null, group: null, sourceKeys: stpSourceKeys }]]);
    const tbRows = at('trial_balance', lastDate).length;
    un.compare(lastDate, tbRows + rows.length, ug, new Map([['stp', { amount: unSource }]]), new Map([['stp', { amount: unBooks }]]));
    checks.push(un.build());

    // U-276 review M1: Sales Tax Payable lines on transactions with no sales tax rows or payment lines.
    const m1 = await X().execute(sql`
      SELECT count(*)::int AS n, COALESCE(SUM(jl.credit - jl.debit), 0)::text AS amt
      FROM journal_lines jl
      JOIN transactions t ON t.id = jl.transaction_id AND t.tenant_id = jl.tenant_id
      JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
      WHERE jl.tenant_id = ${tenantId} AND t.company_id = ${companyId} AND t.status = 'posted' AND a.system_tag = 'sales_tax_payable'
        AND jl.is_void_reversal = false AND t.txn_date <= ${lastDate}::date
        AND NOT EXISTS (SELECT 1 FROM transaction_tax_lines r WHERE r.transaction_id = t.id AND r.tenant_id = t.tenant_id)
        AND NOT EXISTS (SELECT 1 FROM sales_tax_payment_lines p WHERE p.transaction_id = t.id AND p.tenant_id = t.tenant_id)`);
    const m1r = (m1.rows as Array<{ n: number; amt: string }>)[0];
    info.salesTaxPayableWithoutTaxRows = { count: m1r?.n ?? 0, amountExact: fmt(D(m1r?.amt)) };
  }

  lap('sales_tax');
  // ── Reconciled per bank and card account ──
  {
    const r = await X().execute(sql`
      SELECT jl.account_id::text AS id, COALESCE(SUM(jl.debit - jl.credit), 0)::text AS amt, count(*)::int AS n
      FROM reconciliation_lines rl
      JOIN reconciliations rc ON rc.id = rl.reconciliation_id
      JOIN journal_lines jl ON jl.id = rl.journal_line_id
      WHERE rc.tenant_id = ${tenantId} AND rc.company_id = ${companyId} AND rc.status = 'complete' AND rl.is_cleared = true
      GROUP BY jl.account_id`);
    const groups = new Map<string, Group>();
    const source = new Map<string, Side>();
    const books = new Map<string, Side>();
    const meta = (id: string): Group => ({ entityKind: 'account', entityId: id, group: null, sourceKeys: new Set(ext.sources('account', id)) });
    for (const x of r.rows as Array<{ id: string; amt: string; n: number }>) {
      groups.set(x.id, meta(x.id));
      add(books, x.id, D(x.amt), undefined, x.n);
    }
    const latest = new Map<string, Control>();
    for (const c of controls.filter((x) => x.kind === 'reconciled')) {
      const prev = latest.get(c.key);
      if (!prev || c.asOf >= prev.asOf) latest.set(c.key, c);
    }
    for (const c of latest.values()) {
      const id = ext.entity('account', c.key);
      const gk = id ?? `?${c.key}`;
      if (!groups.has(gk)) groups.set(gk, id ? meta(id) : { entityKind: 'account', entityId: null, group: null, sourceKeys: new Set([c.key]), reason: 'unresolved_key' });
      add(source, gk, D(c.amount), undefined, c.count);
    }
    const cb = new CheckBuilder('reconciled');
    cb.compare(lastDate, latest.size, groups, source, books);
    checks.push(cb.build());
  }

  lap('reconciled');
  // ── Digest per transaction ──
  {
    const dg = await digestComparison(scope, batchId, ctx.pkg.id, ctx.historyInventoryId, ctx.inventoryAccountIds, TIEOUT_V2_LIST_LIMIT, true,
      batchDigestVersion(b));
    drill.digest = dg.ids;
    const cb = new CheckBuilder('digest');
    if (dg.staged === 0 && dg.books > 0) {
      cb.push({ asOf: lastDate, status: 'not_supplied', sourceRows: 0, sourceTotalExact: null, booksTotalExact: null, differenceCount: 0 });
    } else {
      cb.push({
        asOf: lastDate, status: dg.mismatches > 0 ? 'differs' : 'match', sourceRows: dg.staged, sourceTotalExact: null, booksTotalExact: null,
        differenceCount: dg.mismatches,
      }, dg.rows.map((x) => ({
        check: 'digest', asOf: lastDate, sourceKeys: [x.sourceId], entityKind: x.id ? 'transaction' : null, entityId: x.id, group: null,
        reason: x.dup ? 'duplicate_control' : !x.id ? 'source_only' : !x.sourceSha ? 'books_only' : 'differs',
        sourceExact: null, booksExact: null, diffExact: null, date: x.date, booksSha256: x.booksSha, sourceSha256: x.sourceSha, booksCanonical: x.canonical,
      })));
    }
    const c = cb.build();
    c.truncated = dg.mismatches > TIEOUT_V2_LIST_LIMIT;
    checks.push(c);
  }

  lap('digest');
  // ── Entries not from this import dated on or before L ──
  {
    const r = await X().execute(sql`
      SELECT count(*) FILTER (WHERE t.txn_date <= ${lastDate}::date)::int AS before, count(*)::int AS any,
        COALESCE((SELECT json_agg(x) FROM (SELECT t2.id::text AS id, to_char(t2.txn_date, 'YYYY-MM-DD') AS date FROM transactions t2
          WHERE t2.tenant_id = ${tenantId} AND t2.company_id = ${companyId} AND t2.import_batch_id IS DISTINCT FROM ${batchId}::uuid
            AND t2.txn_date <= ${lastDate}::date ORDER BY t2.txn_date, t2.id LIMIT ${TIEOUT_V2_LIST_LIMIT}) x), '[]'::json) AS first
      FROM transactions t
      WHERE t.tenant_id = ${tenantId} AND t.company_id = ${companyId} AND t.import_batch_id IS DISTINCT FROM ${batchId}::uuid`);
    const x = (r.rows as Array<{ before: number; any: number; first: Array<{ id: string; date: string }> }>)[0]!;
    info.entriesNotFromImport = x.any;
    const cb = new CheckBuilder('outside_entries');
    cb.push({
      asOf: lastDate, status: x.before > 0 ? 'differs' : 'match', sourceRows: 0, sourceTotalExact: null, booksTotalExact: null, differenceCount: x.before,
    }, x.first.map((f) => ({
      check: 'outside_entries', asOf: lastDate, sourceKeys: [], entityKind: 'transaction', entityId: f.id, group: null, reason: 'books_only',
      sourceExact: null, booksExact: null, diffExact: null, date: f.date,
    })));
    const c = cb.build();
    c.truncated = x.before > TIEOUT_V2_LIST_LIMIT;
    checks.push(c);
  }

  lap('outside_entries');
  // ── Information: transaction counts per source type, cash-basis P&L ──
  {
    const cb = new CheckBuilder('txn_count');
    for (const d of dates) {
      const r = await X().execute(sql`
        SELECT e.source_type AS type, count(*)::int AS n
        FROM transactions t JOIN import_external_ids e ON e.entity_kind = 'transaction' AND e.entity_id = t.id
          AND e.tenant_id = ${tenantId} AND e.company_id = ${companyId} AND e.source_system = ${scope.sourceSystem} AND e.source_scope = ${scope.sourceScope}
        WHERE t.tenant_id = ${tenantId} AND t.company_id = ${companyId} AND t.import_batch_id = ${batchId}::uuid AND t.txn_date <= ${d.asOf}::date
        GROUP BY e.source_type`);
      const groups = new Map<string, Group>();
      const source = new Map<string, Side>();
      const books = new Map<string, Side>();
      for (const x of r.rows as Array<{ type: string; n: number }>) {
        groups.set(x.type, { entityKind: null, entityId: null, group: null, sourceKeys: new Set([x.type]) });
        add(books, x.type, new Decimal(x.n), undefined, x.n);
      }
      const rows = at('txn_count', d.asOf);
      for (const c of rows) {
        if (!groups.has(c.key)) groups.set(c.key, { entityKind: null, entityId: null, group: null, sourceKeys: new Set([c.key]) });
        add(source, c.key, new Decimal(c.count ?? 0), undefined, c.count ?? 0);
      }
      cb.compare(d.asOf, rows.length, groups, source, books);
    }
    checks.push(cb.build());
  }
  {
    // U-333 (imports-cash-check-v1): options.cashBasisCheck makes it required (never with a cutoff: not comparable).
    const cashRequired = ((b.options as { cashBasisCheck?: boolean } | null) ?? {}).cashBasisCheck === true && !cutoff;
    const cb = new CheckBuilder('cash_pl', cashRequired ? true : undefined);
    for (const d of dates) {
      const rows = at('cash_pl', d.asOf);
      // imports-cutoff-v1: the carried documents post at their own (earlier) dates against Opening Balance Equity, so
      // the books' cash basis is not the source's: not compared.
      if (cutoff) {
        cb.push({ asOf: d.asOf, status: 'not_comparable', sourceRows: rows.length, sourceTotalExact: null, booksTotalExact: null, differenceCount: 0 });
        continue;
      }
      // Information: a date without rows is not supplied. Required (U-333): as the other required checks, a date where
      // the books have no cash-basis income or expense either is a match.
      if (rows.length === 0 && !cashRequired) {
        cb.push({ asOf: d.asOf, status: 'not_supplied', sourceRows: 0, sourceTotalExact: null, booksTotalExact: null, differenceCount: 0 });
        continue;
      }
      const fyStart = fiscalYearStart(d.asOf, fyMonth);
      const r = await executeCashBasis(sql`
        WITH ${cashBasisLinesWith(tenantId, fyStart, d.asOf, companyId)}
        SELECT a.id::text AS id, a.account_type,
          COALESCE(SUM(CASE WHEN a.account_type IN ('revenue', 'other_revenue') THEN cb.credit - cb.debit ELSE cb.debit - cb.credit END), 0)::text AS amt
        FROM cb_lines cb JOIN accounts a ON a.id = cb.account_id AND a.tenant_id = ${tenantId}
        WHERE a.account_type NOT IN ('asset', 'liability', 'equity')
        GROUP BY a.id, a.account_type`);
      const groups = new Map<string, Group>();
      const source = new Map<string, Side>();
      const books = new Map<string, Side>();
      for (const x of r.rows as Array<{ id: string; amt: string }>) {
        groups.set(x.id, accountMeta(x.id));
        add(books, x.id, D(x.amt));
      }
      for (const c of rows) {
        const id = ext.entity('account', c.key);
        const gk = id ?? `?${c.key}`;
        if (!groups.has(gk)) groups.set(gk, id ? accountMeta(id) : { entityKind: 'account', entityId: null, group: null, sourceKeys: new Set([c.key]), reason: 'unresolved_key' });
        add(source, gk, D(c.amount));
      }
      cb.compare(d.asOf, rows.length, groups, source, books);
    }
    checks.push(cb.build());
  }

  lap('information');
  // ── Information from the commit and the key sets ──
  const result = (b.result as { sessions?: Record<string, { historical?: { reconciled?: { accounts: number; lines: number; otherAccountLines: number; clearedNotReconciled: number } } }> } | null) ?? {};
  const rec = result.sessions?.[ctx.pkg.id]?.historical?.reconciled;
  if (rec) {
    info.clearedNotReconciled = rec.clearedNotReconciled ?? 0;
    info.openingReconciliations = { accounts: rec.accounts, lines: rec.lines, otherAccountLines: rec.otherAccountLines };
  }
  for (const [k, ids] of ext.toSource) {
    const [kind, entityId] = k.split(':') as ['account' | 'contact' | 'item' | 'tag', string];
    if (kind === 'item' || ids.length < 2 || inv.has(entityId)) continue;
    info.keySets.push({ entityKind: kind, entityId, group: null, sourceKeys: ids });
  }
  if (ctx.historyInventoryId) {
    info.keySets.push({ entityKind: 'account', entityId: ctx.historyInventoryId, group: 'inventory', sourceKeys: [...new Set([...inv].flatMap((id) => ext.sources('account', id)))].sort(byUtf8) });
  }
  info.keySets.sort((a, b) => a.entityKind.localeCompare(b.entityKind) || a.entityId.localeCompare(b.entityId));
  return { ...finish(b, lastDate, firstDate, fyMonth, dates, checks, info), drillDown: drill };
}

function finish(
  b: BatchRow, asOf: string, firstDate: string | null, fyMonth: number, dates: Array<{ asOf: string; fiscalYearEnd: boolean }>,
  checks: TieoutV2Check[], info: TieoutV2Info,
): TieoutV2 {
  const required = checks.filter((c) => c.required);
  const differenceCount = required.reduce((s, c) => s + c.differenceCount, 0);
  const missingCount = required.reduce((s, c) => s + c.dates.filter((d) => d.status === 'not_supplied').length, 0);
  return {
    version: 2, batchId: b.id, asOf, firstDate, cutoffDate: ((b.options as { cutoffDate?: string } | null) ?? {}).cutoffDate ?? null,
    digestVersion: batchDigestVersion(b),
    computedAt: new Date().toISOString(), books: b.companyWasEmpty === true ? 'company' : 'batch',
    fiscalYearStartMonth: fyMonth, controlDates: dates, checks, info, differenceCount, missingCount,
    allZero: required.every((c) => c.status === 'match'), verifiedAt: null,
  };
}

/** The verify refusal's details: the first differences of the required checks, and the (check, date) pairs not supplied. */
export function refusalV2(t: TieoutV2, limit: number): { code: string; details: Record<string, unknown> } {
  const required = t.checks.filter((c) => c.required);
  const missing = required.flatMap((c) => c.dates.filter((d) => d.status === 'not_supplied').map((d) => ({ check: c.check, asOf: d.asOf })));
  const firstDifferences = required.flatMap((c) => c.differences).slice(0, limit).map((d) => ({
    check: d.check, asOf: d.asOf, sourceKeys: d.sourceKeys, entityKind: d.entityKind, entityId: d.entityId, reason: d.reason,
    diffExact: d.diffExact, ...(d.quantityDiff !== undefined ? { quantityDiff: d.quantityDiff } : {}),
  }));
  const failing = required.filter((c) => c.status !== 'match').map((c) => ({ check: c.check, status: c.status, differenceCount: c.differenceCount }));
  return {
    code: missing.length > 0 ? 'TIEOUT_CONTROL_MISSING' : 'TIEOUT_NOT_ZERO',
    details: { batchId: t.batchId, differenceCount: t.differenceCount, missingCount: t.missingCount, checks: failing, missing, firstDifferences },
  };
}
