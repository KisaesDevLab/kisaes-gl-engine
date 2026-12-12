// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * imports-historical-edit-v1: the header-only edit of a transaction a history
 * import posted (U-276). A document route asks, before it computes anything,
 * whether its request sends the stored document back unchanged:
 *
 *   - the same date, contact and posting header fields (tax, terms, deposit
 *     account, amount: whatever the route names);
 *   - the same form lines, in order, as the readers return them (head line,
 *     Accounts Receivable / Payable, Sales Tax Payable and derived lines such
 *     as cost of goods are the engine's and are never sent): account (or the
 *     same item when the account is left out), item, amount, quantity, rate,
 *     description (left out = none), and tax code, taxable flag, name,
 *     service date and unit when sent. Numbers compare as decimals
 *     ("100" = "100.0000").
 *
 * Then only its header fields (memo, number or reference, message, ...) and
 * its tags are written: tags are reporting only (they post nothing), so a
 * line or header tag that differs is written, never a change. Every journal
 * line amount, tax row, application and link stays as imported, nothing is
 * recomputed. Custom line values (custom-fields-v1, Q-P47p) are reporting
 * only too: a line's customValues sent is checked and written in place, on
 * the same line id, and audited. Anything else is 409
 * IMPORT_HISTORICAL_LOCKED (historical-lock.ts) with details.changed.
 */

import DecimalLib from 'decimal.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../../db/index.js';
import { journalLines, tags, transactionTags, transactions } from '../../db/schema/index.js';
import { deriveHeaderTags } from '../tags/derive-header-tags.js';
import { auditLog } from '../../middleware/audit.js';
import { claimIdempotency, recordIdempotentEntity } from '../idempotency.service.js';
import * as ledger from '../ledger.service.js';
import { checkExpectedStamp } from '../stale-context.js';
import { rowsSalesTaxId } from '../sales-tax.service.js';
import { AppError } from '../../utils/errors.js';
import { historicalLockedError } from './historical-lock.js';
import * as customFieldsSvc from '../custom-fields.service.js';

type CustomValues = customFieldsSvc.CustomValues;
const canon = (m: CustomValues | null) => (m ? JSON.stringify(Object.keys(m).sort().map((k) => [k.toLowerCase(), m[k]])) : 'null');

export { isHistorical } from './historical-lock.js';

const Decimal = DecimalLib.default || DecimalLib;
type Dec = InstanceType<typeof Decimal>;
type TxnRow = typeof transactions.$inferSelect;
type TxnSet = Partial<typeof transactions.$inferInsert>;

/**
 * Which reader's form lines a document has, and which side its amounts are on. expense (imports-historical-expense-v1):
 * an imported check or card charge, whose pay-from line the import posted last (storedPayFrom).
 */
export type FormKind = 'invoice' | 'credit_memo' | 'cash_sale' | 'bill' | 'vendor_credit' | 'deposit' | 'expense' | 'journal_entry';

/** A stored form line, its amount in the form's orientation (an invoice line's credit, a bill line's debit; a journal line debit - credit). */
export interface StoredFormLine {
  id: string; accountId: string; amount: Dec; itemId: string | null; quantity: string | null; unitPrice: string | null;
  description: string | null; tagId: string | null; taxCodeId: string | null; isTaxable: boolean; contactId: string | null;
  serviceDate: string | null; unitId: string | null; sourceTransactionId: string | null; taxRate: string | null;
  customValues: CustomValues | null;
}

/**
 * A line as the request sends it. undefined is "not sent": the account only
 * with the same item; tax code, taxable, name, service date, unit and
 * deposit source keep the stored value. A tag sent is written (lineTagChanges). Description is compared as sent
 * (left out = none). amount is the form's amount where the body has one;
 * else quantity (left out = 1) and unitPrice describe it.
 */
export interface SentLine {
  accountId?: string | null;
  amount?: string | null;
  quantity?: string | null;
  unitPrice?: string | null;
  itemId?: string | null;
  description?: string | null;
  tagId?: string | null;
  taxCodeId?: string | null;
  isTaxable?: boolean | null;
  contactId?: string | null;
  serviceDate?: string | null;
  unitId?: string | null;
  sourceTransactionId?: string | null;
  /** A line's own tax rate: sent, it must be the stored one. */
  taxRate?: string | null;
  /** Custom line values (custom-fields-v1): sent, written in place (they post nothing, Q-P47p). */
  customValues?: Record<string, string | boolean | null> | null;
  /** Fields an imported line never has (discount percent, billable cost, markup, billable flag, return link). A value in any of them is a change. */
  extras?: Record<string, unknown>;
}

const SALES_KINDS = new Set<FormKind>(['invoice', 'credit_memo', 'cash_sale']);
/** Debit - credit is the form amount for these; the rest read credit - debit. */
const DEBIT_KINDS = new Set<FormKind>(['credit_memo', 'bill', 'expense', 'journal_entry']);

/** A transaction's journal lines but void reversals and derived lines (cost of goods, costing corrections), in line order. */
async function postedRows(tx: Tx, tenantId: string, txnId: string): Promise<Array<Record<string, unknown>>> {
  const res = await tx.execute(sql`
    SELECT jl.id::text AS id, jl.account_id, a.system_tag, jl.debit::text AS debit, jl.credit::text AS credit, jl.item_id,
      jl.quantity::text AS quantity, jl.unit_price::text AS unit_price, jl.description, jl.tag_id, jl.tax_code_id,
      jl.is_taxable, jl.contact_id, to_char(jl.service_date, 'YYYY-MM-DD') AS service_date, jl.unit_id,
      jl.source_transaction_id, jl.line_role, jl.tax_rate::text AS tax_rate, jl.custom_values
    FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
    WHERE jl.tenant_id = ${tenantId} AND jl.transaction_id = ${txnId} AND jl.is_void_reversal = false
    ORDER BY jl.line_order, jl.id`);
  // Derived lines (cost of goods and its inventory pair, costing corrections) are never form lines.
  return (res.rows as Array<Record<string, unknown>>).filter((r) => r['line_role'] == null);
}

/**
 * The account an imported check or card charge was paid from (imports-historical-expense-v1): its pay-from line, which
 * the import posts last (as the native writers do). null when it has no lines.
 */
export async function storedPayFrom(tx: Tx, tenantId: string, txnId: string): Promise<string | null> {
  const rows = await postedRows(tx, tenantId, txnId);
  const last = rows[rows.length - 1];
  return last ? String(last['account_id']) : null;
}

/** The stored form lines of a document, in line order, as its reader shows them. */
export async function storedFormLines(tx: Tx, tenantId: string, txnId: string, kind: FormKind): Promise<StoredFormLine[]> {
  let rows = await postedRows(tx, tenantId, txnId);
  if (kind === 'invoice') {
    // As the invoice editors read it: every line but Accounts Receivable and Sales Tax Payable.
    rows = rows.filter((r) => r['system_tag'] !== 'accounts_receivable' && r['system_tag'] !== 'sales_tax_payable');
  } else if (kind === 'credit_memo' || kind === 'cash_sale') {
    // As GET /credit-memos/:id and /sales-receipts/:id read it: the head line first, then the form lines but Sales Tax.
    rows = rows.slice(1).filter((r) => r['system_tag'] !== 'sales_tax_payable');
  } else if (kind === 'deposit') {
    rows = rows.slice(1);
  } else if (kind === 'expense') {
    // An imported check or card charge: every line but its pay-from line, posted last.
    rows = rows.slice(0, -1);
  } else if (kind === 'bill' || kind === 'vendor_credit') {
    rows = rows.filter((r) => r['system_tag'] !== 'accounts_payable');
  }
  const sign = DEBIT_KINDS.has(kind) ? 1 : -1;
  return rows.map((r) => ({
    id: String(r['id']),
    accountId: String(r['account_id']),
    amount: new Decimal(String(r['debit'])).minus(String(r['credit'])).times(sign),
    itemId: (r['item_id'] as string | null) ?? null,
    quantity: (r['quantity'] as string | null) ?? null,
    unitPrice: (r['unit_price'] as string | null) ?? null,
    description: (r['description'] as string | null) ?? null,
    tagId: (r['tag_id'] as string | null) ?? null,
    taxCodeId: (r['tax_code_id'] as string | null) ?? null,
    isTaxable: r['is_taxable'] === true,
    contactId: (r['contact_id'] as string | null) ?? null,
    serviceDate: (r['service_date'] as string | null) ?? null,
    unitId: (r['unit_id'] as string | null) ?? null,
    sourceTransactionId: (r['source_transaction_id'] as string | null) ?? null,
    taxRate: (r['tax_rate'] as string | null) ?? null,
    customValues: (r['custom_values'] as CustomValues | null) ?? null,
  }));
}

function dec(v: string | number | null | undefined): Dec | null {
  if (v === null || v === undefined || v === '') return null;
  try { return new Decimal(v); } catch { return null; }
}

/** Two decimal strings equal as numbers (null only equals null). */
function sameDec(a: string | number | null | undefined, b: string | number | null | undefined): boolean {
  const x = dec(a);
  const y = dec(b);
  return x === null || y === null ? x === y : x.equals(y);
}

const text = (v: string | null | undefined) => (v === undefined || v === null || v === '' ? null : v);

/** The fields of the sent lines that differ from the stored ones ("lines" when the count differs). */
export function lineChanges(kind: FormKind, sent: readonly SentLine[], stored: readonly StoredFormLine[]): string[] {
  if (sent.length !== stored.length) return ['lines'];
  const out: string[] = [];
  const priced = SALES_KINDS.has(kind);
  sent.forEach((s, i) => {
    const st = stored[i]!;
    const at = (f: string) => out.push(`lines.${i}.${f}`);
    if (s.accountId !== undefined && s.accountId !== null) {
      if (s.accountId !== st.accountId) at('accountId');
    } else if (!(s.itemId && s.itemId === st.itemId)) {
      at('accountId');
    }
    if ((s.itemId ?? null) !== st.itemId) at('itemId');
    if (s.amount !== undefined && s.amount !== null) {
      if (!sameDec(s.amount, st.amount.toFixed())) at('amount');
      if (s.quantity !== undefined && !sameDec(s.quantity, st.quantity)) at('quantity');
      if (s.unitPrice !== undefined && !sameDec(s.unitPrice, st.unitPrice)) at('unitPrice');
    } else if (priced) {
      // Quantity left out is 1; the stored amount is never derived again (a source amount need not be quantity x rate).
      const q = s.quantity ?? '1';
      if (st.quantity === null && st.unitPrice === null) {
        // An imported line with an account and an amount: sent back as one at that amount.
        if (!sameDec(q, '1')) at('quantity');
        if (!sameDec(s.unitPrice, st.amount.toFixed())) at('unitPrice');
      } else {
        if (!sameDec(q, st.quantity ?? '1')) at('quantity');
        if (st.unitPrice !== null ? !sameDec(s.unitPrice, st.unitPrice)
          : !(dec(s.unitPrice)?.times(q).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).equals(st.amount) ?? false)) {
          at('unitPrice');
        }
      }
    } else {
      at('amount');
    }
    if (text(s.description) !== text(st.description)) at('description');
    if (s.taxCodeId !== undefined && (s.taxCodeId ?? null) !== st.taxCodeId) at('taxCodeId');
    if (s.isTaxable !== undefined && s.isTaxable !== null && s.isTaxable !== st.isTaxable) at('isTaxable');
    if (s.contactId !== undefined && (s.contactId ?? null) !== st.contactId) at('contactId');
    if (s.serviceDate !== undefined && (s.serviceDate ?? null) !== st.serviceDate) at('serviceDate');
    if (s.unitId !== undefined && (s.unitId ?? null) !== st.unitId) at('unitId');
    if (s.sourceTransactionId !== undefined && (s.sourceTransactionId ?? null) !== st.sourceTransactionId) at('sourceTransactionId');
    if (s.taxRate !== undefined && s.taxRate !== null && !sameDec(s.taxRate, st.taxRate ?? '0')) at('taxRate');
    for (const [k, v] of Object.entries(s.extras ?? {})) {
      if (v !== undefined && v !== null && v !== false && !(Array.isArray(v) && v.length === 0)) at(k);
    }
  });
  return out;
}

/**
 * Tags are reporting only (they post nothing): a sent line tag that differs
 * is written on the stored line (applyHeaderEdit), never a change. Call
 * after assertHeaderOnly (the lines match one to one).
 */
export function lineTagChanges(sent: readonly SentLine[], stored: readonly StoredFormLine[]): Array<{ lineId: string; tagId: string | null }> {
  return sent.flatMap((s, i) => {
    const st = stored[i];
    return st && s.tagId !== undefined && (s.tagId ?? null) !== st.tagId ? [{ lineId: st.id, tagId: s.tagId ?? null }] : [];
  });
}

/**
 * Custom line values (custom-fields-v1, Q-P47p): the sent maps that differ
 * from the stored ones, as sent (checked when written). Call after
 * assertHeaderOnly (the lines match one to one).
 */
export function lineValueChanges(sent: readonly SentLine[], stored: readonly StoredFormLine[]): LineValueChange[] {
  return sent.flatMap((s, i) => {
    const st = stored[i];
    if (!st || s.customValues === undefined) return [];
    return [{ lineId: st.id, customValues: s.customValues ?? null, stored: st.customValues }];
  });
}

export interface LineValueChange { lineId: string; customValues: Record<string, string | boolean | null> | null; stored: CustomValues | null }

/** A form's sent lines against its stored ones: the changes, and the line tags and custom values to write (they change freely). */
export async function formLines(
  tx: Tx, tenantId: string, txnId: string, kind: FormKind, sent: readonly SentLine[],
): Promise<{ changes: string[]; lineTags: Array<{ lineId: string; tagId: string | null }>; lineValues: LineValueChange[] }> {
  const stored = await storedFormLines(tx, tenantId, txnId, kind);
  const changes = lineChanges(kind, sent, stored);
  return {
    changes,
    lineTags: changes.length > 0 ? [] : lineTagChanges(sent, stored),
    lineValues: changes.length > 0 ? [] : lineValueChanges(sent, stored),
  };
}

/** How a header field compares: text ("" = none), a decimal, or exact. */
type Compare = 'text' | 'dec' | 'exact';

/**
 * The header fields that differ: [name, sent, stored, compare]. A field the
 * request leaves out (undefined) is not compared.
 */
export function headerChanges(fields: ReadonlyArray<readonly [string, unknown, unknown, Compare?]>): string[] {
  const out: string[] = [];
  for (const [name, sent, stored, how = 'text'] of fields) {
    if (sent === undefined) continue;
    const same = how === 'dec' ? sameDec(sent as string | null, stored as string | null)
      : how === 'exact' ? sent === stored
        : text(sent as string | null) === text(stored as string | null);
    if (!same) out.push(name);
  }
  return out;
}

/** The request's expected stamp (U-291) against the locked row, once: a stale request is 409 STALE before it is compared. */
export function checkStamp(row: TxnRow): void {
  checkExpectedStamp('transactions', row.id, row);
}

/** Throws the refusal when anything posting-related changes. */
export async function assertHeaderOnly(tx: Tx, tenantId: string, txnId: string, changes: readonly string[]): Promise<void> {
  if (changes.length > 0) throw await historicalLockedError(tx, tenantId, txnId, changes);
}

/**
 * Writes the header-only edit: the same guards as any edit of the
 * transaction (idempotency claim, sensitive accounts, the closing date of its
 * date, audited override), then only the given columns and updatedAt. Its
 * lines, tax rows and links are not touched. Audited with the old values.
 */
export async function applyHeaderEdit(
  tx: Tx, tenantId: string, existing: TxnRow, set: TxnSet, userId?: string,
  opts: {
    lineTags?: ReadonlyArray<{ lineId: string; tagId: string | null }>;
    /** Writes the header tags (after the line tags) and gives the set before and after, for the audit row. */
    headerTags?: () => Promise<{ before: string[]; after: string[] }>;
    /** Custom line values (custom-fields-v1, Q-P47p): checked, then written on the same line ids. */
    lineValues?: readonly LineValueChange[];
  } = {},
): Promise<void> {
  await claimIdempotency(tx);
  await recordIdempotentEntity(tx, 'transaction', existing.id);
  // The request's expected stamp (U-291, stale-all-v1: PUT /transactions/:id
  // expectedUpdatedAt), compared under the caller's row lock as a full edit does.
  checkExpectedStamp('transactions', existing.id, existing);
  await ledger.assertTxnVisible(tx, tenantId, existing.id);
  const override = await ledger.checkLockDate(tx, tenantId, existing.txnDate, existing.companyId, undefined, { deferAudit: true });
  if (override) {
    await ledger.auditLockOverride(tx, tenantId, override, { txnId: existing.id, oldDate: existing.txnDate, newDate: existing.txnDate });
  }
  const changed = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined)) as TxnSet;
  await tx.update(transactions).set({ ...changed, updatedAt: new Date() })
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, existing.id)));
  const lineTags = opts.lineTags ?? [];
  await assertTagsHere(tx, tenantId, lineTags.map((t) => t.tagId));
  if (lineTags.length > 0) await writeLineTags(tx, tenantId, existing, lineTags);
  const lineValues = await writeLineValues(tx, tenantId, existing, opts.lineValues ?? []);
  const headerTags = opts.headerTags ? await opts.headerTags() : undefined;
  const before = Object.fromEntries(Object.keys(changed).map((k) => [k, (existing as Record<string, unknown>)[k] ?? null]));
  await auditLog(tenantId, 'update', 'transaction', existing.id, { ...before, ...(headerTags ? { tagIds: headerTags.before } : {}) },
    {
      ...changed, ...(lineTags.length > 0 ? { lineTags } : {}), ...(headerTags ? { tagIds: headerTags.after } : {}),
      ...(lineValues.length > 0 ? { lineCustomValues: lineValues } : {}), via: 'historical_header_edit',
    },
    userId, tx);
}

/** 400 when a tag sent is not this tenant's (as a full edit). */
export async function assertTagsHere(tx: Tx, tenantId: string, tagIds: ReadonlyArray<string | null>): Promise<void> {
  const ids = [...new Set(tagIds.filter((v): v is string => !!v))];
  if (ids.length === 0) return;
  const found = await tx.select({ id: tags.id }).from(tags).where(and(eq(tags.tenantId, tenantId), inArray(tags.id, ids)));
  if (found.length !== ids.length) throw AppError.badRequest('A tag on this entry was not found', 'VALIDATION_ERROR');
}

/** Line tags written in place (same line ids), then the transaction's tag set re-derived, its header-only tags kept. */
async function writeLineTags(tx: Tx, tenantId: string, existing: TxnRow, lineTags: ReadonlyArray<{ lineId: string; tagId: string | null }>) {
  const linesOf = () => tx.select({ tagId: journalLines.tagId }).from(journalLines)
    .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, existing.id), eq(journalLines.isVoidReversal, false)));
  const fromLines = new Set(deriveHeaderTags(await linesOf()));
  const junction = await tx.select({ tagId: transactionTags.tagId }).from(transactionTags)
    .where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.transactionId, existing.id)));
  const keep = junction.map((r) => r.tagId).filter((id) => !fromLines.has(id));
  for (const t of lineTags) {
    await tx.update(journalLines).set({ tagId: t.tagId })
      .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, existing.id), eq(journalLines.id, t.lineId)));
  }
  await ledger.syncTransactionTagsFromLines(tx, tenantId, existing.companyId ?? null, existing.id, await linesOf(), keep);
}

/**
 * Writes the custom values of imported lines in place (custom-fields-v1,
 * Q-P47p): checked against the company's line fields (values already on the
 * transaction may be sent back unchanged); only lines whose map changes are
 * written. Returns {lineId, before, after} for the audit row.
 */
async function writeLineValues(
  tx: Tx, tenantId: string, existing: TxnRow, changes: readonly LineValueChange[],
): Promise<Array<{ lineId: string; before: CustomValues | null; after: CustomValues | null }>> {
  if (changes.length === 0) return [];
  const stored = (await tx.select({ cv: journalLines.customValues }).from(journalLines)
    .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, existing.id), eq(journalLines.isVoidReversal, false))))
    .map((r) => r.cv);
  const normalized = await customFieldsSvc.lineValues(tx, tenantId, existing.companyId, changes, stored);
  const out: Array<{ lineId: string; before: CustomValues | null; after: CustomValues | null }> = [];
  for (const [i, c] of changes.entries()) {
    const after = normalized[i] ?? null;
    if (canon(after) === canon(c.stored)) continue;
    await tx.update(journalLines).set({ customValues: after })
      .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, existing.id), eq(journalLines.id, c.lineId)));
    out.push({ lineId: c.lineId, before: c.stored, after });
  }
  return out;
}

/** The document's own sales tax, as the read-back reports it (stored, else the one its tax rows name). */
export async function effectiveSalesTaxId(tx: Tx, tenantId: string, row: TxnRow): Promise<string | null> {
  return row.salesTaxId ?? await rowsSalesTaxId(tx, tenantId, row.id);
}
