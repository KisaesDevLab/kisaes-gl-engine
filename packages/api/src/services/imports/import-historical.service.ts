// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Historical posting of a staged package (U-276, imports-historical-v1;
 * ClientLedger P35.1). The commit of a qbd_sdk batch: inside the batch job's
 * ONE database transaction, under the company import lock, the write fence
 * and the job's closed-period context:
 *
 *   0. the package's list and control refusals (checkPackageRows), also run
 *      before the 202 by the commit's precheck;
 *   1. lists, in the staged (dependency) order: accounts, tag groups and tags,
 *      terms, contacts (jobs fold into their customer), sales tax items,
 *      groups and codes, items. Each is matched or created, stamped with the
 *      batch, and its external id recorded (U-275 kinds: account, contact,
 *      item, tag, tag_group). An account matches by number only when its type
 *      and name match too, else by type and name; every matched account is
 *      claimed once (system-role rows may share their system account). An
 *      account created with a number the tenant already uses is created with
 *      no number (counted: lists.accountsNumberDropped). Items and tags never
 *      match a record this batch created or matched before;
 *   2. every transaction through ledger.postTransaction in historical mode:
 *      lines as staged (no default tags, no costing, numbers kept), the head
 *      line (A/R of an invoice or credit memo, the deposit-to line of a sales
 *      receipt or deposit) first as the native writers put it, header totals,
 *      subtotal and tax as the native readers expect; the typed set as
 *      documents, every other type as a journal entry labelled with its source
 *      type; a void posts as void with no lines; a zero-amount transaction
 *      posts with its links. Lines on an inventory asset account post to
 *      "Inventory before conversion"; an inventory part stays on its form lines
 *      (item, quantity, rate) and moves no stock. Sales documents take their tax rows as
 *      given (never recomputed); paid and adjustment rows become sales tax
 *      payment lines on their transaction. Account balances are collected and
 *      applied once per account at the end (no system account row held from
 *      the first posting to the last);
 *   3. links (applications with discounts, credits used, deposits and vendor
 *      refunds), each checked as the native writers check them, then the open
 *      balance and status of each typed document;
 *   4. opening stock per item at the package's last date from its
 *      inventory_valuation controls, exactly (IMPORT_VALUATION_MISMATCH),
 *      as given (U-311: value at quantity 0, opposite signs, no correction,
 *      no residual); then the company's inventory freeze date = that date.
 *
 * Any refusal throws an AppError with details.rowNumber (1-based within its
 * part), part, seq and sourceId, never a name or an amount; the job rolls all
 * of it back and marks the batch failed with the code and row.
 */

import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { Decimal as BaseDecimal } from 'decimal.js';
import {
  IMPORT_HISTORICAL_MAX_TXNS, importStagedRowSchemas,
  type ImportStagedListRow, type ImportStagedTxnRow, type ImportStagedLinkRow, type ImportStagedControlRow, type ImportCommitResult,
} from '@kis-books/shared';
import type { DbOrTx, Tx } from '../../db/index.js';
import {
  accounts, companies, contacts, items, tags, tagGroups, transactions, importRows, projects, paymentApplications, billPaymentApplications,
  vendorCreditApplications, depositLines, salesTaxAgencies, salesTaxItems, salesTaxGroupMembers, salesTaxCodes,
  salesTaxPaymentLines, inventoryMovements, reconciliations, reconciliationLines,
} from '../../db/schema/index.js';
import { BANK_DETAIL_TYPES, isBankDetailType } from '../bank-account-types.js';
import { pgArray } from './import-undo.service.js';
import { AppError } from '../../utils/errors.js';
import { isRetryable } from '../../utils/deadlock.js';
import { auditLog } from '../../middleware/audit.js';
import { postTransaction, assertWholeCentAmount, applyAccountDeltas } from '../ledger.service.js';
import { findSystemAccountId } from '../system-accounts.service.js';
import { INVENTORY_DOCUMENT_TYPES } from '../inventory-costing.service.js';
import type { MovementKind } from '../../utils/inventory-walk.js';
import { liveListExternalIds, recordExternalIds, type ExternalEntityKind, type ExternalIdEntry, type RecordResult } from './import-external-ids.service.js';
import { historyAccount, inventoryAssetAccountIds, type CommitSessionContext } from './imports.service.js';
import { HISTORICAL_SOURCE } from './historical-lock.js';

/** The engine's exact decimal setup for money (40 digits, as the sales tax and payment services). */
const Decimal = BaseDecimal.clone({ precision: 40, rounding: BaseDecimal.ROUND_HALF_UP });
type Decimal = InstanceType<typeof Decimal>;

type PartType = 'lists' | 'txns' | 'links' | 'controls';

/** transactions.source of what a historical package posted (historical-lock.ts); source_id is the source's transaction id. */
export { HISTORICAL_SOURCE };

const SALES_TYPES = new Set(['invoice', 'credit_memo', 'cash_sale']);
const AR_TYPES = new Set(['invoice', 'credit_memo', 'customer_payment']);
const AP_TYPES = new Set(['bill', 'vendor_credit', 'bill_payment']);
/**
 * Documents with a head line: the readers of the first four take the first line as the head (A/R, or the account it
 * was deposited to); an expense's head is the bank or credit card line it was paid from, last as the native check and
 * expense writers put it (imports-historical-expense-v1).
 */
const HEAD_TYPES = new Set(['invoice', 'credit_memo', 'cash_sale', 'deposit', 'expense']);
/** Typed documents whose posted total the staged header.total is checked against at posting (payments: after their links). */
const TOTAL_AT_POST = new Set(['invoice', 'credit_memo', 'cash_sale', 'deposit', 'bill', 'vendor_credit', 'expense', 'transfer']);
/** imports-historical-typed-v2: types that can carry no Accounts Receivable or Payable line. */
/** U-331: the purchase types whose lines drop the row's own name (a deposit only when it is a card credit). */
const PURCHASE_NAME_TYPES = new Set(['bill', 'vendor_credit', 'expense', 'deposit']);
const NO_AR_AP_TYPES: ReadonlyMap<string, string> = new Map([
  ['expense', 'A check or card charge can not carry an Accounts Receivable or Payable line.'],
  ['transfer', 'A transfer can not carry an Accounts Receivable or Payable line.'],
  ['inventory_adjustment', 'An inventory adjustment can not carry an Accounts Receivable or Payable line.'],
]);
const FETCH_CHUNKS = 8;
const STAMP_EVERY = 1000;
const LINK_INSERT = 500;
/** How many source ids the result lists per account-number outcome. */
const NUMBER_NOTES_MAX = 100;

/**
 * Planner statistics during the commit. The whole package posts in ONE database transaction, so autovacuum never
 * analyzes the rows it adds: on a new company the planner keeps estimating 1 row for transactions, journal lines
 * and links, and picks nested loops that rescan the tenant per row. The settlement updates then grow with N^2..N^3
 * (2,000 transactions: over 3 minutes). An ANALYZE in this transaction counts its own rows (PostgreSQL samples the
 * rows the current transaction inserted as live), so it runs on the tables the posting fills when the posted count
 * passes 1,000, 2,000, 4,000, ... (log N times) and once before the settlement. It changes no data, only plans; a
 * database role that does not own a table gets a warning and the old plans (never an error).
 */
const ANALYZE_FIRST_AT = 1000;
const POSTING_TABLES = ['transactions', 'journal_lines', 'transaction_tax_lines', 'transaction_tags'] as const;
const LINK_TABLES = ['payment_applications', 'bill_payment_applications', 'vendor_credit_applications', 'deposit_lines'] as const;

async function refreshPlannerStats(tx: Tx, tables: readonly string[]): Promise<void> {
  await tx.execute(sql.raw(`ANALYZE ${tables.join(', ')}`));
}

const D = (v: string | number | Decimal | null | undefined): Decimal => new Decimal(v === null || v === undefined || v === '' ? '0' : v);

/** Where a staged row sits: its part, 0-based index in the part (all chunks, by seq), chunk seq and index in the chunk. */
interface RowAt { part: PartType; index: number; seq: number; rowInChunk: number; sourceId?: string }

function rowDetails(at: RowAt): Record<string, unknown> {
  return { rowNumber: at.index + 1, part: at.part, seq: at.seq, rowInChunk: at.rowInChunk, ...(at.sourceId ? { sourceId: at.sourceId } : {}) };
}

/** A refusal naming the row (code and position only: the stored batch error never carries a name or an amount). */
function rowError(status: number, code: string, message: string, at: RowAt, extra: Record<string, unknown> = {}): AppError {
  return new AppError(status, message, code, { ...extra, ...rowDetails(at) });
}

/** U-317: two rows of a package land on one record an earlier import of the scope mapped. */
const CLAIMED_TWICE = 'Another row of this package already landed on the record an earlier import brought in for this one.';

/**
 * U-318 (imports-staged-pii-v1): the fields of a staged contact row the package keeps once its commit succeeds. Every
 * other field (company name, the contact person, email, phone, addresses, the vendor's account number, 1099, notes) is
 * the contact's own record now, or the company's existing contact's, and leaves the staged package.
 */
export const STAGED_CONTACT_KEPT_FIELDS = ['kind', 'sourceType', 'sourceId', 'active', 'contactType', 'displayName', 'taxAgency', 'termsRef'] as const;

/**
 * U-318: clears the details of the package's staged contact rows (keeps STAGED_CONTACT_KEPT_FIELDS: names and refs, so
 * the tie-out still names people), in the commit's transaction: a failed commit rolls it back with everything else.
 * Job and name rows carry no details. Audited (counts only). Returns {contacts, chunks} changed.
 * Note: a cleared chunk's stored sha256 and digest (import_rows.data) still describe the chunk as staged, so they no
 * longer match its rows. Nothing checks them after a commit: a committed batch takes no chunks (the duplicate-chunk
 * check is the only reader) and a qbd_sdk batch is never undone.
 */
async function clearStagedContactDetails(
  tx: Tx, tenantId: string, batchId: string, sessionId: string, userId: string | null | undefined,
): Promise<{ contacts: number; chunks: number }> {
  const kept = sql.raw(`ARRAY[${STAGED_CONTACT_KEPT_FIELDS.map((f) => `'${f}'`).join(', ')}]::text[]`);
  const r = await tx.execute(sql`
    WITH target AS (
      SELECT r.session_id, r.row_no,
        (SELECT count(*)::int FROM jsonb_array_elements(r.data->'rows') e
          WHERE e->>'kind' = 'contact' AND EXISTS (SELECT 1 FROM jsonb_object_keys(e) k WHERE k <> ALL(${kept}))) AS n,
        (SELECT jsonb_agg(CASE WHEN x.e->>'kind' = 'contact'
            THEN (SELECT jsonb_object_agg(f.key, f.value) FROM jsonb_each(x.e) f WHERE f.key = ANY(${kept}))
            ELSE x.e END ORDER BY x.ord)
          FROM jsonb_array_elements(r.data->'rows') WITH ORDINALITY AS x(e, ord)) AS rows
      FROM import_rows r
      WHERE r.session_id = ${sessionId}::uuid AND r.data->>'type' = 'lists'
    ), changed AS (
      UPDATE import_rows r SET data = jsonb_set(r.data, '{rows}', t.rows)
      FROM target t WHERE r.session_id = t.session_id AND r.row_no = t.row_no AND t.n > 0
      RETURNING t.n
    )
    SELECT COALESCE(sum(n), 0)::int AS contacts, count(*)::int AS chunks FROM changed`);
  const row = (r.rows as Array<{ contacts: number; chunks: number }>)[0] ?? { contacts: 0, chunks: 0 };
  if (row.contacts > 0) {
    await auditLog(tenantId, 'update', 'import_batch', batchId, null,
      { stagedDetailsCleared: { contacts: row.contacts, chunks: row.chunks }, sessionId }, userId ?? undefined, tx);
  }
  return { contacts: row.contacts, chunks: row.chunks };
}

/** Re-throws an error from posting a row with the row's position added. */
function atRow(e: unknown, at: RowAt): never {
  // P35.1 review E-M2: a deadlock or lock wait past lock_timeout is not the row's fault: it goes up as it is, and the
  // job stores it as IMPORT_RETRY (the whole commit rolled back; run it again).
  if (isRetryable(e)) throw e;
  if (e instanceof AppError) {
    if (typeof e.details?.['rowNumber'] === 'number' && e.details?.['part']) throw e;
    throw new AppError(e.statusCode, e.message, e.code ?? 'IMPORT_POST_FAILED', { ...(e.details ?? {}), ...rowDetails(at) });
  }
  throw new AppError(500, 'A row of the package could not be posted.', 'IMPORT_POST_FAILED', rowDetails(at));
}

/** Streams a part's rows in seq order, a few chunks at a time, each re-checked against its strict schema. */
async function* stagedRows<T>(tx: Tx, sessionId: string, part: PartType): AsyncGenerator<{ row: T; at: RowAt }> {
  const schema = importStagedRowSchemas[part];
  let after = -1;
  let index = 0;
  for (;;) {
    const chunks = await tx.select({ rowNo: importRows.rowNo, data: importRows.data }).from(importRows)
      .where(and(eq(importRows.sessionId, sessionId), gt(importRows.rowNo, after), sql`${importRows.data}->>'type' = ${part}`))
      .orderBy(asc(importRows.rowNo)).limit(FETCH_CHUNKS);
    if (chunks.length === 0) return;
    for (const c of chunks) {
      after = c.rowNo;
      const rows = ((c.data as { rows?: unknown[] } | null)?.rows ?? []);
      for (let i = 0; i < rows.length; i++) {
        const at: RowAt = { part, index, seq: c.rowNo, rowInChunk: i };
        const parsed = schema.safeParse(rows[i]);
        if (!parsed.success) {
          throw rowError(422, 'IMPORT_STAGE_ROW_INVALID', 'A staged row does not have the documented shape.', at,
            { errors: parsed.error.issues.slice(0, 20).map((x) => ({ path: x.path.join('.'), code: x.code })) });
        }
        index++;
        yield { row: parsed.data as T, at };
      }
    }
  }
}

/** The package's counts and flags a commit checks before the 202 and again in the job. */
export interface PackageFacts { txns: number; inventoryParts: boolean; valuation: boolean }

export async function packageFacts(ex: DbOrTx, sessionId: string): Promise<PackageFacts> {
  const r = await ex.execute(sql`
    SELECT COALESCE(SUM(jsonb_array_length(r.data->'rows')) FILTER (WHERE r.data->>'type' = 'txns'), 0)::int AS txns,
      COALESCE(bool_or(r.data->>'type' = 'lists' AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.data->'rows') e
        WHERE e->>'kind' = 'item' AND e->>'itemType' = 'inventory_part')), false) AS parts,
      COALESCE(bool_or(r.data->>'type' = 'controls' AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.data->'rows') e
        WHERE e->>'kind' = 'inventory_valuation')), false) AS valuation
    FROM import_rows r WHERE r.session_id = ${sessionId}::uuid`);
  const row = (r.rows as Array<{ txns: number; parts: boolean; valuation: boolean }>)[0];
  return { txns: row?.txns ?? 0, inventoryParts: row?.parts === true, valuation: row?.valuation === true };
}

/** 422 IMPORT_TOO_MANY_TRANSACTIONS {count, max} above IMPORT_HISTORICAL_MAX_TXNS (Q-P351n). */
export function assertTxnCap(count: number): void {
  if (count > IMPORT_HISTORICAL_MAX_TXNS) {
    throw AppError.unprocessableEntity(`This package has ${count} transactions, more than one import takes (${IMPORT_HISTORICAL_MAX_TXNS}).`,
      'IMPORT_TOO_MANY_TRANSACTIONS', { count, max: IMPORT_HISTORICAL_MAX_TXNS });
  }
}

// ── Refusals that need only the lists and controls (review S6) ─────

interface PartRow { n: number; seq: number; idx: number; v: Record<string, unknown> }

const rowAt = (part: PartType, r: { n: number; seq: number; idx: number }, sourceId?: string): RowAt =>
  ({ part, index: r.n - 1, seq: r.seq, rowInChunk: r.idx, ...(sourceId ? { sourceId } : {}) });

/** One part's rows with their position (n = 1-based row number in the part, as the job counts them). */
function partRowsSql(sessionId: string, part: PartType) {
  return sql`SELECT r.row_no AS seq, (e.i - 1)::int AS idx, (row_number() OVER (ORDER BY r.row_no, e.i))::int AS n, e.v AS v
    FROM import_rows r CROSS JOIN LATERAL jsonb_array_elements(r.data->'rows') WITH ORDINALITY AS e(v, i)
    WHERE r.session_id = ${sessionId}::uuid AND r.data->>'type' = ${part}`;
}

/** The first row (by row number) of `rows` that repeats the key of an earlier one. */
async function firstRepeat(ex: DbOrTx, sessionId: string, keySql: ReturnType<typeof sql>, where: ReturnType<typeof sql>): Promise<PartRow | null> {
  const r = await ex.execute(sql`
    WITH l AS (${partRowsSql(sessionId, 'lists')})
    SELECT seq, idx, n, v FROM (SELECT l.*, row_number() OVER (PARTITION BY ${keySql} ORDER BY n) AS k FROM l WHERE ${where}) x
    WHERE k > 1 ORDER BY n LIMIT 1`);
  return (r.rows as unknown as PartRow[])[0] ?? null;
}

/**
 * The refusals a commit can make from the lists and controls alone, before the
 * 202 (assertPackageReady) and again at the start of the job, naming the row
 * as the job does:
 *   - 422 IMPORT_DUPLICATE_SOURCE_ID: two list rows of one kind with the same
 *     sourceId (contact, job and name share one; tax_rate and tax_group one);
 *   - 422 IMPORT_LIST_ROW_INVALID {field: name}: two items with the same name,
 *     or two tags with the same name (any case) in one group;
 *   - for the inventory_valuation rows at the last date: 422
 *     IMPORT_ITEM_NOT_INVENTORY (the key is not an inventory part of the
 *     package), 400 AMOUNT_SUBCENT (U-311: value with no quantity and
 *     opposite signs are not refused; they post as given);
 *   - 422 IMPORT_VALUATION_REQUIRED when a transaction line has an amount on
 *     an inventory part's asset account and there is no valuation at the
 *     last date;
 *   - 422 IMPORT_ACCOUNT_MAP_SYSTEM_ROLE {field: accountMap} when the
 *     batch's accountMap says "create" for an account row with a systemRole
 *     (P35.1 review E-M1);
 *   - 422 IMPORT_DATE_IN_FUTURE {date, today} when the last date (the latest
 *     non-void transaction date) is after today (P35.1 review E-S6), naming
 *     the first such transaction row.
 */
export async function checkPackageRows(
  ex: DbOrTx, sessionId: string, lastDate: string | null, accountMap?: Record<string, string>, now = new Date(),
): Promise<void> {
  if (lastDate && lastDate > latestToday(now)) {
    const today = latestToday(now);
    const r = await ex.execute(sql`WITH t AS (${partRowsSql(sessionId, 'txns')})
      SELECT seq, idx, n, v FROM t WHERE (v->>'voided') = 'false' AND v->>'date' > ${today} ORDER BY n LIMIT 1`);
    const row = (r.rows as unknown as PartRow[])[0];
    const details = { field: 'date', date: lastDate, today };
    if (row) throw rowError(422, 'IMPORT_DATE_IN_FUTURE', futureMessage(today), rowAt('txns', row, String(row.v['sourceId'])), details);
    throw AppError.unprocessableEntity(futureMessage(today), 'IMPORT_DATE_IN_FUTURE', { part: 'txns', ...details });
  }
  const creates = Object.entries(accountMap ?? {}).filter(([, v]) => v === 'create').map(([k]) => k);
  if (creates.length > 0) {
    const r = await ex.execute(sql`WITH l AS (${partRowsSql(sessionId, 'lists')})
      SELECT seq, idx, n, v FROM l WHERE v->>'kind' = 'account' AND COALESCE(v->>'systemRole', '') <> ''
        AND v->>'sourceId' IN (${sql.join(creates.map((k) => sql`${k}`), sql`, `)}) ORDER BY n LIMIT 1`);
    const row = (r.rows as unknown as PartRow[])[0];
    if (row) throw systemRoleCreate(rowAt('lists', row, String(row.v['sourceId'])));
  }
  const dup = await firstRepeat(ex, sessionId,
    sql`CASE WHEN v->>'kind' IN ('contact', 'job', 'name') THEN 'contact' WHEN v->>'kind' IN ('tax_rate', 'tax_group') THEN 'tax'
      ELSE v->>'kind' END, v->>'sourceId'`, sql`true`);
  if (dup) {
    throw rowError(422, 'IMPORT_DUPLICATE_SOURCE_ID', 'Two list rows of the package have the same id.',
      rowAt('lists', dup, String(dup.v['sourceId'])), { field: 'sourceId' });
  }
  const item = await firstRepeat(ex, sessionId, sql`v->>'name'`, sql`v->>'kind' = 'item'`);
  if (item) {
    throw rowError(422, 'IMPORT_LIST_ROW_INVALID', 'Two items of the package have the same full name.',
      rowAt('lists', item, String(item.v['sourceId'])), { field: 'name' });
  }
  const tag = await firstRepeat(ex, sessionId, sql`v->>'groupRef', lower(v->>'name')`, sql`v->>'kind' = 'tag'`);
  if (tag) {
    throw rowError(422, 'IMPORT_LIST_ROW_INVALID', 'Two tags of the package have the same name in one group.',
      rowAt('lists', tag, String(tag.v['sourceId'])), { field: 'name' });
  }
  if (!lastDate) return;
  const parts = await ex.execute(sql`WITH l AS (${partRowsSql(sessionId, 'lists')})
    SELECT v->>'sourceId' AS id, v->>'assetAccountRef' AS asset FROM l WHERE v->>'kind' = 'item' AND v->>'itemType' = 'inventory_part'`);
  const partRows = parts.rows as Array<{ id: string; asset: string | null }>;
  const partIds = new Set(partRows.map((p) => p.id));
  const vals = await ex.execute(sql`WITH c AS (${partRowsSql(sessionId, 'controls')})
    SELECT seq, idx, n, v FROM c WHERE v->>'kind' = 'inventory_valuation' AND v->>'asOf' = ${lastDate} ORDER BY n`);
  const valRows = vals.rows as unknown as PartRow[];
  const valued = new Set<string>();
  for (const c of valRows) {
    const key = String(c.v['key']);
    const at = rowAt('controls', c, key);
    // Two valuations of one item at the last date would post its opening stock twice (P35.1 review, found with E-S6).
    if (valued.has(key)) throw rowError(422, 'IMPORT_DUPLICATE_SOURCE_ID', 'Two valuation rows of the package name the same item at its last date.', at, { field: 'key' });
    valued.add(key);
    if (!partIds.has(key)) {
      throw rowError(422, 'IMPORT_ITEM_NOT_INVENTORY', 'A valuation row names an item that is not an inventory part of the package.', at, { field: 'key' });
    }
    try { assertWholeCentAmount(c.v['amount'] as string | undefined, 'amount'); } catch (e) { atRow(e, at); }
    // U-311: no IMPORT_VALUATION_UNSUPPORTED: value at quantity 0 and opposite signs post exactly as given.
  }
  const assets = [...new Set(partRows.map((p) => p.asset).filter((a): a is string => !!a))];
  if (valRows.length === 0 && assets.length > 0) {
    const hit = await ex.execute(sql`
      SELECT 1 FROM import_rows r CROSS JOIN LATERAL jsonb_array_elements(r.data->'rows') t CROSS JOIN LATERAL jsonb_array_elements(t->'lines') ln
      WHERE r.session_id = ${sessionId}::uuid AND r.data->>'type' = 'txns' AND (t->>'voided') = 'false'
        AND (ln->>'amount')::numeric <> 0 AND ln->>'accountRef' IN (${sql.join(assets.map((a) => sql`${a}`), sql`, `)})
      LIMIT 1`);
    if (hit.rows.length > 0) valuationRequired(lastDate);
  }
}

/**
 * P35.1 review E-S6: "today" for a package's last date: the latest calendar date anywhere (UTC + 14 h), so a
 * transaction dated today in the books' own time zone is never refused, whatever the server's zone.
 */
export function latestToday(now = new Date()): string {
  return new Date(now.getTime() + 14 * 3_600_000).toISOString().slice(0, 10);
}

function futureMessage(today: string): string {
  return `A transaction of the package is dated after today (${today}). Inventory and history up to the package's last date become fixed, `
    + 'so the last date can not be in the future: correct or remove that transaction in QuickBooks, then export again.';
}

function systemRoleCreate(at: RowAt): AppError {
  return rowError(422, 'IMPORT_ACCOUNT_MAP_SYSTEM_ROLE',
    'The account map says to create an account that has a system role (Accounts Receivable, Accounts Payable, Sales Tax Payable or '
    + 'Undeposited Funds). Map it to the company\'s own account, or leave it out of the map.', at, { field: 'accountMap' });
}

function valuationRequired(lastDate: string | null): never {
  throw AppError.unprocessableEntity('The history posts to inventory but the package has no inventory valuation at its last date.',
    'IMPORT_VALUATION_REQUIRED', { lastDate });
}

/** The account holding a number: a batch-made one (batch) is never moved. */
interface NumberHolder { id: string; companyId: string | null; system: boolean; batch: boolean }
interface TaxItemRef { id: string; kind: 'item' | 'group'; rate: string | null; agencyId: string | null }
interface ItemRef { id: string | null; itemType: string }
interface TermsRef { name: string; dueDays?: number }
interface PostedTxn {
  id: string; type: string; date: string; voided: boolean; contactId: string | null; total: Decimal;
  /** A/R (debit − credit) and A/P (credit − debit) per contact. */
  ar: Map<string, Decimal>; ap: Map<string, Decimal>;
  /** Net debit on Payments Clearing (Undeposited Funds). */
  pc: Decimal;
}
/** A line as postOne builds it, before the head goes first. */
interface BuiltLine {
  value: Record<string, unknown>; amt: Decimal; role: 'ar' | 'ap' | 'stp' | 'pc' | undefined; contactId: string | null;
  accountType: string | undefined; bank: boolean; inventory: boolean;
  /** The account an expense can be paid from: a bank register (any bank detail type) or a credit card. */
  payFrom?: 'bank' | 'card';
}

export interface HistoricalInput {
  sessionId: string;
  sourceSystem: string;
  sourceScope: string;
  /** The package's last transaction date (L): opening stock is dated it. */
  lastDate: string | null;
  /** The batch's options.accountMap, keyed by an account row's sourceId: an account id of the company, or "create". */
  accountMap?: Record<string, string>;
  /**
   * U-331 (imports-digest-v3; a batch with options.digestVersion 3): a non-A/R, non-A/P line of a bill, vendor credit,
   * expense or card-credit deposit whose staged contactRef is the row's own contactRef (the same source id) posts with
   * no contact, so the vendor (or a check's payee) is not repeated as the line's customer.
   */
  purchaseLineNames?: boolean;
  /**
   * U-332 (imports-inventory-history-v1; a batch with options.inventoryHistory): the inventory_movement controls become
   * stock-ledger rows on their posted transactions, checked against the inventory_valuation controls at every date they
   * are given; the opening stock at the last date is then one GL-only journal entry per chunk of items (no movement).
   */
  inventoryHistory?: boolean;
}

/**
 * Posts the package (see the module comment). Runs inside the batch job's
 * transaction (ctx.tx) and its runAsImportJob marker of kind qbd_sdk
 * (postTransaction's historical mode needs it).
 */
export async function commitHistoricalPackage(ctx: CommitSessionContext, input: HistoricalInput): Promise<ImportCommitResult> {
  const { tx, tenantId, companyId, userId, batchId } = ctx;
  const facts = await packageFacts(tx, input.sessionId);
  assertTxnCap(facts.txns);
  // The precheck ran these before the 202; again here, under the company lock (backstop).
  await checkPackageRows(tx, input.sessionId, input.lastDate, input.accountMap);
  const externalIds: ExternalIdEntry[] = [];
  const counts: Record<string, number> = {};
  const bump = (k: string, n = 1) => { counts[k] = (counts[k] ?? 0) + n; };

  // ── 1. Lists ────────────────────────────────────────────────────
  ctx.progress('lists', 0, 0);
  const acct = new Map<string, string>();
  const tagGroupIds = new Map<string, string>();
  const tagIds = new Map<string, string>();
  const terms = new Map<string, TermsRef>();
  const contactIds = new Map<string, string>();
  // projects-v1 (U-35, review S10): a staged job's project (job source id -> project id).
  const projectIds = new Map<string, string>();
  const names = new Set<string>();
  const taxItems = new Map<string, TaxItemRef>();
  const taxCodes = new Map<string, string>();
  const itemRefs = new Map<string, ItemRef>();
  const agencyByVendor = new Map<string, string>();

  const scopeAccts = or(eq(accounts.companyId, companyId), isNull(accounts.companyId));
  const known = await tx.select({ id: accounts.id, number: accounts.accountNumber, name: accounts.name, type: accounts.accountType, tag: accounts.systemTag })
    .from(accounts).where(and(eq(accounts.tenantId, tenantId), scopeAccts)).orderBy(asc(accounts.createdAt), asc(accounts.id));
  const knownById = new Map(known.map((a) => [a.id, a]));
  const byNumber = new Map<string, (typeof known)[number]>();
  const byNameType = new Map<string, string>();
  for (const a of known) {
    if (a.number && !byNumber.has(a.number)) byNumber.set(a.number, a);
    const k = `${a.type}:${a.name.trim().toLowerCase()}`;
    if (!byNameType.has(k)) byNameType.set(k, a.id);
  }
  // Account numbers are unique in the tenant (idx_accounts_tenant_number), whichever company holds them.
  const numberHolders = new Map<string, NumberHolder>((await tx.select({
    n: accounts.accountNumber, id: accounts.id, companyId: accounts.companyId, isSystem: accounts.isSystem, tag: accounts.systemTag,
  }).from(accounts).where(and(eq(accounts.tenantId, tenantId), isNotNull(accounts.accountNumber))))
    .map((x) => [x.n!, { id: x.id, companyId: x.companyId, system: x.isSystem === true || !!x.tag, batch: false }]));
  // A tenant-shared account (company NULL: the seeded chart) is this company's alone when the tenant has no other.
  const onlyCompany = (await tx.select({ id: companies.id }).from(companies).where(eq(companies.tenantId, tenantId)).limit(2)).length === 1;
  const numberNotes = { renumberedStarter: [] as string[], withoutNumber: [] as string[] };
  let refColumns: Array<{ table: string; column: string }> | null = null;
  const knownContacts = await tx.select({ id: contacts.id, name: contacts.displayName, type: contacts.contactType }).from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), or(eq(contacts.companyId, companyId), isNull(contacts.companyId))))
    .orderBy(asc(contacts.createdAt), asc(contacts.id));
  const contactByName = new Map<string, { id: string; type: string }>();
  for (const c of knownContacts) {
    const k = c.name.trim().toLowerCase();
    if (!contactByName.has(k)) contactByName.set(k, { id: c.id, type: c.type });
  }
  // Every account a row lands on, and how: system-role rows may share their system account (two A/R accounts of
  // the source merge into the company's one); any other landing is once only (review B1).
  const claimed = new Map<string, 'system' | 'other'>();
  const claimAccount = (id: string, how: 'system' | 'other', at: RowAt, field: string) => {
    const prior = claimed.get(id);
    if (prior && (prior === 'other' || how === 'other')) {
      throw rowError(422, 'IMPORT_ACCOUNT_CLAIMED', 'Two accounts of the package land on the same account of the company.', at, { field });
    }
    claimed.set(id, how);
  };
  /** Whether any row of the database names the account (every uuid column *account_id, and a sub-account's parent). */
  const accountReferenced = async (id: string): Promise<boolean> => {
    refColumns ??= (await tx.execute(sql`
      SELECT table_name AS t, column_name AS c FROM information_schema.columns
      WHERE table_schema = current_schema() AND data_type = 'uuid'
        AND (column_name LIKE '%account_id' OR (table_name = 'accounts' AND column_name = 'parent_id'))
      ORDER BY 1, 2`)).rows.map((x) => ({ table: String((x as { t: string }).t), column: String((x as { c: string }).c) }));
    const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const probes = refColumns.map((rc) => sql`SELECT 1 FROM ${sql.raw(ident(rc.table))} WHERE ${sql.raw(ident(rc.column))} = ${id}::uuid`);
    if (probes.length === 0) return false;
    const hit = await tx.execute(sql`SELECT EXISTS (${sql.join(probes, sql` UNION ALL `)}) AS used`);
    return (hit.rows[0] as { used: boolean } | undefined)?.used === true;
  };
  /**
   * The number a new account of the package gets (owner 2026-12-02, "QuickBooks wins the number"): its staged
   * number when the tenant does not use it; when an unused starter account of this company's chart holds it (no
   * system role, nothing anywhere names it; a tenant-shared seeded account only when this is the tenant's one
   * company), that account goes inactive without its number and the package's takes it (counted:
   * accountsRenumberedStarter); otherwise none, the account keeps its name (counted: accountsWithoutNumber).
   */
  const freeNumber = async (n: string | undefined, sourceId: string): Promise<string | null> => {
    if (!n) return null;
    const holder = numberHolders.get(n);
    if (holder) {
      const ours = holder.companyId === companyId || (holder.companyId === null && onlyCompany);
      if (holder.batch || holder.system || !ours || claimed.has(holder.id) || await accountReferenced(holder.id)) {
        bump('accountsWithoutNumber');
        if (numberNotes.withoutNumber.length < NUMBER_NOTES_MAX) numberNotes.withoutNumber.push(sourceId);
        return null;
      }
      const [before] = await tx.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, holder.id)));
      const [after] = await tx.update(accounts).set({ accountNumber: null, isActive: false, updatedAt: new Date() })
        .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, holder.id))).returning();
      await auditLog(tenantId, 'update', 'account', holder.id, before ?? null, after ?? null, userId, tx);
      // Never matched by name afterwards: it is out of the way.
      claimed.set(holder.id, 'other');
      bump('accountsRenumberedStarter');
      if (numberNotes.renumberedStarter.length < NUMBER_NOTES_MAX) numberNotes.renumberedStarter.push(sourceId);
    }
    numberHolders.set(n, { id: '', companyId, system: false, batch: true });
    return n;
  };
  const claimedItems = new Set<string>();
  const claimedTags = new Set<string>();
  // U-317 (import-external-ids-v2): the records an earlier import of this source scope mapped the list rows to. A
  // row whose key maps to a live record of the same kind (and of this company, or shared) reuses it before any
  // number or name match (a record renamed since stays one record); a gone record falls back to name matching. A
  // number or name match never takes a record mapped to a key of the scope: it belongs to that source record (a new
  // source record with a mapped record's old name is a record of its own).
  const earlier = await liveListExternalIds(tx, { tenantId, companyId, sourceSystem: input.sourceSystem, sourceScope: input.sourceScope });
  const reserved = new Set([...earlier.values()].map((m) => m.entityId));
  const unreserved = <T extends { id: string }>(x: T | undefined): T | undefined => (x && !reserved.has(x.id) ? x : undefined);
  const knownContactIds = new Map(knownContacts.map((x) => [x.id, x]));
  const reuse = (r: { sourceType: string; sourceId: string }, kind: ExternalEntityKind): string | undefined => {
    const m = earlier.get(`${r.sourceType}\u0000${r.sourceId}`);
    return m && m.entityKind === kind ? m.entityId : undefined;
  };
  const reused = (kind: string) => { bump(`${kind}MatchedByExternalId`); bump('matchedByExternalId'); };
  // Records the batch creates inactive are made active (so history and the item checks can use them) and turned
  // inactive at the end of the commit. A record the company already had keeps its own state.
  const inactive = { accounts: [] as string[], contacts: [] as string[], items: [] as string[], tags: [] as string[], taxItems: [] as string[], taxCodes: [] as string[] };
  const { create: createItem } = await import('../items.service.js');

  const need = <T>(map: Map<string, T>, ref: string, at: RowAt, field: string): T => {
    const v = map.get(ref);
    if (v === undefined) {
      throw rowError(422, 'IMPORT_REF_MISSING', `The row names a ${field} that is not staged before it.`, at, { field });
    }
    return v;
  };
  const ensureAgency = async (vendorId: string): Promise<string> => {
    const known2 = agencyByVendor.get(vendorId);
    if (known2) return known2;
    await tx.insert(salesTaxAgencies).values({ tenantId, companyId, vendorId }).onConflictDoNothing();
    const [ag] = await tx.select({ id: salesTaxAgencies.id }).from(salesTaxAgencies)
      .where(and(eq(salesTaxAgencies.companyId, companyId), eq(salesTaxAgencies.vendorId, vendorId))).limit(1);
    agencyByVendor.set(vendorId, ag!.id);
    return ag!.id;
  };
  const listRowInvalid = (at: RowAt, field: string, message: string) =>
    rowError(422, 'IMPORT_LIST_ROW_INVALID', message, at, { field });

  for await (const { row: r, at } of stagedRows<ImportStagedListRow>(tx, input.sessionId, 'lists')) {
    at.sourceId = r.sourceId;
    try {
      switch (r.kind) {
        case 'account': {
          let id: string | undefined;
          // The batch's accountMap, keyed by the account's sourceId: an account of the company, or "create".
          const mapped = input.accountMap?.[r.sourceId];
          // P35.1 review E-M1: a system-role row is the company's system account (or one made with that role); "create"
          // would make a plain account the engine never treats as A/R, A/P, Sales Tax Payable or Payments Clearing.
          if (r.systemRole && mapped === 'create') throw systemRoleCreate(at);
          if (mapped && mapped !== 'create') {
            if (!knownById.has(mapped)) {
              throw rowError(422, 'IMPORT_ACCOUNT_MAP_INVALID', 'The account map names an account this company does not have.', at, { field: 'accountMap' });
            }
            claimAccount(mapped, 'other', at, 'accountMap');
            id = mapped;
            bump('accountsMapped');
          } else if (r.systemRole) {
            id = (await findSystemAccountId(tenantId, r.systemRole, tx)) ?? undefined;
            if (!id) {
              const [ins] = await tx.insert(accounts).values({
                tenantId, companyId, accountNumber: await freeNumber(r.number, r.sourceId), name: r.name, accountType: r.accountType, detailType: r.systemRole,
                isSystem: true, systemTag: r.systemRole, importBatchId: batchId,
              }).returning({ id: accounts.id });
              id = ins!.id;
              bump('accountsCreated');
            } else bump('accountsMatched');
            claimAccount(id, 'system', at, 'systemRole');
          } else {
            // An account the company already had: by number only when its type and name match too (a seeded chart
            // reuses numbers for other accounts), else by type and name. A name match already claimed is passed
            // over (same-named sub-accounts of different parents stay two accounts). Never one this batch created.
            const lname = r.name.trim().toLowerCase();
            const prior = mapped !== 'create' ? reuse(r, 'account') : undefined;
            const byExt = prior && knownById.has(prior) ? knownById.get(prior)! : undefined;
            // The mapped account must still be of the row's type: an account whose type changed in the source is
            // refused rather than posted to an account of another type (review #170).
            if (byExt && byExt.type !== r.accountType) {
              throw rowError(422, 'IMPORT_LIST_ROW_INVALID', 'An earlier import brought this account in as another type; it can not be reused.', at,
                { field: 'accountType' });
            }
            const num = mapped !== 'create' && !byExt && r.number ? byNumber.get(r.number) : undefined;
            const byNum = unreserved(num && num.type === r.accountType && num.name.trim().toLowerCase() === lname ? num : undefined);
            const nameHit = mapped !== 'create' && !byExt && !byNum ? byNameType.get(`${r.accountType}:${lname}`) : undefined;
            const byName = nameHit && !reserved.has(nameHit) ? nameHit : undefined;
            if (byExt) {
              if (claimed.has(byExt.id) && !(byExt.tag && claimed.get(byExt.id) === 'system')) {
                throw rowError(422, 'IMPORT_ACCOUNT_CLAIMED', CLAIMED_TWICE, at, { field: 'sourceId' });
              }
              claimAccount(byExt.id, byExt.tag ? 'system' : 'other', at, 'sourceId');
              id = byExt.id;
              bump('accountsMatched');
              reused('accounts');
            } else if (byNum) {
              claimAccount(byNum.id, byNum.tag ? 'system' : 'other', at, 'number');
              id = byNum.id;
              bump('accountsMatched');
            } else if (byName && !claimed.has(byName)) {
              claimAccount(byName, knownById.get(byName)?.tag ? 'system' : 'other', at, 'name');
              id = byName;
              bump('accountsMatched');
            } else {
              const parentId = r.parentRef ? need(acct, r.parentRef, at, 'parentRef') : null;
              const detailType = r.qbType === 'Bank' ? 'bank' : r.qbType === 'CreditCard' ? 'credit_card' : null;
              const [ins] = await tx.insert(accounts).values({
                tenantId, companyId, accountNumber: await freeNumber(r.number, r.sourceId), name: r.name, accountType: r.accountType, detailType,
                parentId, importBatchId: batchId,
              }).returning({ id: accounts.id });
              id = ins!.id;
              claimed.set(id, 'other');
              if (!r.active) inactive.accounts.push(id);
              bump('accountsCreated');
            }
          }
          acct.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'account', entityId: id });
          break;
        }
        case 'tag_group': {
          const prior = reuse(r, 'tag_group');
          const [byExt] = prior ? await tx.select({ id: tagGroups.id }).from(tagGroups).where(and(eq(tagGroups.tenantId, tenantId),
            or(eq(tagGroups.companyId, companyId), isNull(tagGroups.companyId)), eq(tagGroups.id, prior))).limit(1) : [];
          if (byExt) reused('tagGroups');
          const [found] = byExt ? [byExt] : [unreserved((await tx.select({ id: tagGroups.id }).from(tagGroups).where(and(eq(tagGroups.tenantId, tenantId),
            or(eq(tagGroups.companyId, companyId), isNull(tagGroups.companyId)), sql`lower(${tagGroups.name}) = ${r.name.toLowerCase()}`)).limit(1))[0])];
          const id = found?.id ?? (await tx.insert(tagGroups).values({ tenantId, companyId, name: r.name, importBatchId: batchId })
            .returning({ id: tagGroups.id }))[0]!.id;
          tagGroupIds.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'tag_group', entityId: id });
          break;
        }
        case 'tag': {
          const groupId = need(tagGroupIds, r.groupRef, at, 'groupRef');
          const prior = reuse(r, 'tag');
          const [byExt] = prior ? await tx.select({ id: tags.id, groupId: tags.groupId }).from(tags).where(and(eq(tags.tenantId, tenantId),
            or(eq(tags.companyId, companyId), isNull(tags.companyId)), eq(tags.id, prior))).limit(1) : [];
          if (byExt && byExt.groupId !== groupId) {
            throw listRowInvalid(at, 'groupRef', 'An earlier import brought this class in under another group; it can not be reused.');
          }
          if (byExt && claimedTags.has(byExt.id)) throw listRowInvalid(at, 'sourceId', CLAIMED_TWICE);
          if (byExt) reused('tags');
          const [found] = byExt ? [byExt] : [unreserved((await tx.select({ id: tags.id }).from(tags).where(and(eq(tags.tenantId, tenantId), eq(tags.groupId, groupId),
            sql`lower(${tags.name}) = ${r.name.toLowerCase()}`)).limit(1))[0])];
          // Never a tag this batch created or matched before (review S3).
          if (found && claimedTags.has(found.id)) throw listRowInvalid(at, 'name', 'Two tags of the package have the same name in one group.');
          const id = found?.id ?? (await tx.insert(tags).values({ tenantId, companyId, groupId, name: r.name, importBatchId: batchId })
            .returning({ id: tags.id }))[0]!.id;
          claimedTags.add(id);
          if (!found) {
            bump('tagsCreated');
            if (!r.active) inactive.tags.push(id);
          }
          tagIds.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'tag', entityId: id });
          break;
        }
        case 'terms':
          terms.set(r.sourceId, { name: r.name, ...(!r.dateDriven && r.dueDays !== undefined ? { dueDays: r.dueDays } : {}) });
          break;
        case 'payment_method':
          bump('paymentMethodsNotKept');
          break;
        case 'contact': {
          const t = r.termsRef ? need(terms, r.termsRef, at, 'termsRef') : null;
          const prior = reuse(r, 'contact');
          const byExt = prior ? knownContactIds.get(prior) : undefined;
          if (byExt) reused('contacts');
          const hit = byExt ?? unreserved(contactByName.get(r.displayName.trim().toLowerCase()));
          let id: string;
          if (hit) {
            id = hit.id;
            if (hit.type !== r.contactType && hit.type !== 'both') {
              // P35.1 review E-M8: the change of a contact the company already had is audited, as a contact edit is.
              const [before] = await tx.select().from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)));
              const [after] = await tx.update(contacts).set({ contactType: 'both', updatedAt: new Date() })
                .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id))).returning();
              await auditLog(tenantId, 'update', 'contact', id, before ?? null, after ?? null, userId, tx);
              hit.type = 'both';
            }
            bump('contactsMatched');
          } else {
            const [ins] = await tx.insert(contacts).values({
              tenantId, companyId, contactType: r.contactType, displayName: r.displayName, companyName: r.companyName ?? null,
              defaultPaymentTerms: t?.name ?? null, defaultTermsDays: t?.dueDays ?? null, importBatchId: batchId,
              // The source's details (owner 2026-12-02), checked at stage against the contact service's caps.
              firstName: r.firstName ?? null, lastName: r.lastName ?? null, email: r.email ?? null, phone: r.phone ?? null,
              billingLine1: r.billingLine1 ?? null, billingLine2: r.billingLine2 ?? null, billingCity: r.billingCity ?? null,
              billingState: r.billingState ?? null, billingZip: r.billingZip ?? null, ...(r.billingCountry ? { billingCountry: r.billingCountry } : {}),
              shippingLine1: r.shippingLine1 ?? null, shippingLine2: r.shippingLine2 ?? null, shippingCity: r.shippingCity ?? null,
              shippingState: r.shippingState ?? null, shippingZip: r.shippingZip ?? null, ...(r.shippingCountry ? { shippingCountry: r.shippingCountry } : {}),
              vendorAccountNumber: r.vendorAccountNumber?.trim() || null, is1099Eligible: r.is1099Eligible === true, notes: r.notes ?? null,
            }).returning({ id: contacts.id });
            id = ins!.id;
            if (!r.active) inactive.contacts.push(id);
            contactByName.set(r.displayName.trim().toLowerCase(), { id, type: r.contactType });
            bump('contactsCreated');
          }
          if (r.taxAgency) await ensureAgency(id);
          contactIds.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'contact', entityId: id });
          break;
        }
        case 'job': {
          const id = need(contactIds, r.customerRef, at, 'customerRef');
          contactIds.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'contact', entityId: id });
          bump('jobsFolded');
          // projects-v1 (U-35, review S10): the job is also a project under its customer, named with its path
          // below the customer ("Job", a sub-job "Job:Sub"). One already there by name (a re-import, or the
          // owner's) is reused; a new one is stamped with the batch, so the undo removes it (RS8).
          const full = r.name.trim();
          const projectName = (full.includes(':') ? full.slice(full.indexOf(':') + 1) : full).trim().slice(0, 100) || full.slice(0, 100);
          const [hit] = await tx.select({ id: projects.id }).from(projects)
            .where(and(eq(projects.tenantId, tenantId), eq(projects.customerId, id), sql`lower(${projects.name}) = ${projectName.toLowerCase()}`)).limit(1);
          if (hit) {
            projectIds.set(r.sourceId, hit.id);
            bump('projectsMatched');
          } else {
            const [ins] = await tx.insert(projects).values({
              tenantId, companyId, customerId: id, name: projectName, isActive: r.active !== false, importBatchId: batchId,
            }).returning({ id: projects.id });
            projectIds.set(r.sourceId, ins!.id);
            bump('projectsCreated');
          }
          break;
        }
        case 'name':
          names.add(r.sourceId);
          bump('namesWithoutContact');
          break;
        case 'tax_rate': {
          const rate = D(r.ratePercent).div(100);
          if (rate.decimalPlaces() > 6 || rate.isNegative() || rate.greaterThanOrEqualTo(10)) {
            throw listRowInvalid(at, 'ratePercent', 'The tax rate has more places than the engine keeps, or is out of range.');
          }
          const agencyId = r.agencyRef ? await ensureAgency(need(contactIds, r.agencyRef, at, 'agencyRef')) : null;
          const [found] = await tx.select({ id: salesTaxItems.id, kind: salesTaxItems.kind, rate: salesTaxItems.rate, agencyId: salesTaxItems.agencyId })
            .from(salesTaxItems).where(and(eq(salesTaxItems.companyId, companyId), isNull(salesTaxItems.legacyRate),
              sql`lower(${salesTaxItems.name}) = ${r.name.toLowerCase()}`)).limit(1);
          if (found && found.kind !== 'item') throw listRowInvalid(at, 'name', 'A sales tax group already has this name.');
          const ref: TaxItemRef = found
            ? { id: found.id, kind: 'item', rate: found.rate, agencyId: found.agencyId }
            : { id: (await tx.insert(salesTaxItems).values({ tenantId, companyId, kind: 'item', name: r.name, rate: rate.toFixed(6), agencyId })
              .returning({ id: salesTaxItems.id }))[0]!.id, kind: 'item', rate: rate.toFixed(6), agencyId };
          if (!found) {
            bump('taxItemsCreated');
            if (!r.active) inactive.taxItems.push(ref.id);
          }
          taxItems.set(r.sourceId, ref);
          break;
        }
        case 'tax_group': {
          const members = r.memberRefs.map((m) => need(taxItems, m, at, 'memberRefs'));
          if (members.length > 10 || members.some((m) => m.kind !== 'item') || new Set(members.map((m) => m.id)).size !== members.length) {
            throw listRowInvalid(at, 'memberRefs', 'A sales tax group has 1 to 10 different sales tax items.');
          }
          const [found] = await tx.select({ id: salesTaxItems.id, kind: salesTaxItems.kind }).from(salesTaxItems)
            .where(and(eq(salesTaxItems.companyId, companyId), isNull(salesTaxItems.legacyRate),
              sql`lower(${salesTaxItems.name}) = ${r.name.toLowerCase()}`)).limit(1);
          if (found && found.kind !== 'group') throw listRowInvalid(at, 'name', 'A sales tax item already has this name.');
          let id = found?.id;
          if (!id) {
            id = (await tx.insert(salesTaxItems).values({ tenantId, companyId, kind: 'group', name: r.name })
              .returning({ id: salesTaxItems.id }))[0]!.id;
            await tx.insert(salesTaxGroupMembers).values(members.map((m, i) => ({ tenantId, companyId, groupId: id!, itemId: m.id, sortOrder: i })));
            bump('taxGroupsCreated');
            if (!r.active) inactive.taxItems.push(id);
          }
          taxItems.set(r.sourceId, { id, kind: 'group', rate: null, agencyId: null });
          break;
        }
        case 'tax_code': {
          const [found] = await tx.select({ id: salesTaxCodes.id }).from(salesTaxCodes)
            .where(and(eq(salesTaxCodes.companyId, companyId), sql`lower(${salesTaxCodes.code}) = ${r.code.toLowerCase()}`)).limit(1);
          const id = found?.id ?? (await tx.insert(salesTaxCodes).values({ tenantId, companyId, code: r.code, name: r.name, taxable: r.taxable })
            .returning({ id: salesTaxCodes.id }))[0]!.id;
          if (!found && !r.active) inactive.taxCodes.push(id);
          taxCodes.set(r.sourceId, id);
          break;
        }
        case 'item': {
          for (const f of ['salesPrice', 'purchaseCost'] as const) {
            if (r[f] !== undefined && D(r[f]).decimalPlaces() > 4) throw listRowInvalid(at, f, 'A price has more than 4 decimal places.');
          }
          // parentRef is information only (the engine's items are flat; name is the full name), but must resolve.
          if (r.parentRef) need(itemRefs, r.parentRef, at, 'parentRef');
          const prior = reuse(r, 'item');
          const [byExt] = prior ? await tx.select({ id: items.id, companyId: items.companyId, itemType: items.itemType }).from(items)
            .where(and(eq(items.tenantId, tenantId), eq(items.id, prior), or(eq(items.companyId, companyId), isNull(items.companyId)))).limit(1) : [];
          const [found] = byExt ? [byExt] : await tx.select({ id: items.id, companyId: items.companyId, itemType: items.itemType }).from(items)
            .where(and(eq(items.tenantId, tenantId), eq(items.name, r.name))).limit(1);
          if (found && found.companyId && found.companyId !== companyId) throw listRowInvalid(at, 'name', 'Another company has an item with this name.');
          // Item names are unique in the tenant: a mapped item with this name can not be matched nor named again.
          if (found && !byExt && reserved.has(found.id)) {
            throw listRowInvalid(at, 'name', 'An earlier import of this source brought in another item with this name.');
          }
          if (byExt && claimedItems.has(byExt.id)) throw listRowInvalid(at, 'sourceId', CLAIMED_TWICE);
          if (byExt) reused('items');
          if (found) {
            // Never an item this batch created or matched before (review S3).
            if (claimedItems.has(found.id)) throw listRowInvalid(at, 'name', 'Two items of the package have the same full name.');
            claimedItems.add(found.id);
            itemRefs.set(r.sourceId, { id: found.id, itemType: found.itemType });
            externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'item', entityId: found.id });
            bump('itemsMatched');
            break;
          }
          const ref = (k: string | undefined, f: string) => (k ? need(acct, k, at, f) : null);
          const income = ref(r.incomeAccountRef, 'incomeAccountRef');
          const expense = ref(r.expenseAccountRef, 'expenseAccountRef');
          const asset = ref(r.assetAccountRef, 'assetAccountRef');
          const cogs = ref(r.cogsAccountRef, 'cogsAccountRef');
          const incomeAccountId = income ?? expense ?? cogs;
          if (!incomeAccountId) {
            // No account at all (a subtotal): nothing posts to it; lines naming it carry no item.
            itemRefs.set(r.sourceId, { id: null, itemType: r.itemType });
            bump('itemsWithoutAccount');
            break;
          }
          const created = await createItem(tenantId, {
            name: r.name, itemType: r.itemType, incomeAccountId,
            unitPrice: r.itemType === 'discount' && r.pricePercent ? null : (r.salesPrice ?? null),
            discountPercent: r.itemType === 'discount' ? (r.pricePercent ?? null) : null,
            purchaseCost: r.purchaseCost ?? null, expenseAccountId: expense, assetAccountId: asset, cogsAccountId: cogs,
            taxCodeId: r.taxCodeRef ? need(taxCodes, r.taxCodeRef, at, 'taxCodeRef') : null,
          } as never, userId, companyId, tx);
          const id = (created as { id: string }).id;
          claimedItems.add(id);
          await tx.update(items).set({ importBatchId: batchId }).where(and(eq(items.tenantId, tenantId), eq(items.id, id)));
          if (!r.active) inactive.items.push(id);
          itemRefs.set(r.sourceId, { id, itemType: r.itemType });
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'item', entityId: id });
          bump('itemsCreated');
          break;
        }
      }
    } catch (e) { atRow(e, at); }
    bump('listRows');
  }

  // ── 2. Transactions ─────────────────────────────────────────────
  const acctRows = await tx.select({ id: accounts.id, tag: accounts.systemTag, detailType: accounts.detailType, type: accounts.accountType })
    .from(accounts).where(and(eq(accounts.tenantId, tenantId), scopeAccts));
  const roleOf = new Map<string, 'ar' | 'ap' | 'stp' | 'pc'>();
  const typeOf = new Map<string, string>();
  const bankish = new Set<string>();
  const payFromOf = new Map<string, 'bank' | 'card'>();
  for (const a of acctRows) {
    typeOf.set(a.id, a.type);
    if (a.detailType === 'bank') bankish.add(a.id);
    if (a.type === 'asset' && isBankDetailType(a.detailType)) payFromOf.set(a.id, 'bank');
    else if (a.type === 'liability' && a.detailType === 'credit_card') payFromOf.set(a.id, 'card');
    if (a.tag === 'accounts_receivable') roleOf.set(a.id, 'ar');
    else if (a.tag === 'accounts_payable') roleOf.set(a.id, 'ap');
    else if (a.tag === 'sales_tax_payable') roleOf.set(a.id, 'stp');
    else if (a.tag === 'payments_clearing') roleOf.set(a.id, 'pc');
  }
  const pcAccounts = [...roleOf].filter(([, r]) => r === 'pc').map(([id]) => id);
  const inventoryAccts = new Set(await inventoryAssetAccountIds(tx, tenantId, companyId));
  let historyInventory: string | null = null;
  let sawInventory = false;
  let systemAr: string | null = null;
  const posted = new Map<string, PostedTxn>();
  // U-277: every posted line the source reconciled: (transaction, line order), its account, amount and date.
  const reconciledLines: Array<{ transactionId: string; lineOrder: number; accountId: string; sourceAccount: string; amount: Decimal; date: string }> = [];
  /** Payments whose staged header.total is checked once their links set their cash total. */
  const paymentTotals = new Map<string, { total: Decimal; at: RowAt }>();
  /** The highest imported check number per bank account: the check counter moves past it at the end (never back). */
  const checkHighs = new Map<string, number>();
  const toStamp: string[] = [];
  const stamp = async () => {
    if (toStamp.length === 0) return;
    await tx.update(transactions).set({ importBatchId: batchId })
      .where(and(eq(transactions.tenantId, tenantId), inArray(transactions.id, toStamp.splice(0))));
  };
  // Account balances: one net change per account, applied once at the end (review S5).
  const balanceDeltas = new Map<string, Decimal>();
  const deferBalances = (ls: ReadonlyArray<{ accountId: string; debit?: string; credit?: string }>) => {
    for (const l of ls) {
      const d = D(l.debit).minus(D(l.credit));
      if (!d.isZero()) balanceDeltas.set(l.accountId, (balanceDeltas.get(l.accountId) ?? D(0)).plus(d));
    }
  };
  const resolveContact = (ref: string | undefined, at: RowAt, field: string): string | null => {
    if (!ref) return null;
    if (names.has(ref)) return null;
    return need(contactIds, ref, at, field);
  };
  let n = 0;
  let analyzeAt = ANALYZE_FIRST_AT;
  for await (const { row: r, at } of stagedRows<ImportStagedTxnRow>(tx, input.sessionId, 'txns')) {
    at.sourceId = r.sourceId;
    n++;
    assertTxnCap(n);
    if (posted.has(r.sourceId)) throw rowError(422, 'IMPORT_DUPLICATE_SOURCE_ID', 'Two transactions of the package have the same id.', at);
    let entry: PostedTxn;
    try {
      entry = await postOne(r, at);
    } catch (e) { atRow(e, at); }
    posted.set(r.sourceId, entry);
    externalIds.push({ sourceType: r.origType, sourceId: r.sourceId, entityKind: 'transaction', entityId: entry.id });
    toStamp.push(entry.id);
    if (toStamp.length >= STAMP_EVERY) await stamp();
    if (n === analyzeAt) {
      await refreshPlannerStats(tx, POSTING_TABLES);
      analyzeAt *= 2;
    }
    if (n % 200 === 0) ctx.progress('transactions', n, facts.txns);
  }
  await stamp();
  ctx.progress('transactions', n, facts.txns);

  /**
   * The head line's index: the header customer's A/R line of an invoice or credit memo; the line a sales receipt or
   * deposit went into: the one debit line on Payments Clearing or a bank account, else the one debit line on another
   * asset account (not A/R, not inventory; a deposit's Payments Clearing lines are what it takes). Several: the one
   * equal to header.total. -1: none (an invoice with no A/R line gets one at 0.00; a document with no lines needs none).
   */
  function headIndex(r: ImportStagedTxnRow, built: BuiltLine[], headerContact: string | null, at: RowAt): number {
    if (r.type === 'invoice' || r.type === 'credit_memo') return built.findIndex((b) => b.role === 'ar' && b.contactId === headerContact);
    if (built.length === 0) return -1;
    if (r.type === 'expense') {
      // Its zero lines are kept, so its built lines are its staged lines (postOne posted it as a journal entry when
      // payFromLine found none).
      const k = payFromLine(r, at);
      if (k < 0) throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'A check or card charge needs the line it was paid from.', at, { field: 'lines' });
      return k;
    }
    const asset = (b: BuiltLine) => !b.amt.lessThan(0) && b.accountType === 'asset' && b.role !== 'ar' && !b.inventory
      && !(r.type === 'deposit' && b.role === 'pc');
    const pick = (f: (b: BuiltLine) => boolean) => built.map((b, i) => (f(b) ? i : -1)).filter((i) => i >= 0);
    const total = r.header?.total;
    if (r.type === 'deposit' && r.header?.depositToRef !== undefined) {
      // imports-historical-typed-v2: the account it went into. A credit card account: a card credit (as Record Card
      // Credit posts it), its one debit (or 0.00) line on the card is the head. Another account: the lines on it that
      // could be the head, else none.
      const to = need(acct, r.header.depositToRef, at, 'header.depositToRef');
      const card = payFromOf.get(to) === 'card';
      let d = pick((b) => b.value['accountId'] === to && (card ? !b.amt.lessThan(0) : asset(b)));
      if (!card && d.length > 1 && total !== undefined) d = d.filter((i) => built[i]!.amt.equals(total));
      if (d.length !== 1) {
        throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', card
          ? 'A card credit needs exactly one debit line on its credit card account.'
          : 'The deposit has no single line on the account it went into that can be its head.', at, { field: 'header.depositToRef' });
      }
      return d[0]!;
    }
    let c = pick((b) => asset(b) && (b.role === 'pc' || b.bank));
    if (c.length === 0) c = pick(asset);
    if (c.length > 1 && total !== undefined) c = c.filter((i) => built[i]!.amt.equals(total));
    if (c.length !== 1) {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'The account this was deposited to can not be told from its lines (stage header.total).',
        at, { field: 'lines' });
    }
    return c[0]!;
  }

  /**
   * imports-historical-expense-v1: the staged line an expense was paid from, a credit (or 0.00) line on a bank or credit
   * card account: the one on header.payFromRef's account when that is staged, else the only such line, else the only
   * one of them with an amount; -1 when it can not be told. Never picked by total, so a check's head is the account the check readers
   * report (the credit line on the bank account).
   */
  function payFromLine(r: ImportStagedTxnRow, at: RowAt): number {
    const pref = r.header?.payFromRef !== undefined ? need(acct, r.header.payFromRef, at, 'header.payFromRef') : undefined;
    const c = r.lines.map((l, i) => {
      const id = acct.get(l.accountRef);
      return id !== undefined && payFromOf.has(id) && !D(l.amount).greaterThan(0) && (pref === undefined || id === pref) ? i : -1;
    }).filter((i) => i >= 0);
    if (c.length === 1) return c[0]!;
    // More than one: the only one with an amount (a 0.00 line on another bank or card account is not what paid it).
    const paid = c.filter((i) => !D(r.lines[i]!.amount).isZero());
    return paid.length === 1 ? paid[0]! : -1;
  }

  async function postOne(r: ImportStagedTxnRow, at: RowAt, note?: string): Promise<PostedTxn> {
    if (r.header?.payFromRef !== undefined && r.type !== 'expense') {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'Only a check or card charge (expense) takes payFromRef.', at, { field: 'header.payFromRef' });
    }
    // imports-historical-typed-v2: an item receipt is a bill; the account a deposit went into, a deposit's.
    if (r.header?.billReceived !== undefined && r.type !== 'bill') {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'Only a bill takes billReceived.', at, { field: 'header.billReceived' });
    }
    if (r.header?.depositToRef !== undefined && r.type !== 'deposit') {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'Only a deposit takes depositToRef.', at, { field: 'header.depositToRef' });
    }
    // A check or card charge whose pay-from line can not be told (no bank or credit card credit line, or more than one
    // and no header.payFromRef naming one) posts as a journal entry with its lines as given, labelled, so it still ties out.
    if (r.type === 'expense' && !r.voided && payFromLine(r, at) < 0) {
      const { isCheck: _isCheck, checkNumber, payFromRef: _payFromRef, ...rest } = r.header ?? {};
      // The check number stays its reference when the source gave no other.
      const number = r.number ?? (checkNumber !== undefined ? String(checkNumber) : undefined);
      return postOne({ ...r, type: 'journal_entry', header: rest, ...(number !== undefined ? { number } : {}) }, at,
        'posted as a journal entry: the bank or credit card account it was paid from can not be told from its lines');
    }
    const typed = r.type !== 'journal_entry';
    const headerContact = resolveContact(r.contactRef, at, 'contactRef');
    if ((AR_TYPES.has(r.type) || AP_TYPES.has(r.type)) && !headerContact) {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'This document type needs its customer or vendor.', at, { field: 'contactRef' });
    }
    const header = r.header ?? {};
    if (header.total !== undefined) assertWholeCentAmount(header.total, 'header.total');
    // imports-historical-expense-v1: check fields only on an expense, a check number only on a check.
    if ((header.isCheck !== undefined || header.checkNumber !== undefined) && r.type !== 'expense') {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'Only a check or card charge (expense) takes isCheck and checkNumber.', at,
        { field: header.isCheck !== undefined ? 'header.isCheck' : 'header.checkNumber' });
    }
    const isCheck = r.type === 'expense' && header.isCheck === true;
    if (header.checkNumber !== undefined && !isCheck) {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'A check number needs header.isCheck.', at, { field: 'header.checkNumber' });
    }
    // Zero lines of a document the readers lay out by line (its head may be 0.00) are kept; elsewhere dropped.
    const keepZero = HEAD_TYPES.has(r.type) && !r.voided;
    const built: BuiltLine[] = [];
    const ar = new Map<string, Decimal>();
    const ap = new Map<string, Decimal>();
    let stp = D(0);
    let pc = D(0);
    let stpLines = 0;
    let debits = D(0);
    const ownReconciled: Array<{ line: BuiltLine; accountId: string; sourceAccount: string; amount: Decimal }> = [];
    // U-331: lines naming the row's own vendor or payee post with no name (a deposit only when it is a card credit).
    const dropOwnName = input.purchaseLineNames === true && r.contactRef !== undefined && PURCHASE_NAME_TYPES.has(r.type)
      && (r.type !== 'deposit' || (header.depositToRef !== undefined && payFromOf.get(need(acct, header.depositToRef, at, 'header.depositToRef')) === 'card'));
    for (const [k, l] of r.lines.entries()) {
      const amt = D(l.amount);
      // imports-historical-typed-v2: a part line of an inventory adjustment that changes only the quantity has no
      // amount; it is kept, with its item and quantity change.
      const qtyOnly = r.type === 'inventory_adjustment' && !r.voided && l.itemRef !== undefined && l.qty !== undefined && !D(l.qty).isZero();
      if (amt.isZero() && !keepZero && !qtyOnly) continue;
      if (r.voided) throw rowError(422, 'IMPORT_VOID_HAS_AMOUNTS', 'A void transaction has a line with an amount.', at, { field: `lines.${k}.amount` });
      let accountId = need(acct, l.accountRef, at, `lines.${k}.accountRef`);
      let inventory = false;
      if (inventoryAccts.has(accountId)) {
        historyInventory ??= await historyAccount(ctx, 'inventory');
        accountId = historyInventory;
        inventory = true;
        if (!amt.isZero()) sawInventory = true;
      }
      const role = roleOf.get(accountId);
      let contactId = resolveContact(l.contactRef, at, `lines.${k}.contactRef`);
      if (dropOwnName && l.contactRef === r.contactRef && role !== 'ar' && role !== 'ap') contactId = null;
      if ((role === 'ar' || role === 'ap') && NO_AR_AP_TYPES.has(r.type)) {
        throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', NO_AR_AP_TYPES.get(r.type)!, at, { field: `lines.${k}` });
      }
      if ((role === 'ar' || role === 'ap') && !contactId) {
        if (!typed || !headerContact) {
          throw rowError(422, 'IMPORT_AR_AP_NAME_REQUIRED', 'A line on Accounts Receivable or Accounts Payable needs its customer or vendor.',
            at, { field: `lines.${k}.contactRef` });
        }
        contactId = headerContact;
      }
      if (role === 'ar') {
        if (AP_TYPES.has(r.type) || (AR_TYPES.has(r.type) && contactId !== headerContact)) {
          throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'This document has an Accounts Receivable line it can not carry.', at, { field: `lines.${k}` });
        }
        ar.set(contactId!, (ar.get(contactId!) ?? D(0)).plus(amt));
      } else if (role === 'ap') {
        if (AR_TYPES.has(r.type) || (AP_TYPES.has(r.type) && contactId !== headerContact)) {
          throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'This document has an Accounts Payable line it can not carry.', at, { field: `lines.${k}` });
        }
        ap.set(contactId!, (ap.get(contactId!) ?? D(0)).minus(amt));
      } else if (role === 'stp') {
        stp = stp.minus(amt);
        if (!amt.isZero()) stpLines++;
      } else if (role === 'pc') {
        pc = pc.plus(amt);
      }
      const item = l.itemRef ? need(itemRefs, l.itemRef, at, `lines.${k}.itemRef`) : null;
      // An inventory part stays on the form lines of sales and purchase documents, with its quantity and rate. It moves
      // no stock: costing never runs on history (its stock comes from the valuation), so the line has no movement.
      const itemId = item && item.id && (item.itemType !== 'inventory_part' || (INVENTORY_DOCUMENT_TYPES.has(r.type) && !l.lineRole)) ? item.id : null;
      if (amt.isPositive()) debits = debits.plus(amt);
      built.push({
        amt, role, contactId, accountType: typeOf.get(accountId), bank: bankish.has(accountId), inventory, payFrom: payFromOf.get(accountId),
        value: {
          accountId, debit: amt.isPositive() ? amt.toFixed() : '0', credit: amt.isNegative() ? amt.negated().toFixed() : '0',
          description: l.description ?? null, contactId, tagId: l.tagRef ? need(tagIds, l.tagRef, at, `lines.${k}.tagRef`) : null,
          // projects-v1: a line naming a job carries its project (sales documents take the header's).
          ...(!SALES_TYPES.has(r.type) && contactId && l.contactRef && projectIds.has(l.contactRef) ? { projectId: projectIds.get(l.contactRef)! } : {}),
          ...(itemId ? { itemId, ...(l.qty !== undefined ? { quantity: l.qty } : {}), ...(l.rate !== undefined ? { unitPrice: l.rate } : {}) } : {}),
          taxCodeId: l.taxCodeRef ? need(taxCodes, l.taxCodeRef, at, `lines.${k}.taxCodeRef`) : null,
          isTaxable: l.taxable === true,
          // QuickBooks' derived pair on a sale: hidden from the form as the engine's own costing lines are (review S2).
          ...(l.lineRole ? { lineRole: l.lineRole } : {}),
        },
      });
      // U-277: a reconciled line becomes part of its account's opening reconciliation (its posted line order is its
      // place once the head line goes first, below); cleared but not reconciled arrives uncleared and is counted.
      if (l.reconciled === true) ownReconciled.push({ line: built[built.length - 1]!, accountId, sourceAccount: l.accountRef, amount: amt });
      else if (l.cleared === true) bump('clearedNotReconciled');
    }
    // The head line first, as the native writers put it (the document readers take line 1 as the head).
    let head = -1;
    if (HEAD_TYPES.has(r.type) && !r.voided) {
      head = headIndex(r, built, headerContact, at);
      if (head < 0 && (r.type === 'invoice' || r.type === 'credit_memo') && built.length > 0) {
        systemAr ??= await findSystemAccountId(tenantId, 'accounts_receivable', tx);
        if (!systemAr) throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'This document needs its Accounts Receivable line.', at, { field: 'lines' });
        built.unshift({
          amt: D(0), role: 'ar', contactId: headerContact, accountType: 'asset', bank: false, inventory: false,
          value: { accountId: systemAr, debit: '0', credit: '0', description: null, contactId: headerContact, tagId: null, taxCodeId: null, isTaxable: false },
        });
        head = 0;
      }
    }
    if (r.type === 'transfer' && !r.voided) {
      // imports-historical-typed-v2: two lines, the to-account's debit and the from-account's credit of the same
      // amount, posted as Transfer writes it (the debit first); total = the debit.
      const to = built.findIndex((b) => b.amt.isPositive());
      if (built.length !== 2 || to < 0 || !built[1 - to]!.amt.isNegative() || !built[to]!.amt.equals(built[1 - to]!.amt.negated())) {
        throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'A transfer has exactly two lines: a debit and a credit of the same amount.', at,
          { field: 'lines' });
      }
      head = to;
    }
    if (isCheck && head >= 0 && built[head]!.payFrom !== 'bank') {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'A check is paid from a bank account, not a credit card.', at, { field: 'header.isCheck' });
    }
    // The head goes where the native writers put it: first, but an expense's pay-from line last.
    const headLast = r.type === 'expense';
    const ordered = head < 0 ? built
      : headLast ? [...built.filter((_, i) => i !== head), built[head]!]
        : head > 0 ? [built[head]!, ...built.filter((_, i) => i !== head)] : built;
    const lines = ordered.map((b) => b.value);

    const salesTaxId = header.salesTaxRef ? need(taxItems, header.salesTaxRef, at, 'header.salesTaxRef').id : null;
    // Sales tax rows, as given (never recomputed); each under the document's sales tax (item or group) as the engine's writer files them.
    const taxRows: Array<Record<string, unknown>> = [];
    const payLines: Array<typeof salesTaxPaymentLines.$inferInsert> = [];
    let saleTax = D(0);
    if (r.tax && r.tax.length > 0) {
      if (r.voided) throw rowError(422, 'IMPORT_TAX_ROW_KIND', 'A void transaction has sales tax rows.', at, { field: 'tax' });
      let sum = D(0);
      for (const [k, t] of r.tax.entries()) {
        assertWholeCentAmount(t.amount, `tax.${k}.amount`);
        assertWholeCentAmount(t.base, `tax.${k}.base`);
        const sale = t.kind === 'sale';
        if (sale !== SALES_TYPES.has(r.type)) {
          throw rowError(422, 'IMPORT_TAX_ROW_KIND', sale ? 'Only an invoice, credit memo or sales receipt has sale tax rows.'
            : 'An invoice, credit memo or sales receipt has only sale tax rows.', at, { field: `tax.${k}.kind` });
        }
        const item = need(taxItems, t.taxItemRef, at, `tax.${k}.taxItemRef`);
        if (item.kind !== 'item') throw rowError(422, 'IMPORT_TAX_ROW_KIND', 'A tax row names a sales tax item, not a group.', at, { field: `tax.${k}.taxItemRef` });
        const agencyId = t.agencyRef ? await ensureAgency(need(contactIds, t.agencyRef, at, `tax.${k}.agencyRef`)) : item.agencyId;
        // Owed per agency needs one (review M1): on the row, or on its sales tax item.
        if (!agencyId) {
          throw rowError(422, 'IMPORT_TAX_AGENCY_REQUIRED', 'A sales tax row needs its agency, on the row or on its sales tax item.', at,
            { field: `tax.${k}.agencyRef` });
        }
        if (sale) {
          sum = sum.plus(t.amount);
          taxRows.push({ kind: 'sale', salesTaxId: salesTaxId ?? item.id, taxItemId: item.id, agencyId, rate: item.rate, base: D(t.base).toFixed(4), tax: D(t.amount).toFixed(4) });
        } else {
          sum = t.kind === 'paid' ? sum.minus(t.amount) : sum.plus(t.amount);
          payLines.push({
            tenantId, companyId, transactionId: null, taxItemId: item.id, agencyId, kind: t.kind, lineDate: r.date,
            amount: D(t.amount).toFixed(4), ...(t.kind === 'adjustment' ? { reason: 'Imported sales tax adjustment' } : {}),
          });
        }
      }
      if (!sum.equals(stp)) {
        throw rowError(422, 'IMPORT_TAX_ROWS_MISMATCH', 'The sales tax rows do not add up to what the transaction posted to Sales Tax Payable.', at, { field: 'tax' });
      }
      if (SALES_TYPES.has(r.type)) saleTax = sum;
    } else if (SALES_TYPES.has(r.type) && !stp.isZero()) {
      throw rowError(422, 'IMPORT_TAX_ROWS_MISMATCH', 'This sales document posted sales tax with no tax rows.', at, { field: 'tax' });
    } else if (stpLines > 0) {
      // Sales Tax Payable moved with no tax item to say whose (review M1): posted, counted for the tie-out.
      bump('stpLinesWithoutTaxRows', stpLines);
    }
    const arHeader = headerContact ? (ar.get(headerContact) ?? D(0)) : D(0);
    const apHeader = headerContact ? (ap.get(headerContact) ?? D(0)) : D(0);
    const headAmt = head >= 0 ? built[head]!.amt : D(0);
    // Header totals as the native writers set them (review S1): an invoice's is its A/R, a credit memo's its A/R
    // credit, a sales receipt's or deposit's what went into the deposit-to account (net of discounts, cash back).
    const total = r.voided ? D(0)
      : r.type === 'invoice' ? arHeader : r.type === 'credit_memo' ? arHeader.negated()
        : r.type === 'cash_sale' || r.type === 'deposit' ? headAmt
          : r.type === 'bill' ? apHeader : r.type === 'vendor_credit' ? apHeader.negated()
            // A check's or card charge's amount: what left the bank or card account (its lines net to it).
            : r.type === 'expense' ? headAmt.negated()
              : debits;
    if (typed && total.lessThan(0)) {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'This document\'s Accounts Receivable or Payable amount has the wrong sign for its type.', at);
    }
    // Tax as the document's liability effect (a credit memo's sale rows are negative): positive on every sales document.
    const taxAmount = r.type === 'credit_memo' ? saleTax.negated() : saleTax;
    const sales = SALES_TYPES.has(r.type) && !r.voided;
    if (header.total !== undefined && !r.voided) {
      if (TOTAL_AT_POST.has(r.type) && !D(header.total).equals(total)) {
        throw rowError(422, 'IMPORT_HEADER_TOTAL_MISMATCH', 'The document\'s lines do not add up to its total in the source.', at, { field: 'header.total' });
      }
      if (r.type === 'customer_payment' || r.type === 'bill_payment') paymentTotals.set(r.sourceId, { total: D(header.total), at: { ...at } });
    }
    const t = header.termsRef ? need(terms, header.termsRef, at, 'header.termsRef') : null;
    const doc = r.type === 'invoice' || r.type === 'credit_memo' || r.type === 'bill' || r.type === 'vendor_credit';
    // A sales document with its sales tax but no tax rows (no tax in the source, so nothing on Sales Tax Payable): the
    // tax-row writer would compute rows (a base from the lines' taxable flags) the source never had. It posts without
    // its sales tax and gets it right after, so it keeps exactly the rows given: none (U-276 review M1).
    const taxIdAfter = SALES_TYPES.has(r.type) && taxRows.length === 0 ? salesTaxId : null;
    const txn = await postTransaction(tenantId, {
      txnType: r.type, txnDate: r.date, txnNumber: r.number ?? null, dueDate: header.dueDate ?? null,
      status: r.voided ? 'void' : 'posted', contactId: headerContact, memo: r.memo ?? null,
      // projects-v1: a sales document whose customer is a job is in that job's project (stamped on every line, cogs pair included).
      ...(SALES_TYPES.has(r.type) && r.contactRef && projectIds.has(r.contactRef) ? { projectId: projectIds.get(r.contactRef)! } : {}),
      internalNotes: typed ? null : `Imported ${r.origType} (${note ?? 'posted as a journal entry'}).`,
      paymentTerms: t?.name ?? null, termsDays: t?.dueDays ?? null,
      vendorInvoiceNumber: header.vendorInvoiceNumber ?? null, salesTaxId: taxIdAfter ? null : salesTaxId,
      total: total.toFixed(4), ...(doc ? { balanceDue: total.toFixed(4), amountPaid: '0' } : {}),
      ...(sales ? { subtotal: total.minus(taxAmount).toFixed(4), taxAmount: taxAmount.toFixed(4) } : {}),
      ...(r.type === 'invoice' ? { invoiceStatus: 'sent' } : {}),
      ...(r.type === 'bill' || r.type === 'vendor_credit' ? { billStatus: 'unpaid' } : {}),
      ...(r.type === 'bill' && header.billReceived === false ? { billReceived: false } : {}),
      ...(isCheck ? { paymentMethod: 'check' } : {}),
      source: HISTORICAL_SOURCE, sourceId: r.sourceId,
      lines, ...(taxRows.length > 0 ? { taxRows } : {}),
    } as never, userId, companyId, tx, { historical: true, deferBalances });
    const extra: Partial<typeof transactions.$inferInsert> = {};
    if (header.poNumber) extra.poNumber = header.poNumber;
    if (r.voided) extra.voidReason = 'Voided in the source books';
    if (taxIdAfter) extra.salesTaxId = taxIdAfter;
    if (isCheck) {
      // As Write Checks stores a check (check.service createCheck): the number is QuickBooks' and is never checked for
      // duplicates (the source allows them); the bank account's check counter moves past the highest at the end.
      extra.isCheck = true;
      if (header.checkNumber !== undefined) {
        extra.checkNumber = header.checkNumber;
        extra.printStatus = 'hand_written';
        // A void check's number counts too: its bank account is its (0.00) pay-from line. A number at the int4 limit
        // can not be passed (the counter would overflow): it leaves the counter as it is.
        const k = head >= 0 ? -1 : payFromLine(r, at);
        const bankId = head >= 0 ? String(built[head]!.value['accountId']) : k >= 0 ? acct.get(r.lines[k]!.accountRef) : undefined;
        if (bankId !== undefined && payFromOf.get(bankId) === 'bank' && header.checkNumber < 2147483647) {
          checkHighs.set(bankId, Math.max(checkHighs.get(bankId) ?? 0, header.checkNumber));
        }
      }
    }
    if (Object.keys(extra).length > 0) {
      await tx.update(transactions).set(extra).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txn.id)));
    }
    if (payLines.length > 0) {
      await tx.insert(salesTaxPaymentLines).values(payLines.map((p) => ({ ...p, transactionId: txn.id })));
    }
    bump(r.voided ? 'voided' : typed ? 'typed' : 'journalEntries');
    for (const x of ownReconciled) {
      reconciledLines.push({ lineOrder: ordered.indexOf(x.line), accountId: x.accountId, sourceAccount: x.sourceAccount, amount: x.amount, transactionId: txn.id, date: r.date });
    }
    return { id: txn.id, type: r.type, date: r.date, voided: r.voided, contactId: headerContact, total, ar, ap, pc };
  }

  // ── 3. Links ────────────────────────────────────────────────────
  const settledTo = new Map<string, Decimal>();
  const usedFrom = new Map<string, Decimal>();
  const deposited = new Set<string>();
  const depositSum = new Map<string, Decimal>();
  /**
   * Deposit links: their deposit's matching line gets the source (native: journal_lines.source_transaction_id). From
   * Payments Clearing (no contactId): a Payments Clearing credit line; a vendor refund (contactId = the vendor): an
   * Accounts Payable credit line of that vendor.
   */
  const depositLineLinks: Array<{ depositId: string; sourceId: string; amount: Decimal; contactId?: string }> = [];
  const pa: Array<typeof paymentApplications.$inferInsert> = [];
  const bpa: Array<typeof billPaymentApplications.$inferInsert> = [];
  const vca: Array<typeof vendorCreditApplications.$inferInsert> = [];
  const dl: Array<typeof depositLines.$inferInsert> = [];
  const flush = async (force = false) => {
    if (pa.length >= LINK_INSERT || (force && pa.length)) await tx.insert(paymentApplications).values(pa.splice(0));
    if (bpa.length >= LINK_INSERT || (force && bpa.length)) await tx.insert(billPaymentApplications).values(bpa.splice(0));
    if (vca.length >= LINK_INSERT || (force && vca.length)) await tx.insert(vendorCreditApplications).values(vca.splice(0));
    if (dl.length >= LINK_INSERT || (force && dl.length)) await tx.insert(depositLines).values(dl.splice(0));
  };
  const overapplied = (at: RowAt) => rowError(422, 'IMPORT_LINK_OVERAPPLIED', 'This link settles more than the document or the payment holds.', at);
  let deposits = 0;
  for await (const { row: l, at } of stagedRows<ImportStagedLinkRow>(tx, input.sessionId, 'links')) {
    at.sourceId = l.fromRef;
    try {
      assertWholeCentAmount(l.amount, 'amount');
      assertWholeCentAmount(l.discount, 'discount');
      const amount = D(l.amount);
      const discount = D(l.discount);
      const settles = amount.plus(discount);
      // Every ref resolves, a zero-amount link too (review M4).
      const from = need(posted, l.fromRef, at, 'fromRef');
      const to = need(posted, l.toRef, at, 'toRef');
      const inTxn = l.inRef ? need(posted, l.inRef, at, 'inRef') : null;
      const discountAccountId = l.discountAccountRef ? need(acct, l.discountAccountRef, at, 'discountAccountRef') : null;
      if (settles.isZero()) { bump('linksZero'); continue; }
      if (from.voided || to.voided || inTxn?.voided) throw rowError(422, 'IMPORT_LINK_VOID_END', 'A link names a void transaction.', at);
      if (l.kind === 'deposit') {
        if (to.type !== 'deposit') throw rowError(422, 'IMPORT_LINK_KIND', 'A deposit link must end at a deposit.', at, { field: 'toRef' });
        if (!discount.isZero()) throw rowError(422, 'IMPORT_LINK_KIND', 'A deposit link takes no discount.', at, { field: 'discount' });
        if (from.date > to.date) throw rowError(422, 'IMPORT_LINK_DATE', 'A deposit can not hold something dated after it.', at, { field: 'date' });
        if (from.type === 'vendor_credit') {
          // A vendor refund (native U-54): the deposit's A/P credit for the credit's vendor uses up the credit; the
          // credit's balance and A/P open items count it (deposit_lines).
          const vendor = from.contactId!;
          const room = to.ap.get(vendor) ?? D(0);
          if (!room.greaterThan(0)) {
            throw rowError(422, 'IMPORT_LINK_CONTACT_MISMATCH', 'A vendor refund\'s deposit needs an Accounts Payable line for the credit\'s vendor.', at);
          }
          const fk = `${from.id}|${vendor}`;
          const tk = `${to.id}|${vendor}`;
          const used = (usedFrom.get(fk) ?? D(0)).plus(amount);
          const refunded = (settledTo.get(tk) ?? D(0)).plus(amount);
          if (used.greaterThan((from.ap.get(vendor) ?? D(0)).negated()) || refunded.greaterThan(room)) throw overapplied(at);
          usedFrom.set(fk, used);
          settledTo.set(tk, refunded);
          // P35.1 review E-S5: its A/P line carries the credit, as a native vendor refund's does (cash basis reads it).
          depositLineLinks.push({ depositId: to.id, sourceId: from.id, amount, contactId: vendor });
          bump('depositRefundLinks');
        } else {
          // Native deposit grouping (U-52): the source sits in Payments Clearing, is deposited whole and once, and a
          // deposit takes no more than its Payments Clearing credit.
          if (!from.pc.greaterThan(0)) {
            throw rowError(422, 'IMPORT_LINK_DEPOSIT_SOURCE', 'Only something waiting in Payments Clearing (Undeposited Funds) can be deposited.', at, { field: 'fromRef' });
          }
          if (!amount.equals(from.pc)) {
            throw rowError(422, 'IMPORT_LINK_DEPOSIT_SOURCE', 'A deposit takes the whole amount waiting in Payments Clearing.', at, { field: 'amount' });
          }
          if (deposited.has(from.id)) throw rowError(422, 'IMPORT_LINK_DEPOSITED_TWICE', 'This is already in another deposit.', at, { field: 'fromRef' });
          const sum = (depositSum.get(to.id) ?? D(0)).plus(amount);
          if (sum.greaterThan(to.pc.negated())) throw overapplied(at);
          deposited.add(from.id);
          depositSum.set(to.id, sum);
          depositLineLinks.push({ depositId: to.id, sourceId: from.id, amount });
          bump('depositLinks');
        }
        dl.push({ depositId: to.id, sourceTransactionId: from.id, amount: amount.toFixed(4), sortOrder: deposits++ });
        await flush();
        continue;
      }
      const side = l.kind === 'ar' ? 'ar' : 'ap';
      // The customer or vendor both ends carry on the control account: credit at the source, debit (A/R) or credit (A/P) owed at the target.
      const fromAmt = (c: string) => (side === 'ar' ? from.ar : from.ap).get(c) ?? D(0);
      const toAmt = (c: string) => (side === 'ar' ? to.ar : to.ap).get(c) ?? D(0);
      const contact = [...(side === 'ar' ? to.ar : to.ap).keys()].find((c) => toAmt(c).greaterThan(0) && fromAmt(c).lessThan(0));
      if (!contact) {
        throw rowError(422, 'IMPORT_LINK_CONTACT_MISMATCH', 'The two ends of a link do not share a customer or vendor on the control account.', at);
      }
      if (l.kind === 'vendor_credit' && !discount.isZero()) throw rowError(422, 'IMPORT_LINK_KIND', 'A vendor credit link takes no discount.', at, { field: 'discount' });
      // A discount is a payment's (review M5): a credit memo or a journal entry applied takes none.
      if (l.kind === 'ar' && !discount.isZero() && from.type !== 'customer_payment') {
        throw rowError(422, 'IMPORT_LINK_KIND', 'Only a payment takes a discount.', at, { field: 'discount' });
      }
      if (l.kind !== 'ar') {
        // A/P applications carry no date: they are dated by the payment that made them.
        const payment = l.kind === 'ap' ? from : inTxn;
        if (!payment) throw rowError(422, 'IMPORT_LINK_IN_REQUIRED', 'A vendor credit link needs the bill payment it was applied in.', at, { field: 'inRef' });
        if (l.kind === 'vendor_credit' && (payment.type !== 'bill_payment' || payment.contactId !== from.contactId)) {
          throw rowError(422, 'IMPORT_LINK_KIND', 'A vendor credit is applied in a bill payment to the same vendor.', at, { field: 'inRef' });
        }
        if (payment.date !== l.date) throw rowError(422, 'IMPORT_LINK_DATE', 'An Accounts Payable link is dated by its bill payment.', at, { field: 'date' });
      }
      const tk = `${to.id}|${contact}`;
      const fk = `${from.id}|${contact}`;
      const toSettled = (settledTo.get(tk) ?? D(0)).plus(settles);
      const fromUsed = (usedFrom.get(fk) ?? D(0)).plus(settles);
      if (toSettled.greaterThan(toAmt(contact)) || fromUsed.greaterThan(fromAmt(contact).negated())) throw overapplied(at);
      settledTo.set(tk, toSettled);
      usedFrom.set(fk, fromUsed);
      if (l.kind === 'ar') {
        if (!discount.isZero() && !discountAccountId) {
          throw rowError(422, 'IMPORT_LINK_DISCOUNT_ACCOUNT', 'A discount needs its account.', at, { field: 'discountAccountRef' });
        }
        // P35.1 review E-S5: as the native writers date an application. One made in its own payment (or credit memo) on
        // that document's date is the document's own (applied_date NULL: cash basis takes it, discount included, with
        // the payment, and the payment's edit owns it); any other is a credit applied later, on its date (applied_date
        // set, in the payment it was used in), which is on or after both documents.
        const own = !inTxn || inTxn.id === from.id;
        const withSource = own && l.date === from.date;
        if (!withSource && (l.date < from.date || l.date < to.date)) {
          throw rowError(422, 'IMPORT_LINK_DATE', 'A credit applied later is dated on or after both of its documents.', at, { field: 'date' });
        }
        pa.push({
          tenantId, companyId, paymentId: from.id, invoiceId: to.id, amount: amount.toFixed(4), discountAmount: discount.toFixed(4),
          discountAccountId: discount.isZero() ? null : discountAccountId, appliedDate: withSource ? null : l.date,
          appliedInTxnId: own ? null : inTxn!.id,
        });
      } else if (l.kind === 'ap') {
        bpa.push({ tenantId, companyId, paymentId: from.id, billId: to.id, amount: amount.toFixed(4), discountAmount: discount.toFixed(4) });
      } else {
        vca.push({ tenantId, companyId, paymentId: inTxn!.id, creditId: from.id, billId: to.id, amount: amount.toFixed(4) });
      }
      await flush();
      bump(`${l.kind}Links`);
    } catch (e) { atRow(e, at); }
  }
  await flush(true);

  // The deposit's Payments Clearing line of each deposited source carries the source, as a native deposit's does:
  // the first unmarked credit line of the link's exact amount. A deposit that lumps several sources into one line
  // keeps its deposit_lines links with the line unmarked (counted: links.depositLineUnmarked).
  // A vendor refund's A/P line likewise: the first unmarked A/P credit line of the credit's vendor, of the exact amount.
  const apAccounts = [...roleOf].filter(([, r]) => r === 'ap').map(([id]) => id);
  if (depositLineLinks.length > 0 && (pcAccounts.length > 0 || apAccounts.length > 0)) {
    const depIds = [...new Set(depositLineLinks.map((x) => x.depositId))];
    // Per deposit, its free lines: Payments Clearing ones under "", A/P ones under the line's contact.
    const free = new Map<string, Array<{ id: string; credit: Decimal }>>();
    const lineAccounts = [...pcAccounts, ...apAccounts];
    const pcSet = new Set(pcAccounts);
    for (let i = 0; i < depIds.length; i += LINK_INSERT) {
      const rows = await tx.execute(sql`
        SELECT jl.id::text AS id, jl.transaction_id::text AS t, jl.credit::text AS credit, jl.account_id::text AS a, jl.contact_id::text AS c
        FROM journal_lines jl
        WHERE jl.tenant_id = ${tenantId} AND jl.transaction_id IN (${sql.join(depIds.slice(i, i + LINK_INSERT).map((d) => sql`${d}::uuid`), sql`, `)})
          AND jl.account_id IN (${sql.join(lineAccounts.map((a) => sql`${a}::uuid`), sql`, `)}) AND jl.credit > 0 AND jl.source_transaction_id IS NULL
        ORDER BY jl.transaction_id, jl.line_order, jl.id`);
      for (const x of rows.rows as Array<{ id: string; t: string; credit: string; a: string; c: string | null }>) {
        const k = `${x.t}|${pcSet.has(x.a) ? '' : (x.c ?? '-')}`;
        const list = free.get(k) ?? [];
        list.push({ id: x.id, credit: D(x.credit) });
        free.set(k, list);
      }
    }
    const marks: Array<{ id: string; source: string }> = [];
    for (const x of depositLineLinks) {
      const list = free.get(`${x.depositId}|${x.contactId ?? ''}`) ?? [];
      const k = list.findIndex((f) => f.credit.equals(x.amount));
      if (k < 0) { bump('depositLineUnmarked'); continue; }
      marks.push({ id: list[k]!.id, source: x.sourceId });
      list.splice(k, 1);
    }
    for (let i = 0; i < marks.length; i += LINK_INSERT) {
      await tx.execute(sql`
        UPDATE journal_lines jl SET source_transaction_id = v.s::uuid
        FROM (VALUES ${sql.join(marks.slice(i, i + LINK_INSERT).map((m) => sql`(${m.id}, ${m.source})`), sql`, `)}) AS v(id, s)
        WHERE jl.id = v.id::uuid AND jl.tenant_id = ${tenantId}`);
    }
  }

  // Open balances and status of the typed documents, from the links (exact). An invoice paid in full is paid on
  // the date of its last application (its own date when nothing applied: a 0.00 invoice).
  ctx.progress('balances', 0, 1);
  await refreshPlannerStats(tx, [...POSTING_TABLES, ...LINK_TABLES]);
  await tx.execute(sql`
    UPDATE transactions t SET amount_paid = s.settled, balance_due = t.total - s.settled,
      invoice_status = CASE WHEN t.total - s.settled <= 0 THEN 'paid' WHEN s.settled > 0 THEN 'partial' ELSE 'sent' END,
      paid_at = CASE WHEN t.total - s.settled <= 0 THEN s.last::timestamptz ELSE NULL END, updated_at = now()
    FROM (SELECT t2.id, COALESCE(SUM(p.amount + p.discount_amount + p.write_off_amount), 0) AS settled,
            COALESCE(MAX(COALESCE(p.applied_date, pt.txn_date)), t2.txn_date) AS last
          FROM transactions t2 LEFT JOIN payment_applications p ON p.invoice_id = t2.id AND p.tenant_id = t2.tenant_id AND p.voided_at IS NULL
            LEFT JOIN transactions pt ON pt.id = p.payment_id AND pt.tenant_id = p.tenant_id
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type = 'invoice' AND t2.status = 'posted'
          GROUP BY t2.id) s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  await tx.execute(sql`
    UPDATE transactions t SET amount_paid = s.used, balance_due = t.total - s.used, updated_at = now()
    FROM (SELECT t2.id, COALESCE(SUM(p.amount + p.discount_amount + p.write_off_amount), 0) AS used
          FROM transactions t2 LEFT JOIN payment_applications p ON p.payment_id = t2.id AND p.tenant_id = t2.tenant_id AND p.voided_at IS NULL
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type = 'credit_memo' AND t2.status = 'posted'
          GROUP BY t2.id) s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  await tx.execute(sql`
    UPDATE transactions t SET amount_paid = s.paid, credits_applied = s.credits, balance_due = t.total - s.paid - s.credits,
      bill_status = CASE WHEN t.total - s.paid - s.credits <= 0 THEN 'paid' WHEN s.paid + s.credits > 0 THEN 'partial' ELSE 'unpaid' END,
      updated_at = now()
    FROM (SELECT t2.id,
            COALESCE((SELECT SUM(b.amount + b.discount_amount) FROM bill_payment_applications b WHERE b.bill_id = t2.id AND b.tenant_id = t2.tenant_id), 0) AS paid,
            COALESCE((SELECT SUM(v.amount) FROM vendor_credit_applications v WHERE v.bill_id = t2.id AND v.tenant_id = t2.tenant_id), 0) AS credits
          FROM transactions t2
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type = 'bill' AND t2.status = 'posted') s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  // A vendor credit: used = applied in bill payments + refunded through posted deposits, as the native
  // recomputeVendorCreditBalance writes it (credits_applied, balance_due, bill_status paid or unpaid).
  await tx.execute(sql`
    UPDATE transactions t SET credits_applied = s.used, balance_due = GREATEST(t.total - s.used, 0),
      bill_status = CASE WHEN t.total - s.used <= 0 THEN 'paid' ELSE 'unpaid' END, updated_at = now()
    FROM (SELECT t2.id,
            COALESCE((SELECT SUM(v.amount) FROM vendor_credit_applications v WHERE v.credit_id = t2.id AND v.tenant_id = t2.tenant_id), 0)
            + COALESCE((SELECT SUM(d.amount) FROM deposit_lines d JOIN transactions dt ON dt.id = d.deposit_id
                        WHERE d.source_transaction_id = t2.id AND dt.tenant_id = t2.tenant_id AND dt.status = 'posted'), 0) AS used
          FROM transactions t2
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type = 'vendor_credit' AND t2.status = 'posted') s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  // A payment's total is its cash: what it debited (A/R side) or credited (A/P side), less the discounts its links took.
  await tx.execute(sql`
    UPDATE transactions t SET total = s.cash, updated_at = now()
    FROM (SELECT t2.id,
            COALESCE((SELECT SUM(CASE WHEN t2.txn_type = 'customer_payment' THEN jl.debit ELSE jl.credit END) FROM journal_lines jl
                      WHERE jl.transaction_id = t2.id AND jl.tenant_id = t2.tenant_id), 0)
            - CASE WHEN t2.txn_type = 'customer_payment'
                THEN COALESCE((SELECT SUM(p.discount_amount) FROM payment_applications p WHERE p.payment_id = t2.id AND p.tenant_id = t2.tenant_id), 0)
                ELSE COALESCE((SELECT SUM(b.discount_amount) FROM bill_payment_applications b WHERE b.payment_id = t2.id AND b.tenant_id = t2.tenant_id), 0)
              END AS cash
          FROM transactions t2
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type IN ('customer_payment', 'bill_payment')
            AND t2.status = 'posted') s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  // A payment's staged header.total against its cash total, now that its links are known (review S1).
  if (paymentTotals.size > 0) {
    const ids = [...paymentTotals.keys()].map((s) => posted.get(s)!.id);
    const bySource = new Map([...paymentTotals].map(([s, v]) => [posted.get(s)!.id, v]));
    for (let i = 0; i < ids.length; i += LINK_INSERT) {
      const rows = await tx.select({ id: transactions.id, total: transactions.total }).from(transactions)
        .where(and(eq(transactions.tenantId, tenantId), inArray(transactions.id, ids.slice(i, i + LINK_INSERT))));
      const bad = rows.map((x) => ({ x, want: bySource.get(x.id)! })).filter(({ x, want }) => !D(x.total).equals(want.total))
        .sort((a, b) => a.want.at.index - b.want.at.index)[0];
      if (bad) {
        throw rowError(422, 'IMPORT_HEADER_TOTAL_MISMATCH', 'The payment\'s lines and links do not add up to its total in the source.', bad.want.at,
          { field: 'header.total' });
      }
    }
  }
  // Every account's balance, once (review S5): the same sums the per-posting updates made, in account-id order.
  await applyAccountDeltas(tx, tenantId, balanceDeltas);
  ctx.progress('balances', 1, 1);

  // ── 4. Opening stock at the last date (slice A, Q-P351v) ─────────
  const valuation: Array<{ itemId: string; quantity: string; value: string; at: RowAt }> = [];
  const reconciledControls = new Map<string, { asOf: string; amount: Decimal; statementDate?: string; dateAt?: RowAt | undefined; at: RowAt }>();
  let valuationRows = 0;
  // U-332: the source's movements, and its valuation per date (item id -> quantity and value).
  const movementControls: Array<{ c: ImportStagedControlRow; at: RowAt }> = [];
  const valuationByDate = new Map<string, Map<string, { q: Decimal; v: Decimal; at: RowAt }>>();
  for await (const { row: c, at } of stagedRows<ImportStagedControlRow>(tx, input.sessionId, 'controls')) {
    bump('controls');
    if (c.statementDate !== undefined && c.kind !== 'reconciled') {
      at.sourceId = c.key;
      throw rowError(422, 'IMPORT_RECONCILED_DATE', 'Only a reconciled control takes a statement date.', at, { field: 'statementDate' });
    }
    if (c.kind === 'reconciled') {
      // U-277: the latest reconciled balance per account (checked against the reconciled lines below), with its
      // statement date when the source has one (U-316).
      at.sourceId = c.key;
      const prev = reconciledControls.get(c.key);
      if (!prev || c.asOf >= prev.asOf) {
        // A later control without a statement date keeps the date an earlier one gave (review minor).
        const statementDate = c.statementDate ?? prev?.statementDate;
        const dateAt = c.statementDate !== undefined ? { ...at } : prev?.dateAt;
        reconciledControls.set(c.key, { asOf: c.asOf, amount: D(c.amount), ...(statementDate ? { statementDate, dateAt } : {}), at: { ...at } });
      } else if (c.statementDate !== undefined && prev.statementDate === undefined) {
        reconciledControls.set(c.key, { ...prev, statementDate: c.statementDate, dateAt: { ...at } });
      }
      continue;
    }
    if (input.inventoryHistory === true && c.kind === 'inventory_movement') {
      at.sourceId = c.parentKey ?? c.key;
      movementControls.push({ c, at: { ...at } });
      continue;
    }
    if (input.inventoryHistory === true && c.kind === 'inventory_valuation' && input.lastDate && c.asOf <= input.lastDate) {
      at.sourceId = c.key;
      const item = itemRefs.get(c.key);
      if (!item || !item.id || item.itemType !== 'inventory_part') {
        throw rowError(422, 'IMPORT_ITEM_NOT_INVENTORY', 'A valuation row names an item that is not an inventory part of the package.', at, { field: 'key' });
      }
      try { assertWholeCentAmount(c.amount, 'amount'); } catch (e) { atRow(e, at); }
      const day = valuationByDate.get(c.asOf) ?? new Map<string, { q: Decimal; v: Decimal; at: RowAt }>();
      const prior = day.get(item.id);
      day.set(item.id, { q: (prior?.q ?? D(0)).plus(D(c.quantity)), v: (prior?.v ?? D(0)).plus(D(c.amount)), at: prior?.at ?? { ...at } });
      valuationByDate.set(c.asOf, day);
    }
    if (c.kind !== 'inventory_valuation' || !input.lastDate || c.asOf !== input.lastDate) continue;
    at.sourceId = c.key;
    valuationRows++;
    const item = itemRefs.get(c.key);
    if (!item || !item.id || item.itemType !== 'inventory_part') {
      throw rowError(422, 'IMPORT_ITEM_NOT_INVENTORY', 'A valuation row names an item that is not an inventory part of the package.', at, { field: 'key' });
    }
    try { assertWholeCentAmount(c.amount, 'amount'); } catch (e) { atRow(e, at); }
    const quantity = D(c.quantity).toFixed();
    const value = D(c.amount).toFixed(2);
    if (D(quantity).isZero() && D(value).isZero()) continue;
    // U-311: every row posts exactly as given (value at quantity 0, opposite signs): the walk takes it with no
    // correction and no residual, and the freeze date keeps it the fixed starting point of every later walk.
    valuation.push({ itemId: item.id, quantity, value, at });
  }
  if (sawInventory && valuationRows === 0) valuationRequired(input.lastDate);
  let stockValue = D(0);
  let historyMovements = 0;
  if (input.inventoryHistory === true) {
    historyMovements = await postInventoryHistory();
    const opening = await postOpeningEntries();
    stockValue = opening.value;
    toStamp.push(...opening.ids);
    await stamp();
  } else if (valuation.length > 0) {
    const offset = historyInventory ?? await historyAccount(ctx, 'inventory');
    const { postAdjustment } = await import('../inventory-adjustment.service.js');
    // The costing lock sets lock_timeout 5 s for the rest of its transaction (SET LOCAL); the job's transaction goes
    // on after the opening stock (reconciliations, external ids), so it gets its own setting back (P35.1 review E-M2).
    const priorLockTimeout = String((await tx.execute(sql`SELECT current_setting('lock_timeout') AS v`)).rows[0]?.['v'] ?? '0');
    const stocked: string[] = [];
    for (let i = 0; i < valuation.length; i += LINK_INSERT) {
      const chunk = valuation.slice(i, i + LINK_INSERT);
      let txnId: string;
      try {
        txnId = (await postAdjustment(tenantId, companyId, {
          txnDate: input.lastDate!, adjustmentAccountId: offset,
          memo: `Opening inventory from the imported books (valuation as of ${input.lastDate})`,
          lines: chunk.map((v) => ({ itemId: v.itemId, ...(D(v.quantity).isZero() ? {} : { quantityChange: v.quantity }), valueChange: v.value })),
        }, userId, tx, { openingZero: true, asGiven: true })).id;
      } catch (e) { atRow(e, chunk[0]!.at); }
      const mv = await tx.select({ itemId: inventoryMovements.itemId, quantity: inventoryMovements.quantity, value: inventoryMovements.value })
        .from(inventoryMovements).where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.transactionId, txnId)));
      const byItem = new Map(mv.map((m) => [m.itemId, m]));
      for (const v of chunk) {
        const m = byItem.get(v.itemId);
        if (!m || !D(m.quantity).equals(v.quantity) || !D(m.value).equals(v.value)) {
          throw rowError(422, 'IMPORT_VALUATION_MISMATCH', 'The opening stock did not post at the valuation\'s quantity and value.', v.at);
        }
        stockValue = stockValue.plus(v.value);
      }
      stocked.push(txnId);
    }
    await tx.execute(sql`SELECT set_config('lock_timeout', ${priorLockTimeout}, true)`);
    toStamp.push(...stocked);
    await stamp();
  }
  /**
   * U-332: the source's movements as stock-ledger rows on their posted transactions: value given, no correction, no
   * residual, running figures in the engine's position order (date, the transaction's created_at, its id); one row per
   * (transaction, item), several source rows summed. Then the running state per item must equal the valuation at every
   * date the package gives one (an item it leaves out: 0 and 0.00). Returns the rows written.
   */
  async function postInventoryHistory(): Promise<number> {
    const unresolved = (at: RowAt, field: string, message: string) => rowError(422, 'IMPORT_MOVEMENT_UNRESOLVED', message, at, { field });
    const byKey = new Map<string, { txnId: string; type: string; itemId: string; date: string; q: Decimal; v: Decimal }>();
    for (const { c, at } of movementControls) {
      if (!c.parentKey) throw unresolved(at, 'parentKey', 'A movement row needs the transaction it belongs to (parentKey).');
      const txn = posted.get(c.parentKey);
      if (!txn || txn.voided) throw unresolved(at, 'parentKey', 'A movement row names a transaction the package did not post.');
      const item = itemRefs.get(c.key);
      if (!item || !item.id || item.itemType !== 'inventory_part') throw unresolved(at, 'key', 'A movement row names an item that is not an inventory part of the package.');
      if (!input.lastDate || c.asOf > input.lastDate) throw unresolved(at, 'asOf', 'A movement row is dated after the last date of the package.');
      try { assertWholeCentAmount(c.amount, 'amount'); } catch (e) { atRow(e, at); }
      const k = `${txn.id}|${item.id}`;
      const prior = byKey.get(k);
      if (prior && prior.date !== c.asOf) throw unresolved(at, 'asOf', 'Two movement rows of one transaction and item have different dates.');
      byKey.set(k, { txnId: txn.id, type: txn.type, itemId: item.id, date: c.asOf, q: (prior?.q ?? D(0)).plus(D(c.quantity)), v: (prior?.v ?? D(0)).plus(D(c.amount)) });
    }
    const list = [...byKey.values()];
    const created = new Map<string, Date>();
    const txnIds = [...new Set(list.map((m) => m.txnId))];
    for (let i = 0; i < txnIds.length; i += LINK_INSERT) {
      for (const r of await tx.select({ id: transactions.id, createdAt: transactions.createdAt }).from(transactions)
        .where(and(eq(transactions.tenantId, tenantId), inArray(transactions.id, txnIds.slice(i, i + LINK_INSERT))))) created.set(r.id, r.createdAt ?? new Date(0));
    }
    const kindOf = (type: string, q: Decimal): MovementKind => {
      if (type === 'invoice' || type === 'cash_sale') return q.greaterThan(0) ? 'customer_return' : 'sale';
      if (type === 'credit_memo') return q.lessThan(0) ? 'sale' : 'customer_return';
      if (type === 'bill' || type === 'expense' || type === 'deposit') return q.lessThan(0) ? 'vendor_return' : 'receipt';
      if (type === 'vendor_credit') return q.greaterThan(0) ? 'receipt' : 'vendor_return';
      return q.isZero() ? 'adjust_value' : 'adjust_qty';
    };
    // Position order (idx_inventory_movements_position): date, created_at, transaction id (uuid order = its hex text).
    list.sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0) || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
      || created.get(a.txnId)!.getTime() - created.get(b.txnId)!.getTime() || (a.txnId < b.txnId ? -1 : a.txnId > b.txnId ? 1 : 0));
    const runs = new Map<string, Array<{ date: string; q: Decimal; v: Decimal }>>();
    const values: Array<typeof inventoryMovements.$inferInsert> = [];
    let state = { item: '', q: D(0), v: D(0), l: D(0) };
    for (const m of list) {
      if (state.item !== m.itemId) state = { item: m.itemId, q: D(0), v: D(0), l: D(0) };
      // As every walk takes a given row exactly (inventory-walk stepRow asGiven, rewalkCompany's fixed rows).
      const q = state.q.plus(m.q);
      const v = state.v.plus(m.v);
      const l = q.greaterThan(0) && v.greaterThan(0) ? v.dividedBy(q).toDecimalPlaces(6, Decimal.ROUND_HALF_UP) : state.l;
      state = { item: m.itemId, q, v, l };
      const run = runs.get(m.itemId) ?? [];
      run.push({ date: m.date, q, v });
      runs.set(m.itemId, run);
      values.push({
        tenantId, companyId, itemId: m.itemId, transactionId: m.txnId, movementDate: m.date, txnCreatedAt: created.get(m.txnId)!,
        kind: kindOf(m.type, m.q), quantity: m.q.toFixed(4), valueMode: 'given', value: m.v.toFixed(4), correction: '0', residual: '0',
        runningQty: q.toFixed(4), runningValue: v.toFixed(4), lastCost: l.toFixed(6),
      });
    }
    for (let i = 0; i < values.length; i += LINK_INSERT) await tx.insert(inventoryMovements).values(values.slice(i, i + LINK_INSERT));
    if (values.length >= ANALYZE_FIRST_AT) await refreshPlannerStats(tx, ['inventory_movements']);
    // The running state per item at every valuation date equals the source's valuation.
    for (const asOf of [...valuationByDate.keys()].sort()) {
      const want = valuationByDate.get(asOf)!;
      for (const itemId of [...new Set([...want.keys(), ...runs.keys()])].sort()) {
        const last = (runs.get(itemId) ?? []).filter((r) => r.date <= asOf).pop();
        const w = want.get(itemId);
        if (!(last?.q ?? D(0)).equals(w?.q ?? D(0)) || !(last?.v ?? D(0)).equals(w?.v ?? D(0))) {
          const msg = 'The inventory movements do not add up to the source\'s inventory valuation on this date.';
          if (w) throw rowError(422, 'IMPORT_VALUATION_MISMATCH', msg, w.at, { field: 'amount', asOf });
          throw new AppError(422, msg, 'IMPORT_VALUATION_MISMATCH', { part: 'controls', asOf, field: 'key' });
        }
      }
    }
    return values.length;
  }

  /**
   * U-332: the opening stock at the last date of a history batch, GL only: per chunk of items, one journal entry with
   * a line per item on its inventory asset account (the item named, no quantity, no movement: the stock is in the
   * history rows) and the offset on "Inventory before conversion". The ledger is the same as the per-item opening
   * adjustment's; its part lines keep it inside the freeze (edits, void and delete are 409 INVENTORY_FROZEN_BEFORE).
   */
  async function postOpeningEntries(): Promise<{ ids: string[]; value: Decimal }> {
    const ids: string[] = [];
    let value = D(0);
    const withValue = valuation.filter((v) => !D(v.value).isZero());
    if (withValue.length === 0) return { ids, value };
    const offset = historyInventory ?? await historyAccount(ctx, 'inventory');
    const assetOf = new Map((await tx.select({ id: items.id, asset: items.assetAccountId }).from(items)
      .where(and(eq(items.tenantId, tenantId), inArray(items.id, withValue.map((v) => v.itemId))))).map((x) => [x.id, x.asset]));
    for (let i = 0; i < withValue.length; i += LINK_INSERT) {
      const chunk = withValue.slice(i, i + LINK_INSERT);
      let net = D(0);
      const lines: Array<Record<string, unknown>> = [];
      for (const v of chunk) {
        const amt = D(v.value);
        const asset = assetOf.get(v.itemId);
        if (!asset) throw rowError(422, 'IMPORT_ITEM_NOT_INVENTORY', 'A valuation row names an inventory part with no asset account.', v.at, { field: 'key' });
        net = net.plus(amt);
        lines.push({ accountId: asset, itemId: v.itemId, debit: amt.isPositive() ? amt.toFixed(2) : '0', credit: amt.isNegative() ? amt.negated().toFixed(2) : '0' });
      }
      if (!net.isZero()) lines.push({ accountId: offset, debit: net.isNegative() ? net.negated().toFixed(2) : '0', credit: net.isPositive() ? net.toFixed(2) : '0' });
      const debits = lines.reduce((sum, l) => sum.plus(D(l['debit'] as string)), D(0));
      let txn: { id: string };
      try {
        txn = await postTransaction(tenantId, {
          txnType: 'journal_entry', txnDate: input.lastDate!, total: debits.toFixed(4),
          memo: `Opening inventory from the imported books (valuation as of ${input.lastDate})`, lines,
        } as never, userId, companyId, tx, { historical: true });
      } catch (e) { atRow(e, chunk[0]!.at); }
      ids.push(txn.id);
      value = value.plus(net);
    }
    return { ids, value };
  }

  // ── 5. Opening reconciliations (U-277, imports-cleared-v1; U-316, imports-cleared-v2) ───────
  // Per bank or credit card account with reconciled lines: ONE completed reconciliation dated the source's last
  // statement date (the latest statementDate of its controls, each on or after its own source account's latest reconciled
  // line and on or before the last date,
  // else 422 IMPORT_RECONCILED_DATE), else the latest reconciled line; beginning 0, ending = the sum of those lines (debit − credit: the GL orientation the reconciliation service
  // keeps), with those lines cleared. The next reconciliation begins from it, and the register shows them reconciled.
  // The account's `reconciled` control must equal the sum (422 IMPORT_RECONCILED_MISMATCH, nothing posts).
  const recon = { accounts: 0, lines: 0, otherAccountLines: 0, statementDates: 0 };
  {
    const byAccount = new Map<string, typeof reconciledLines>();
    for (const x of reconciledLines) {
      const list = byAccount.get(x.accountId);
      if (list) list.push(x); else byAccount.set(x.accountId, [x]);
    }
    const controlsByAccount = new Map<string, { amount: Decimal; at: RowAt; dates: Array<{ sourceId: string; date: string; at: RowAt }> }>();
    for (const [sourceId, ctl] of reconciledControls) {
      const accountId = acct.get(sourceId);
      if (!accountId) throw rowError(422, 'IMPORT_REF_MISSING', 'A reconciled control names an account the package does not have.', ctl.at, { field: 'key' });
      const e = controlsByAccount.get(accountId);
      // Accounts merged into one keep each source account's statement date, checked against that account's own lines.
      const dates = [...(e?.dates ?? []), ...(ctl.statementDate !== undefined ? [{ sourceId, date: ctl.statementDate, at: ctl.dateAt ?? ctl.at }] : [])];
      controlsByAccount.set(accountId, { amount: (e?.amount ?? D(0)).plus(ctl.amount), at: e?.at ?? ctl.at, dates });
    }
    const ids = [...new Set([...byAccount.keys(), ...controlsByAccount.keys()])].sort();
    const kinds = ids.length === 0 ? [] : await tx.select({ id: accounts.id, type: accounts.accountType, detail: accounts.detailType }).from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), inArray(accounts.id, ids)));
    const reconcilable = new Set(kinds.filter((a) => (a.type === 'asset' && BANK_DETAIL_TYPES.includes(a.detail ?? ''))
      || (a.type === 'liability' && a.detail === 'credit_card')).map((a) => a.id));
    const mismatch = 'The reconciled lines of this account do not add up to its reconciled balance in the source.';
    for (const accountId of ids) {
      const lines = byAccount.get(accountId) ?? [];
      if (!reconcilable.has(accountId)) {
        // Reconciled lines on another kind of account (not a bank or credit card) arrive uncleared and are counted.
        recon.otherAccountLines += lines.length;
        continue;
      }
      const sum = lines.reduce((s, x) => s.plus(x.amount), D(0));
      const ctl = controlsByAccount.get(accountId);
      if (ctl ? !ctl.amount.equals(sum) : lines.length > 0) {
        if (ctl) throw rowError(422, 'IMPORT_RECONCILED_MISMATCH', mismatch, ctl.at, { field: 'amount' });
        const sourceId = [...acct].find(([, v]) => v === accountId)?.[0];
        throw new AppError(422, `${mismatch} The package has no reconciled control for it.`, 'IMPORT_RECONCILED_MISMATCH',
          { part: 'controls', field: 'key', ...(sourceId ? { sourceId } : {}) });
      }
      if (lines.length === 0) continue;
      const latestOf = (xs: typeof lines) => xs.reduce<string | null>((m, x) => (m === null || x.date > m ? x.date : m), null);
      const latestLineDate = latestOf(lines)!;
      // The reconciliation is dated the latest of the statement dates given and the account's reconciled lines. Each
      // date is checked against the reconciled lines of its own source account (accounts merged into one).
      let statementDate = latestLineDate;
      for (const d of ctl?.dates ?? []) {
        const own = latestOf(lines.filter((x) => x.sourceAccount === d.sourceId));
        if ((own !== null && d.date < own) || (input.lastDate && d.date > input.lastDate)) {
          throw rowError(422, 'IMPORT_RECONCILED_DATE', own !== null && d.date < own
            ? 'The last statement date is before a line the source reconciled.'
            : 'The last statement date is after the last date of the imported books.', d.at,
          { field: 'statementDate', statementDate: d.date, latestLineDate: own, lastDate: input.lastDate ?? null });
        }
        if (d.date > statementDate) statementDate = d.date;
      }
      if ((ctl?.dates.length ?? 0) > 0) recon.statementDates++;
      const lineIds: string[] = [];
      for (let i = 0; i < lines.length; i += LINK_INSERT) {
        const part = lines.slice(i, i + LINK_INSERT);
        const r = await tx.execute(sql`SELECT jl.id::text AS id FROM journal_lines jl
          JOIN unnest(${pgArray(part.map((x) => x.transactionId))}::uuid[], ${pgArray(part.map((x) => String(x.lineOrder)))}::int[]) AS v(t, o)
            ON jl.transaction_id = v.t AND jl.line_order = v.o
          WHERE jl.tenant_id = ${tenantId} AND jl.account_id = ${accountId}::uuid AND jl.is_void_reversal = false`);
        if (r.rows.length !== part.length) throw AppError.internal('Import: a reconciled line was not found after posting.');
        lineIds.push(...(r.rows as Array<{ id: string }>).map((x) => x.id));
      }
      const now = new Date();
      const [rec] = await tx.insert(reconciliations).values({
        tenantId, companyId, accountId, statementDate, statementEndingBalance: sum.toFixed(4), beginningBalance: '0',
        clearedBalance: sum.toFixed(4), difference: '0', status: 'complete', completedAt: now, completedBy: userId ?? null,
      }).returning({ id: reconciliations.id });
      for (let i = 0; i < lineIds.length; i += LINK_INSERT) {
        await tx.insert(reconciliationLines).values(lineIds.slice(i, i + LINK_INSERT)
          .map((journalLineId) => ({ reconciliationId: rec!.id, journalLineId, isCleared: true, clearedAt: now })));
      }
      await auditLog(tenantId, 'create', 'reconciliation', rec!.id, null,
        { accountId, statementDate, status: 'complete', source: HISTORICAL_SOURCE, batchId, clearedLines: lineIds.length }, userId, tx);
      recon.accounts++;
      recon.lines += lineIds.length;
    }
  }

  // U-311 (imports-inventory-freeze-v1): stock history up to the last date is fixed from now on: postings, edits, voids
  // and deletes that move stock on or before it are 409 INVENTORY_FROZEN_BEFORE, and every costing walk starts after it
  // from the opening stock above. Set after the opening stock posted (it is dated the last date); rolled back with a
  // failed commit. Company data, so restoring the company from its pre-import backup clears it.
  const frozenThrough = input.lastDate;
  if (frozenThrough) {
    await tx.update(companies).set({ inventoryFrozenThrough: frozenThrough, updatedAt: new Date() })
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
  }

  // The check counters move past the highest imported number of each bank account (GREATEST: never back), so Write
  // Checks and Pay Bills hand out the next number after the source's.
  if (checkHighs.size > 0) {
    const { advanceCheckCounterPast } = await import('../check.service.js');
    for (const [bankId, n] of checkHighs) await advanceCheckCounterPast(tx, tenantId, bankId, n, companyId);
  }

  // Records the source keeps inactive go inactive now that everything that names them has posted.
  const off = async (table: typeof accounts | typeof contacts | typeof items | typeof tags | typeof salesTaxItems | typeof salesTaxCodes, ids: string[]) => {
    if (ids.length > 0) await tx.update(table).set({ isActive: false }).where(and(eq(table.tenantId, tenantId), inArray(table.id, ids)));
  };
  await off(accounts, inactive.accounts);
  await off(contacts, inactive.contacts);
  await off(items, inactive.items);
  await off(tags, inactive.tags);
  await off(salesTaxItems, inactive.taxItems);
  await off(salesTaxCodes, inactive.taxCodes);
  bump('inactive', Object.values(inactive).reduce((s, l) => s + l.length, 0));

  // ── External ids, audit ─────────────────────────────────────────
  const recorded: RecordResult = await recordExternalIds(tx, {
    tenantId, companyId, sourceSystem: input.sourceSystem, sourceScope: input.sourceScope,
  }, batchId, externalIds);
  const summary = {
    transactions: n, typed: counts['typed'] ?? 0, journalEntries: counts['journalEntries'] ?? 0, voided: counts['voided'] ?? 0,
    lists: Object.fromEntries(Object.entries(counts).filter(([k]) => /^(accounts|contacts|items|tags|tax|jobs|names|paymentMethods|tagGroups|matchedByExternalId)/.test(k))),
    links: {
      ar: counts['arLinks'] ?? 0, ap: counts['apLinks'] ?? 0, vendorCredit: counts['vendor_creditLinks'] ?? 0, deposit: counts['depositLinks'] ?? 0,
      vendorRefund: counts['depositRefundLinks'] ?? 0, zero: counts['linksZero'] ?? 0, depositLineUnmarked: counts['depositLineUnmarked'] ?? 0,
    },
    salesTax: { linesWithoutTaxRows: counts['stpLinesWithoutTaxRows'] ?? 0 },
    // The package accounts that took their number from an unused starter account, and those left without one (first 100 each).
    accountNumbers: numberNotes,
    openingStock: { items: valuation.length, value: stockValue.toFixed(2), date: valuation.length > 0 ? input.lastDate : null },
    // U-332: the stock-ledger rows the source's inventory history became (null: a batch without inventoryHistory).
    inventoryHistory: input.inventoryHistory === true ? { movements: historyMovements, valuationDates: valuationByDate.size } : null,
    inventoryFrozenThrough: frozenThrough,
    reconciled: { ...recon, clearedNotReconciled: counts['clearedNotReconciled'] ?? 0 },
    externalIds: recorded,
    stagedDetailsCleared: await clearStagedContactDetails(tx, tenantId, batchId, input.sessionId, userId),
  };
  await auditLog(tenantId, 'create', 'import_historical', batchId, null, { ...summary, companyId }, userId, tx);
  return { created: n, skipped: 0, historical: summary } as unknown as ImportCommitResult;
}
