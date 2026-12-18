// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Average-cost inventory costing in the ledger core (U-157, U-158;
 * inventory-costing-v1).
 *
 * The stock ledger is inventory_movements: one row per (transaction, item),
 * written in the posting's database transaction. postTransaction,
 * updateTransaction, voidTransactionInTx and deleteTransactionInTx call
 * prepare*() before their first balance write (guards, then the lock order
 * companies row -> items in id order) and apply() after their own lines are
 * written. apply() stores the document's movements, re-walks each item from
 * the first affected position (utils/inventory-walk.ts) and rewrites the
 * derived lines (line_role cogs, inventory_relief, cost_correction,
 * cost_residual) of every open-period document whose figures changed, with
 * one balance delta per account. Derived lines are never in a reader's
 * `lines` (they come back as `inventoryLines`) and clients can't send them.
 *
 * Lock order (P24 §5, with the counter slot first; the whole posting order is
 * in company-row-lock.ts): document row -> companies row (FOR NO KEY UPDATE;
 * its lock_date drives the frozen rule) -> items
 * (id order) -> accounts (id order). Invoices and vendor credits take the
 * companies row for their number before postTransaction, so the companies
 * row comes before the items here. lock_timeout is 5 s for the rest of the
 * transaction; a deadlock, a serialization failure or a lock timeout is 409
 * RETRY (error-handler).
 *
 * Closed periods are refused, not restated (owner decision 2026-11-06,
 * replacing Q-P24b / Q-P24t): adding, editing, voiding or deleting a
 * document with inventory lines dated on or before the closing date is 409
 * INVENTORY_PERIOD_CLOSED, closing-date password or not (an edit checks the
 * old and the new date). So every walk starts after the closing date and no
 * row on or before it ever changes.
 *
 * Documents that move stock: bills (billReceived true or false), checks
 * and card charges (txn_type expense) as receipts at their line amount;
 * vendor credits as vendor returns at their line amount; invoices and
 * sales receipts / cash sales as sales at cost; credit memos as customer
 * returns, at the original sale's cost when the line names the sale
 * (returnOf, Q-P24e) and at the current average otherwise; inventory
 * adjustments. Part lines on any other document type are 400
 * INVENTORY_DOCUMENT_UNSUPPORTED.
 */

import { quietStamps } from '../utils/record-stamps.js';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../db/index.js';
import { inventoryMovements, items, journalLines, transactions } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { AMOUNT_SUBCENT, AMOUNT_SUBCENT_MESSAGE, hasSubCent } from '@kis-books/shared';
import { auditLogMany } from '../middleware/audit.js';
import {
  Decimal, round6, walk, ZERO_STATE, type Dec, type MovementKind, type SaleLink, type WalkRow, type WalkState,
} from '../utils/inventory-walk.js';
import { INVENTORY_ASSET_TAG, inventoryEnabled } from './inventory.service.js';
import { noteInventoryWarnings } from './inventory-warnings-context.js';
import { resolveLineUnits, UNIT_LINE_NOTE } from './unit-lines.service.js';
import { positionAsc, positionDesc } from './inventory-position.js';
import { COMPANY_ROW_LOCK_SQL } from './company-row-lock.js';

/** Line roles only the costing walk writes (U-157). */
export const DERIVED_LINE_ROLES = ['cogs', 'inventory_relief', 'cost_correction', 'cost_residual'] as const;
export type DerivedLineRole = typeof DERIVED_LINE_ROLES[number];
export function isDerivedRole(role: string | null | undefined): role is DerivedLineRole {
  return !!role && (DERIVED_LINE_ROLES as readonly string[]).includes(role);
}

// Document types that move stock, and the kind of their movement. Checks
// and card charges are txn_type expense (a check is an expense with a check
// number).
const RECEIPT_TYPES = new Set(['bill', 'expense']);
const VENDOR_RETURN_TYPES = new Set(['vendor_credit']);
const SALE_TYPES = new Set(['invoice', 'cash_sale']);
const CUSTOMER_RETURN_TYPES = new Set(['credit_memo']);
const ADJUST_TYPES = new Set(['inventory_adjustment']);
const STOCK_TYPES = new Set([...RECEIPT_TYPES, ...VENDOR_RETURN_TYPES, ...SALE_TYPES, ...CUSTOMER_RETURN_TYPES, ...ADJUST_TYPES]);
/** Document types that move inventory parts (for callers outside the core). */
export const INVENTORY_DOCUMENT_TYPES: ReadonlySet<string> = STOCK_TYPES;
// Types whose lines may sit on an inventory asset account without an item.
const DIRECT_OK_TYPES = new Set(['journal_entry', 'aje']);

const QTY_LIMIT = new Decimal('1e8');
const MONEY_LIMIT = new Decimal('1e15');

interface InputLine {
  accountId: string; debit?: string | null; credit?: string | null; itemId?: string | null; quantity?: string | null; lineRole?: string | null;
  /** Base units (U-161), set by units.resolveLineUnits for a line that names a unit. */
  baseQuantity?: string | null;
  /** A credit-memo part line returning units of a sale (Q-P24e, Q-P24u). */
  returnOf?: { transactionId: string } | null;
}

interface PartRow { id: string; assetAccountId: string | null; cogsAccountId: string | null; purchaseCost: string | null }

/**
 * A costing lock held by the caller's transaction. `links`: the sale each
 * linked credit-memo line returns, by line index (= journal_lines.line_order).
 */
export interface CostingLock {
  companyId: string; lockDate: string | null;
  /** U-311: the company's inventory freeze date (stock on or before it is fixed). */
  frozenThrough?: string | null;
  itemIds: string[]; links: Map<number, string>;
  /**
   * U-311: the posting's own movements take their value as given: no
   * negative-stock correction, no zero-quantity residual, no stock-on-hand
   * check for a value-only row. Only the opening stock of an import job.
   */
  asGiven?: boolean;
}

/** NEGATIVE_STOCK (U-158, PR-4 S1): per item, the first changed row below 0 that was 0 or more before, or the posting's own outflow. */
export interface InventoryWarning { code: 'NEGATIVE_STOCK'; itemId: string; date: string; onHand: string }

const d = (v: unknown) => new Decimal(v === null || v === undefined || v === '' ? '0' : String(v));

/**
 * A line's quantity in the item's base unit (P24 §2.1, U-161). Every costing
 * read of a quantity goes through here: the stored or resolved
 * base_quantity = round4(quantity x factor) of a line that names a unit, else
 * the line quantity (the base unit).
 */
export function baseQuantity(line: { quantity?: string | null; baseQuantity?: string | null }): Dec {
  return line.baseQuantity !== undefined && line.baseQuantity !== null && line.baseQuantity !== '' ? d(line.baseQuantity) : d(line.quantity);
}

/** The accounts of `accountIds` that are inventory asset accounts: tagged inventory_asset or named by a part. */
export async function inventoryAssetAccounts(tx: Tx, tenantId: string, accountIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(accountIds.filter(Boolean))];
  if (ids.length === 0) return new Set();
  const r = await tx.execute(sql`
    SELECT a.id FROM accounts a
    WHERE a.tenant_id = ${tenantId} AND a.id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
      AND (a.system_tag = ${INVENTORY_ASSET_TAG} OR EXISTS (
        SELECT 1 FROM items i WHERE i.tenant_id = a.tenant_id AND i.item_type = 'inventory_part' AND i.asset_account_id = a.id))`);
  return new Set((r.rows as Array<{ id: string }>).map((x) => x.id));
}

async function partsOf(tx: DbOrTx, tenantId: string, itemIds: readonly (string | null | undefined)[]): Promise<Map<string, PartRow>> {
  const ids = [...new Set(itemIds.filter((v): v is string => !!v))];
  if (ids.length === 0) return new Map();
  const rows = await tx.select({ id: items.id, assetAccountId: items.assetAccountId, cogsAccountId: items.cogsAccountId, purchaseCost: items.purchaseCost })
    .from(items).where(and(eq(items.tenantId, tenantId), inArray(items.id, ids), eq(items.itemType, 'inventory_part')));
  return new Map(rows.map((r) => [r.id, r]));
}

/** Whether any of these items is an inventory part (an imported document's part lines have no stock movement). */
export async function hasInventoryPart(tx: DbOrTx, tenantId: string, itemIds: readonly (string | null | undefined)[]): Promise<boolean> {
  return (await partsOf(tx, tenantId, itemIds)).size > 0;
}

/**
 * The parts among a posting's line items, read FOR KEY SHARE in id order
 * (every item a line names, parts or not). An item edit takes its row FOR
 * UPDATE, which waits for this posting, so a kind change into or out of
 * inventory_part can't slip between this read and the posting's commit
 * (ITEM_IN_USE then sees the posted line). KEY SHARE never blocks another
 * posting, nor the costing lock's FOR NO KEY UPDATE on the parts.
 */
async function lineParts(tx: Tx, tenantId: string, itemIds: readonly (string | null | undefined)[]): Promise<Map<string, PartRow>> {
  const ids = [...new Set(itemIds.filter((v): v is string => !!v))].sort();
  if (ids.length === 0) return new Map();
  // The costing lock_timeout (5 s, 409 RETRY) covers this wait too; a posting without parts gets its old setting back.
  const prev = String((await tx.execute(sql`SELECT current_setting('lock_timeout') AS p, set_config('lock_timeout', '5s', true) AS n`)).rows[0]!['p']);
  const rows = await tx.select({ id: items.id, itemType: items.itemType, assetAccountId: items.assetAccountId, cogsAccountId: items.cogsAccountId,
    purchaseCost: items.purchaseCost })
    .from(items).where(and(eq(items.tenantId, tenantId), inArray(items.id, ids))).orderBy(items.id).for('key share');
  const parts = new Map(rows.filter((r) => r.itemType === 'inventory_part')
    .map((r) => [r.id, { id: r.id, assetAccountId: r.assetAccountId, cogsAccountId: r.cogsAccountId, purchaseCost: r.purchaseCost }]));
  if (parts.size === 0 && prev !== '5s') await tx.execute(sql`SELECT set_config('lock_timeout', ${prev}, true)`);
  return parts;
}

/**
 * Guards on a posting's lines (B3, B4): a derived lineRole from a caller is
 * 400 VALIDATION_ERROR; outside journal entries a line on an inventory
 * asset account must be an inventory part's line on its own asset account
 * (else 400 INVENTORY_ACCOUNT_DIRECT); a part line needs a quantity, sits on
 * the part's asset account on receipts and vendor returns and off every
 * inventory asset account on sales; part lines on a document type that
 * doesn't move stock yet are 400 INVENTORY_DOCUMENT_UNSUPPORTED.
 */
async function assertLines(tx: Tx, tenantId: string, txnType: string, lines: readonly InputLine[], parts: Map<string, PartRow>) {
  lines.forEach((l, i) => {
    if (isDerivedRole(l.lineRole)) {
      throw AppError.badRequest(`Line ${i + 1}: lineRole ${l.lineRole} is written by the engine's costing only`, 'VALIDATION_ERROR', { lineIndex: i });
    }
    if (l.returnOf && (!CUSTOMER_RETURN_TYPES.has(txnType) || !l.itemId || !parts.has(l.itemId))) {
      throw AppError.badRequest(`Line ${i + 1}: returnOf goes on a credit memo line of an inventory item only`, 'VALIDATION_ERROR', { lineIndex: i });
    }
  });
  const assetAccounts = await inventoryAssetAccounts(tx, tenantId, lines.map((l) => l.accountId));
  lines.forEach((l, i) => {
    const part = l.itemId ? parts.get(l.itemId) : undefined;
    if (!part) {
      if (assetAccounts.has(l.accountId) && !DIRECT_OK_TYPES.has(txnType)) {
        throw AppError.badRequest(
          `Line ${i + 1} posts to an inventory asset account without an inventory item. Use an inventory item, an inventory adjustment or a journal entry.`,
          'INVENTORY_ACCOUNT_DIRECT', { lineIndex: i, accountId: l.accountId },
        );
      }
      return;
    }
    if (!STOCK_TYPES.has(txnType)) {
      throw AppError.badRequest(`Line ${i + 1}: inventory items can't be used on this kind of transaction yet`, 'INVENTORY_DOCUMENT_UNSUPPORTED',
        { lineIndex: i, txnType });
    }
    // PR-4 N5: a part line's amount is whole cents (it is the movement's given value on purchases and adjustments).
    if (d(l.debit).decimalPlaces() > 2 || d(l.credit).decimalPlaces() > 2) {
      throw AppError.badRequest(`Line ${i + 1}: an inventory item line's amount has at most 2 decimal places`, 'VALIDATION_ERROR', { lineIndex: i });
    }
    const hasQty = l.quantity !== undefined && l.quantity !== null && l.quantity !== '';
    if (!ADJUST_TYPES.has(txnType) && (!hasQty || !baseQuantity(l).greaterThan(0))) {
      throw AppError.badRequest(`Line ${i + 1}: an inventory item line needs a quantity above 0`, 'VALIDATION_ERROR', { lineIndex: i });
    }
    if ((RECEIPT_TYPES.has(txnType) || VENDOR_RETURN_TYPES.has(txnType)) && l.accountId !== part.assetAccountId) {
      throw AppError.badRequest(`Line ${i + 1}: an inventory item line posts to the item's inventory asset account`, 'VALIDATION_ERROR',
        { lineIndex: i, expectedAccountId: part.assetAccountId });
    }
    if ((SALE_TYPES.has(txnType) || CUSTOMER_RETURN_TYPES.has(txnType)) && assetAccounts.has(l.accountId)) {
      throw AppError.badRequest(`Line ${i + 1}: a sale or return of an inventory item posts to an income account`, 'INVENTORY_ACCOUNT_DIRECT', { lineIndex: i });
    }
    if (ADJUST_TYPES.has(txnType) && l.accountId !== part.assetAccountId && !(d(l.debit).isZero() && d(l.credit).isZero())) {
      throw AppError.badRequest(`Line ${i + 1}: an adjustment's value posts to the item's inventory asset account`, 'VALIDATION_ERROR', { lineIndex: i });
    }
  });
}

/**
 * The costing lock (P24 §5): lock_timeout 5 s, the companies row FOR NO KEY
 * UPDATE (its lock_date read there; not FOR UPDATE, which would wait for the
 * posting's own Idempotency-Key row and deadlock with a concurrent posting
 * holding one, company-row-lock.ts), then the items in id order (FOR NO KEY
 * UPDATE: the costing never changes an item row; it conflicts with every
 * other costing lock and with an item edit, not with the KEY SHARE of
 * lineParts). A document date on or before the closing date is 409
 * INVENTORY_PERIOD_CLOSED (owner decision 2026-11-06), read under the row
 * lock so a concurrent close waits. A posting without a company (older
 * callers) locks every company row of the tenant in (created_at, id) order
 * and is gated by the latest closing date among them, as checkLockDate
 * gates it; its stock is kept on the oldest company.
 */
async function lock(tx: Tx, tenantId: string, companyId: string | null | undefined, itemIds: readonly string[], dates: ReadonlyArray<string | null | undefined>): Promise<CostingLock> {
  await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
  const cols = sql`id, inventory_frozen_through::text AS frozen, lock_date::text AS lock_date`;
  const r = await tx.execute(companyId
    ? sql`SELECT ${cols} FROM companies WHERE tenant_id = ${tenantId} AND id = ${companyId} ${COMPANY_ROW_LOCK_SQL}`
    : sql`SELECT ${cols} FROM companies WHERE tenant_id = ${tenantId} ORDER BY created_at, id ${COMPANY_ROW_LOCK_SQL}`);
  const rows = r.rows as Array<{ id: string; lock_date: string | null; frozen: string | null }>;
  const row = rows[0];
  if (!row) throw AppError.notFound('Company not found');
  const latest = (pick: (x: typeof rows[number]) => string | null) => rows.reduce<string | null>((mx, x) => {
    const v = pick(x);
    const dt = v ? String(v).slice(0, 10) : null;
    return dt && (!mx || dt > mx) ? dt : mx;
  }, null);
  const lockDate = latest((x) => x.lock_date);
  if (lockDate && dates.some((dt) => !!dt && dt <= lockDate)) {
    throw AppError.conflict(
      `This transaction has inventory items and is dated on or before the closing date (${lockDate}). Inventory in a closed period can't change; date it after the closing date or move the closing date.`,
      'INVENTORY_PERIOD_CLOSED', { closingDate: lockDate },
    );
  }
  // U-311: stock history up to the freeze date came from an import and is the fixed starting point of every walk.
  const frozenThrough = latest((x) => x.frozen);
  if (frozenThrough && dates.some((dt) => !!dt && dt <= frozenThrough)) {
    throw AppError.conflict(
      `Stock history up to ${frozenThrough} came from the imported books and can't change. Date this after ${frozenThrough}.`,
      'INVENTORY_FROZEN_BEFORE', { date: frozenThrough },
    );
  }
  const ids = [...new Set(itemIds)].sort();
  if (ids.length > 0) {
    await tx.select({ id: items.id }).from(items).where(and(eq(items.tenantId, tenantId), inArray(items.id, ids))).orderBy(items.id).for('no key update');
  }
  return { companyId: row.id, lockDate, frozenThrough, itemIds: ids, links: new Map() };
}

/** The later of the closing date and the inventory freeze date (U-311): no walk starts on or before it. */
function fixedThrough(lockDate: string | null, frozenThrough: string | null | undefined): string | null {
  if (!frozenThrough) return lockDate;
  return !lockDate || frozenThrough > lockDate ? frozenThrough : lockDate;
}

/**
 * The costing lock for a caller that must read stock under it before it
 * posts (a physical count, U-159): companies row, then the items in id
 * order; a date on or before the closing date is 409 INVENTORY_PERIOD_CLOSED.
 * The posting it then makes in the same transaction takes the same locks again.
 */
export async function lockForInventory(tx: Tx, tenantId: string, companyId: string, itemIds: readonly string[], dates: readonly string[]): Promise<CostingLock> {
  return lock(tx, tenantId, companyId, itemIds, dates);
}

async function movementItemIds(tx: Tx, tenantId: string, txnId: string): Promise<string[]> {
  const rows = await tx.select({ itemId: inventoryMovements.itemId }).from(inventoryMovements)
    .where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.transactionId, txnId)));
  return rows.map((r) => r.itemId);
}

/** The linked lines of a posting: line index -> the sale it returns. */
function linksOf(lines: readonly InputLine[]): Map<number, string> {
  const out = new Map<number, string>();
  lines.forEach((l, i) => { if (l.returnOf?.transactionId) out.set(i, l.returnOf.transactionId); });
  return out;
}

/** Whether a document has a live line of the item (an imported sale keeps its part lines with no movement). */
async function soldOnLines(tx: Tx, tenantId: string, txnId: string, itemId: string): Promise<boolean> {
  const r = await tx.execute(sql`SELECT 1 FROM journal_lines WHERE tenant_id = ${tenantId} AND transaction_id = ${txnId}
    AND item_id = ${itemId} AND is_void_reversal = false LIMIT 1`);
  return r.rows.length > 0;
}

/**
 * Linked returns (Q-P24e), under the item locks: each sale a credit-memo
 * line names is a posted invoice or sales receipt of this company with a
 * line of that item; the memo is dated on or after it (400
 * RETURN_BEFORE_SALE) and every linked return of the sale, this one
 * included, takes back at most what it sold (400 RETURN_EXCEEDS_SALE).
 */
async function assertReturns(tx: Tx, tenantId: string, held: CostingLock, txnId: string | null, txnDate: string, lines: readonly InputLine[]) {
  if (held.links.size === 0) return;
  const want = new Map<string, { saleId: string; itemId: string; qty: Dec; lineIndex: number }>();
  for (const [i, saleId] of held.links) {
    const l = lines[i]!;
    const k = `${saleId}|${l.itemId}`;
    const w = want.get(k) ?? { saleId, itemId: l.itemId!, qty: new Decimal(0), lineIndex: i };
    w.qty = w.qty.plus(baseQuantity(l));
    want.set(k, w);
  }
  // The memo's position: an edited memo keeps its created_at; a new one is created by this database transaction (now()).
  const memo = { id: txnId ?? 'ffffffff-ffff-ffff-ffff-ffffffffffff', createdAt: new Date() };
  if (txnId) {
    const [t] = await tx.select({ createdAt: transactions.createdAt }).from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId))).limit(1);
    if (t?.createdAt) memo.createdAt = t.createdAt;
  } else {
    const n = (await tx.execute(sql`SELECT now() AS n`)).rows[0]!['n'];
    memo.createdAt = n instanceof Date ? n : new Date(String(n));
  }
  for (const w of want.values()) {
    const [sale] = await tx.select({ id: transactions.id, txnType: transactions.txnType, status: transactions.status, txnDate: transactions.txnDate,
      companyId: transactions.companyId, importBatchId: transactions.importBatchId })
      .from(transactions).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, w.saleId))).limit(1);
    const [mv] = sale ? await tx.select().from(inventoryMovements).where(and(eq(inventoryMovements.tenantId, tenantId),
      eq(inventoryMovements.transactionId, w.saleId), eq(inventoryMovements.itemId, w.itemId), sql`${inventoryMovements.sourceTransactionId} IS NULL`,
      eq(inventoryMovements.voided, false))).limit(1) : [];
    // P35.1 review E-S9: a sale from imported books (U-276) sold the item on its lines but moved no stock (its stock
    // is in the opening valuation), so there is no sale cost to return at: a specific 409, not a malformed request.
    // U-332 (imports-inventory-history-v1): a sale whose row came from the source's inventory history (value given,
    // never costed here) is refused the same way: costing a return from a given history row is not made.
    const historyRow = !!mv && mv.valueMode === 'given' && mv.kind === 'sale';
    if (sale && (!mv || historyRow) && SALE_TYPES.has(sale.txnType) && sale.status === 'posted' && (!sale.companyId || sale.companyId === held.companyId)
      && sale.importBatchId && (historyRow || await soldOnLines(tx, tenantId, w.saleId, w.itemId))) {
      throw AppError.conflict(`Line ${w.lineIndex + 1}: this sale came from the imported books and has no stock cost to return to. `
        + 'Enter the return without linking it to the sale; it comes back at the current average cost.',
      'INVENTORY_RETURN_IMPORTED', { lineIndex: w.lineIndex, transactionId: w.saleId });
    }
    if (!sale || !SALE_TYPES.has(sale.txnType) || sale.status !== 'posted' || (sale.companyId && sale.companyId !== held.companyId) || !mv) {
      throw AppError.badRequest(`Line ${w.lineIndex + 1}: returnOf must name a posted invoice or sales receipt of this company that sold this item`,
        'VALIDATION_ERROR', { lineIndex: w.lineIndex, transactionId: w.saleId });
    }
    // Positions, not dates (review S2): on the sale's date the memo must also come after it in entry order
    // ((date, created_at, id)), or the walk would meet the return before its sale.
    const memoPos = pos({ movementDate: txnDate, txnCreatedAt: memo.createdAt, transactionId: memo.id });
    if (cmpPos(memoPos, pos(mv)) < 0) {
      throw AppError.badRequest(txnDate < sale.txnDate
        ? `Line ${w.lineIndex + 1}: a return can't be dated before its sale (${sale.txnDate})`
        : `Line ${w.lineIndex + 1}: this credit memo was entered before its sale on the same date (${sale.txnDate}); date it after the sale, or enter a new credit memo`,
      'RETURN_BEFORE_SALE', { lineIndex: w.lineIndex, transactionId: w.saleId, saleDate: sale.txnDate });
    }
    const sold = d(mv.quantity).negated();
    const r = await tx.execute(sql`
      SELECT COALESCE(SUM(m.quantity), 0)::text AS n FROM inventory_movements m
      WHERE m.tenant_id = ${tenantId} AND m.source_transaction_id = ${w.saleId} AND m.item_id = ${w.itemId} AND m.voided = false
        ${txnId ? sql`AND m.transaction_id <> ${txnId}` : sql``}`);
    const others = d((r.rows[0] as { n: string }).n);
    if (others.plus(w.qty).greaterThan(sold)) {
      throw AppError.badRequest(`Line ${w.lineIndex + 1}: only ${Decimal.max(sold.minus(others), 0).toFixed(4)} of the units this sale sold are left to return`,
        'RETURN_EXCEEDS_SALE', { lineIndex: w.lineIndex, transactionId: w.saleId, sold: sold.toFixed(4), returned: others.toFixed(4) });
    }
  }
}

/**
 * A sale with live linked returns (Q-P24x): can't be voided or deleted
 * (`next` null), lose the item, sell fewer units than were returned, or
 * move after a return (409 SALE_HAS_RETURNS). Read under the item locks.
 */
async function assertSaleReturnsKept(tx: Tx, tenantId: string, txnId: string,
  next: { txnDate: string; soldByItem: Map<string, Dec> } | null) {
  // before: some return sits before the sale's new position (date, created_at, id) (review S2: same-day returns).
  const r = await tx.execute(sql`
    SELECT m.item_id::text AS item_id, SUM(m.quantity)::text AS n,
      ${next ? sql`bool_or((m.movement_date, m.txn_created_at, m.transaction_id) < (${next.txnDate}::date,
        (SELECT s.created_at FROM transactions s WHERE s.tenant_id = ${tenantId} AND s.id = ${txnId}), ${txnId}::uuid))` : sql`false`} AS before,
      array_agg(DISTINCT m.transaction_id::text) AS returns
    FROM inventory_movements m
    WHERE m.tenant_id = ${tenantId} AND m.source_transaction_id = ${txnId} AND m.voided = false
    GROUP BY m.item_id`);
  const rows = r.rows as Array<{ item_id: string; n: string; before: boolean; returns: string[] }>;
  const refuse = (why: string, row: typeof rows[number]) => AppError.conflict(
    `${why} Void the credit memo that returns it, or take the sale off it, first.`, 'SALE_HAS_RETURNS',
    { itemId: row.item_id, returned: d(row.n).toFixed(4), creditMemoIds: row.returns });
  for (const row of rows) {
    if (!next) throw refuse('Units of this sale were returned on a credit memo, so it can not be voided or deleted.', row);
    const sold = next.soldByItem.get(row.item_id);
    if (!sold) throw refuse('Units of this item were returned against this sale, so the item can not come off it.', row);
    if (sold.lessThan(d(row.n))) throw refuse(`${d(row.n).toFixed(4)} units of this item were returned against this sale, so it can not sell fewer.`, row);
    if (row.before) throw refuse('A return of this sale is dated before the new date (or entered before the sale on that date).', row);
  }
}

/**
 * PR-4 S2: a new or edited document whose lines name an inventory part while
 * the company has inventory turned off is 400 INVENTORY_OFF (recurring runs,
 * the API and MCP included), so stock never moves untracked. This holds for
 * an edit that changes only the memo or another field of an older document
 * that has parts. A void or delete (prepareExisting) stays allowed. Read
 * before the costing lock (an early answer) and again under it (RS3: the
 * settings switch holds the companies row FOR UPDATE, so a switch-off that
 * committed while this posting waited for the row is seen here).
 */
async function assertTrackingOn(tx: Tx, tenantId: string, companyId: string | null | undefined) {
  // A posting without a company keeps its stock on the tenant's oldest company (lock()): that company's switch counts.
  const co = companyId ?? ((await tx.execute(sql`SELECT id FROM companies WHERE tenant_id = ${tenantId} ORDER BY created_at, id LIMIT 1`)).rows[0] as { id: string } | undefined)?.id;
  if (!co) return;
  if (!(await inventoryEnabled(tx, tenantId, co))) {
    throw AppError.badRequest('Inventory is turned off for this company, so inventory items can\'t be bought or sold. Turn inventory on in company settings, or use a non-inventory item.', 'INVENTORY_OFF');
  }
}

/**
 * Before a new posting writes anything: the line guards, then the costing
 * lock when a part is involved, then the linked-return checks. Null when
 * nothing moves stock.
 */
export async function prepareNew(tx: Tx, tenantId: string, companyId: string | null | undefined, txnType: string, txnDate: string, lines: readonly InputLine[]): Promise<CostingLock | null> {
  const parts = await lineParts(tx, tenantId, lines.map((l) => l.itemId));
  await assertLines(tx, tenantId, txnType, lines, parts);
  if (parts.size === 0) return null;
  await assertTrackingOn(tx, tenantId, companyId);
  const held = await lock(tx, tenantId, companyId, [...parts.keys()], [txnDate]);
  await assertTrackingOn(tx, tenantId, held.companyId);
  held.links = linksOf(lines);
  await assertReturns(tx, tenantId, held, null, txnDate, lines);
  return held;
}

/**
 * An imported document with inventory parts (U-276, U-311) has no stock
 * movements: its stock is inside the opening valuation. An edit would cost it
 * again (dated after the freeze date) or drop the source's own cost lines, so
 * it is 409 INVENTORY_FROZEN_BEFORE whatever the new date and lines. A void or
 * delete mirrors its lines and moves no stock, so it stays allowed.
 */
async function assertNotFrozenHistory(tx: Tx, tenantId: string, txnId: string) {
  const err = await frozenHistoryError(tx, tenantId, txnId);
  if (err) throw err;
}

/**
 * The 409 INVENTORY_FROZEN_BEFORE an edit of this document gets (an imported
 * document with inventory parts dated on or before the freeze date), or null.
 * The historical-edit guard (imports-historical-edit-v1) answers a changed
 * edit of such a document with it, as before.
 */
export async function frozenHistoryError(tx: DbOrTx, tenantId: string, txnId: string): Promise<AppError | null> {
  const r = await tx.execute(sql`
    SELECT c.inventory_frozen_through::text AS frozen
    FROM transactions t JOIN companies c ON c.id = t.company_id AND c.tenant_id = t.tenant_id
    WHERE t.tenant_id = ${tenantId} AND t.id = ${txnId} AND t.txn_date <= c.inventory_frozen_through AND EXISTS (
      SELECT 1 FROM journal_lines jl LEFT JOIN items i ON i.id = jl.item_id AND i.tenant_id = jl.tenant_id
      WHERE jl.tenant_id = t.tenant_id AND jl.transaction_id = t.id AND jl.is_void_reversal = false AND jl.inventory_movement_id IS NULL
        AND (i.item_type = 'inventory_part' OR jl.line_role IN ('cogs', 'inventory_relief')))`);
  const frozen = (r.rows[0] as { frozen: string } | undefined)?.frozen;
  if (!frozen) return null;
  return AppError.conflict(
    `This transaction has inventory items and came from the imported books. Stock history up to ${frozen} can't change, so it can't be edited.`,
    'INVENTORY_FROZEN_BEFORE', { date: frozen },
  );
}

/** Before an edit writes anything: the guards on the new lines, then the lock over old and new parts. */
export async function prepareEdit(tx: Tx, tenantId: string, companyId: string | null | undefined, txnId: string, txnType: string,
  oldDate: string, newDate: string, lines: readonly InputLine[]): Promise<CostingLock | null> {
  await assertNotFrozenHistory(tx, tenantId, txnId);
  const parts = await lineParts(tx, tenantId, lines.map((l) => l.itemId));
  await assertLines(tx, tenantId, txnType, lines, parts);
  const old = await movementItemIds(tx, tenantId, txnId);
  if (parts.size === 0 && old.length === 0) return null;
  if (parts.size > 0) await assertTrackingOn(tx, tenantId, companyId);
  // The old date counts only when the document holds stock today.
  const held = await lock(tx, tenantId, companyId, [...parts.keys(), ...old], [newDate, old.length > 0 ? oldDate : null]);
  if (parts.size > 0) await assertTrackingOn(tx, tenantId, held.companyId);
  held.links = linksOf(lines);
  await assertReturns(tx, tenantId, held, txnId, newDate, lines);
  if (SALE_TYPES.has(txnType)) {
    const soldByItem = new Map<string, Dec>();
    for (const l of lines) {
      if (l.itemId && parts.has(l.itemId)) soldByItem.set(l.itemId, (soldByItem.get(l.itemId) ?? new Decimal(0)).plus(baseQuantity(l)));
    }
    await assertSaleReturnsKept(tx, tenantId, txnId, { txnDate: newDate, soldByItem });
  }
  return held;
}

/**
 * U-332 (imports-inventory-history-v1): the opening stock of an import with inventory history is a GL-only journal
 * entry whose lines name the parts (no movement: the stock is in the history rows). Inside the inventory freeze date
 * it is kept as the opening stock adjustment was: void and delete are 409 INVENTORY_FROZEN_BEFORE.
 */
async function assertOpeningEntryKept(tx: Tx, tenantId: string, txnId: string): Promise<void> {
  const r = await tx.execute(sql`
    SELECT c.inventory_frozen_through::text AS frozen
    FROM transactions t JOIN companies c ON c.id = t.company_id AND c.tenant_id = t.tenant_id
    WHERE t.tenant_id = ${tenantId} AND t.id = ${txnId} AND t.txn_type = 'journal_entry' AND t.txn_date <= c.inventory_frozen_through
      AND EXISTS (SELECT 1 FROM journal_lines jl JOIN items i ON i.id = jl.item_id AND i.tenant_id = jl.tenant_id
        WHERE jl.tenant_id = t.tenant_id AND jl.transaction_id = t.id AND jl.is_void_reversal = false AND i.item_type = 'inventory_part')`);
  const frozen = (r.rows[0] as { frozen: string } | undefined)?.frozen;
  if (frozen) {
    throw AppError.conflict(`Stock history up to ${frozen} came from the imported books and can't change, so this entry can't be removed.`,
      'INVENTORY_FROZEN_BEFORE', { date: frozen });
  }
}

/** Before a void or delete writes anything: the lock over the document's parts; a sale with linked returns is 409 SALE_HAS_RETURNS. */
export async function prepareExisting(tx: Tx, tenantId: string, companyId: string | null | undefined, txnId: string, txnDate: string): Promise<CostingLock | null> {
  const old = await movementItemIds(tx, tenantId, txnId);
  if (old.length === 0) {
    await assertOpeningEntryKept(tx, tenantId, txnId);
    return null;
  }
  // PR-4 N3: a document whose movements are all voided already (deleting a void document) moves nothing: no costing
  // lock and no INVENTORY_PERIOD_CLOSED; the ledger's own closing-date check applies.
  const live = await tx.select({ id: inventoryMovements.id }).from(inventoryMovements)
    .where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.transactionId, txnId), eq(inventoryMovements.voided, false))).limit(1);
  if (live.length === 0) return null;
  const held = await lock(tx, tenantId, companyId, old, [txnDate]);
  await assertSaleReturnsKept(tx, tenantId, txnId, null);
  return held;
}

type MovementRow = typeof inventoryMovements.$inferSelect;

interface Spec {
  itemId: string; sourceId: string | null; kind: MovementKind; quantity: Dec; valueMode: 'given' | 'derived' | 'linked'; given: Dec | null;
  counterAccountId: string | null; tagId: string | null; lineIds: string[];
}

/** A movement's key on its document: the item and, for a linked return, the sale (S4, Q-P24u). */
const mkey = (itemId: string, sourceId: string | null | undefined) => `${itemId}|${sourceId ?? ''}`;

/**
 * The document's movements as its current lines say: one per (part, linked
 * sale), lines aggregated (S4). `links` maps a line's line_order to the sale
 * it returns (credit memos only).
 */
function specsFor(txnType: string, lines: Array<{ id: string; itemId: string; accountId: string; quantity: string | null; baseQuantity: string | null; debit: string; credit: string; tagId: string | null; lineOrder: number | null }>,
  parts: Map<string, PartRow>, links: ReadonlyMap<number, string>): Map<string, Spec> {
  const out = new Map<string, Spec>();
  for (const l of lines) {
    const part = parts.get(l.itemId);
    if (!part) continue;
    const sourceId = CUSTOMER_RETURN_TYPES.has(txnType) ? links.get(l.lineOrder ?? -1) ?? null : null;
    const k = mkey(l.itemId, sourceId);
    let s = out.get(k);
    if (!s) {
      s = { itemId: l.itemId, sourceId, kind: 'receipt', quantity: new Decimal(0), valueMode: 'derived', given: null, counterAccountId: null, tagId: l.tagId, lineIds: [] };
      out.set(k, s);
    }
    s.lineIds.push(l.id);
    const qty = baseQuantity(l);
    const amount = d(l.debit).minus(d(l.credit));
    if (RECEIPT_TYPES.has(txnType)) {
      s.kind = 'receipt'; s.valueMode = 'given'; s.quantity = s.quantity.plus(qty); s.given = (s.given ?? new Decimal(0)).plus(amount);
    } else if (VENDOR_RETURN_TYPES.has(txnType)) {
      s.kind = 'vendor_return'; s.valueMode = 'given'; s.quantity = s.quantity.minus(qty); s.given = (s.given ?? new Decimal(0)).plus(amount);
    } else if (SALE_TYPES.has(txnType)) {
      s.kind = 'sale'; s.quantity = s.quantity.minus(qty);
    } else if (CUSTOMER_RETURN_TYPES.has(txnType)) {
      s.kind = 'customer_return'; s.quantity = s.quantity.plus(qty); s.valueMode = sourceId ? 'linked' : 'derived';
    } else if (ADJUST_TYPES.has(txnType)) {
      s.quantity = s.quantity.plus(qty);
      if (l.accountId === part.assetAccountId) {
        s.valueMode = 'given'; s.given = (s.given ?? new Decimal(0)).plus(amount);
      } else {
        s.counterAccountId = s.counterAccountId ?? l.accountId;
      }
    }
  }
  for (const s of out.values()) {
    if (ADJUST_TYPES.has(txnType)) s.kind = s.quantity.isZero() ? 'adjust_value' : 'adjust_qty';
  }
  return out;
}

const pos = (m: { movementDate: string; txnCreatedAt: Date; transactionId: string }) =>
  [m.movementDate, m.txnCreatedAt.getTime(), m.transactionId] as const;
function cmpPos(a: ReturnType<typeof pos>, b: ReturnType<typeof pos>): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
}

export interface ApplyOptions {
  lock: CostingLock;
  userId?: string;
}

/**
 * After the core function wrote the document's own lines (and, for a void
 * or delete, its status and reversal lines): stores the document's
 * movements, walks every affected item and rewrites derived lines. Returns
 * the NEGATIVE_STOCK warnings.
 */
export async function apply(tx: Tx, tenantId: string, txnId: string, opts: ApplyOptions): Promise<InventoryWarning[]> {
  const [txn] = await tx.select({
    id: transactions.id, txnType: transactions.txnType, txnDate: transactions.txnDate, status: transactions.status,
    createdAt: transactions.createdAt, companyId: transactions.companyId,
  }).from(transactions).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId))).limit(1);
  if (!txn) throw AppError.internal('Costing: transaction not found');
  const companyId = txn.companyId ?? opts.lock.companyId;

  const docLines = txn.status === 'posted' && STOCK_TYPES.has(txn.txnType)
    ? await tx.select({
      id: journalLines.id, itemId: journalLines.itemId, accountId: journalLines.accountId, quantity: journalLines.quantity, baseQuantity: journalLines.baseQuantity,
      debit: journalLines.debit, credit: journalLines.credit, tagId: journalLines.tagId, lineRole: journalLines.lineRole, lineOrder: journalLines.lineOrder,
    }).from(journalLines).where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, txnId), eq(journalLines.isVoidReversal, false)))
    : [];
  const itemLines = docLines.filter((l): l is typeof l & { itemId: string } => !!l.itemId && !isDerivedRole(l.lineRole));
  const parts = await partsOf(tx, tenantId, [...itemLines.map((l) => l.itemId), ...opts.lock.itemIds]);
  const specs = specsFor(txn.txnType, itemLines, parts, opts.lock.links);

  const existing = await tx.select().from(inventoryMovements)
    .where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.transactionId, txnId)));
  const byKey = new Map(existing.map((m) => [mkey(m.itemId, m.sourceTransactionId), m]));
  const keys = [...new Set([...specs.keys(), ...byKey.keys()])].sort();

  const warnings: InventoryWarning[] = [];
  const deltas = new Map<string, Dec>();
  const changedDocs = new Map<string, { itemId: string; before: string; after: string }[]>();
  const shareDocs = new Map<string, ShareMove[]>();
  // Movements whose derived lines must be reconciled, with their row as written.
  const reconcile = new Map<string, MovementRow>();
  // Per item: where its walk starts, and the document's own movements to reconcile after it.
  const starts = new Map<string, ReturnType<typeof pos>>();
  const own = new Map<string, string[]>();
  const createdAt = txn.createdAt ?? new Date();

  // Phase 1: the document's movements as its lines now say (one per item and linked sale).
  for (const k of keys) {
    const spec = specs.get(k);
    const old = byKey.get(k);
    const itemId = spec?.itemId ?? old!.itemId;
    const part = parts.get(itemId);
    const oldLive = old && !old.voided ? old : undefined;
    let startPos: ReturnType<typeof pos> | null = oldLive ? pos(oldLive) : null;

    if (spec && part) {
      const fields = {
        movementDate: txn.txnDate, kind: spec.kind, quantity: spec.quantity.toFixed(4), valueMode: spec.valueMode, sourceTransactionId: spec.sourceId,
        // A derived or linked value is the walk's; it keeps the stored one until the walk rewrites it.
        value: spec.valueMode === 'given' ? (spec.given ?? new Decimal(0)).toFixed(4) : (oldLive?.valueMode === spec.valueMode ? oldLive.value : '0'),
      };
      const unchanged = !!oldLive && oldLive.movementDate === fields.movementDate && oldLive.kind === fields.kind
        && d(oldLive.quantity).equals(spec.quantity) && oldLive.valueMode === fields.valueMode
        && (spec.valueMode !== 'given' || d(oldLive.value).equals(spec.given ?? 0));
      let current: MovementRow | undefined;
      if (old) {
        [current] = await tx.update(inventoryMovements).set({
          ...fields,
          // The item's purchase cost when the line was posted or last edited (Q-P24d); kept when nothing moved.
          fallbackCost: unchanged ? old.fallbackCost : (part.purchaseCost ?? null),
          voided: false, updatedAt: new Date(),
        }).where(eq(inventoryMovements.id, old.id)).returning();
      } else {
        [current] = await tx.insert(inventoryMovements).values({
          tenantId, companyId, itemId, transactionId: txnId, txnCreatedAt: createdAt, ...fields, fallbackCost: part.purchaseCost ?? null,
        }).returning();
      }
      await quietStamps(tx, () => tx.update(journalLines).set({ inventoryMovementId: current!.id })
        .where(and(eq(journalLines.tenantId, tenantId), inArray(journalLines.id, spec.lineIds))));
      if (unchanged) {
        // S4: nothing moved for this movement; its derived lines come back from the stored row.
        reconcile.set(current!.id, current!);
        continue;
      }
      own.set(itemId, [...(own.get(itemId) ?? []), current!.id]);
      const newPos = pos(current!);
      startPos = startPos && cmpPos(startPos, newPos) < 0 ? startPos : newPos;
    } else if (old) {
      if (txn.status === 'posted') {
        // An edit took the item (or this link) off the document: the movement goes.
        await tx.delete(inventoryMovements).where(eq(inventoryMovements.id, old.id));
      } else if (!old.voided) {
        // A void or delete: the row stays, voided (I7); its derived lines stay mirrored by the reversal.
        await tx.update(inventoryMovements).set({ voided: true, updatedAt: new Date() }).where(eq(inventoryMovements.id, old.id));
      }
      if (!oldLive) continue;
    }
    if (!startPos) continue;
    const prev = starts.get(itemId);
    starts.set(itemId, prev && cmpPos(prev, startPos) < 0 ? prev : startPos);
  }
  // RB1: a linked row carries its sale's position (the order of a memo's rows of one part); a sale that moved date
  // carries the new one to its returns. Its returns sit after it, so the sale's own walk re-walks them in the new order.
  await syncSalePositions(tx, tenantId, sql`(r.transaction_id = ${txnId} OR r.source_transaction_id = ${txnId})`);

  // Phase 2: one walk per item from its earliest affected position.
  for (const itemId of [...starts.keys()].sort()) {
    const res = await walkItem(tx, tenantId, companyId, itemId, starts.get(itemId)!, txnId,
      fixedThrough(opts.lock.lockDate, opts.lock.frozenThrough), opts.lock.asGiven === true);
    if (res.warning) warnings.push(res.warning);
    for (const s of res.shares) {
      if (s.transactionId !== txnId) shareDocs.set(s.transactionId, [...(shareDocs.get(s.transactionId) ?? []), s]);
    }
    for (const m of res.changed) {
      reconcile.set(m.row.id, m.row);
      if (m.row.transactionId !== txnId) {
        const list = changedDocs.get(m.row.transactionId) ?? [];
        list.push({ itemId, before: m.before, after: m.after });
        changedDocs.set(m.row.transactionId, list);
      }
    }
    for (const id of own.get(itemId) ?? []) {
      if (reconcile.has(id)) continue;
      const [fresh] = await tx.select().from(inventoryMovements).where(eq(inventoryMovements.id, id));
      if (fresh) reconcile.set(fresh.id, fresh);
    }
  }

  // Derived lines of every movement whose figures changed (and the trigger's), batched (S13).
  const touched = new Set<string>([txnId]);
  for (const m of reconcile.values()) touched.add(m.transactionId);
  await reconcileLines(tx, tenantId, [...reconcile.values()], parts, deltas);
  // One balance delta per account, in account-id order (B5).
  const { applyAccountDeltas } = await import('./ledger.service.js');
  await applyAccountDeltas(tx, tenantId, deltas);

  await auditCostChanges(tx, tenantId, changedDocs, shareDocs, txnId, opts.userId);
  await backstop(tx, tenantId, [...touched]);
  // NEGATIVE_STOCK on the request's reply (U-158): warnings[] of the route.
  noteInventoryWarnings(warnings);
  return warnings;
}

/**
 * One compact audit row per other document whose derived lines the walk
 * changed (S5) or whose sale row's correction_share it changed (PR-4 note 1:
 * a sale replayed before the walk start included), in batched inserts.
 * `trigger`: the posting's id, or what started a re-walk (tenant_import).
 */
async function auditCostChanges(tx: Tx, tenantId: string, changedDocs: ReadonlyMap<string, ReadonlyArray<{ itemId: string; before: string; after: string }>>,
  shareDocs: ReadonlyMap<string, readonly ShareMove[]>, trigger: string, userId?: string) {
  const docIds = [...new Set([...changedDocs.keys(), ...shareDocs.keys()])];
  await auditLogMany(tenantId, docIds.map((docId) => {
    const changes = changedDocs.get(docId) ?? [];
    const shares = shareDocs.get(docId) ?? [];
    const side = (k: 'before' | 'after') => ({
      inventoryCost: changes.map((c) => ({ itemId: c.itemId, cents: c[k] })),
      ...(shares.length > 0 ? { correctionShare: shares.map((s) => ({ itemId: s.itemId, amount: s[k] })) } : {}),
    });
    return { action: 'update' as const, entityType: 'transaction', entityId: docId, before: side('before'), after: { ...side('after'), costingTrigger: trigger } };
  }), userId, tx);
}

/**
 * Stores each linked row's sale position (source_movement_date,
 * source_txn_created_at: the sale row's movement_date and txn_created_at,
 * RB1) on the linked rows `which` selects (alias r).
 */
async function syncSalePositions(tx: Tx, tenantId: string, which: SQL) {
  await tx.execute(sql`
    UPDATE inventory_movements r SET source_movement_date = s.movement_date, source_txn_created_at = s.txn_created_at
    FROM inventory_movements s
    WHERE r.tenant_id = ${tenantId} AND r.source_transaction_id IS NOT NULL AND ${which}
      AND s.tenant_id = r.tenant_id AND s.transaction_id = r.source_transaction_id AND s.item_id = r.item_id AND s.source_transaction_id IS NULL
      AND (r.source_movement_date IS DISTINCT FROM s.movement_date OR r.source_txn_created_at IS DISTINCT FROM s.txn_created_at)`);
}

interface Changed { row: MovementRow; before: string; after: string }

/** A stored row's figures and running state as the walk reads a fixed (replayed, never rewritten) row. */
const storedFigures = (m: MovementRow): NonNullable<WalkRow['fixed']> => ({
  fig: { value: d(m.value), correction: d(m.correction), residual: d(m.residual) },
  after: { q: d(m.runningQty), v: d(m.runningValue), l: d(m.lastCost) },
});

/** A movement row as the walk reads it; `fixed`: replayed with these figures, never recomputed. */
const toWalk = (m: MovementRow, fixed: WalkRow['fixed'] | null): WalkRow => ({
  id: m.id, transactionId: m.transactionId, date: m.movementDate, kind: m.kind, quantity: d(m.quantity), valueMode: m.valueMode,
  given: m.valueMode === 'given' ? d(m.value) : null, sourceId: m.sourceTransactionId,
  fallbackCost: m.fallbackCost === null ? null : d(m.fallbackCost),
  ...(fixed ? { fixed } : {}),
});

/** A sale row whose correction_share a walk changed (audited on its document, PR-4 note 1). */
interface ShareMove { transactionId: string; itemId: string; before: string; after: string }

const cents = (m: { value: string; correction: string; residual: string }) =>
  [m.value, m.correction, m.residual].map((v) => d(v).times(100).toFixed(0)).join('/');

/**
 * Re-walks one item from `start` (P24 §2.2): seeded from the stored row just
 * before it; every row's figures and running figures rewritten in batched
 * statements (S3, S13). Returns the rows whose figures changed (or that
 * belong to the trigger) and the NEGATIVE_STOCK warning. The start is always
 * after the closing date and the inventory freeze date (lock() refuses
 * earlier documents). `asGiven` (U-311): the trigger's own rows take their
 * value as given, with no correction and no residual.
 */
async function walkItem(tx: Tx, tenantId: string, companyId: string, itemId: string, start: ReturnType<typeof pos>,
  triggerId: string, lockDate: string | null, asGiven = false): Promise<{ changed: Changed[]; shares: ShareMove[]; warning: InventoryWarning | null }> {
  const [sDate, sCreated, sTxn] = start;
  // I4: no walk starts at or before the closing date or the freeze date (the gate refused those documents).
  if (lockDate && sDate <= lockDate) throw AppError.internal('Costing: a walk would start in a closed period');
  const startCreated = new Date(sCreated).toISOString();
  const key = sql`(movement_date, txn_created_at, transaction_id)`;
  const at = sql`(${sDate}::date, ${startCreated}::timestamptz, ${sTxn}::uuid)`;
  const latest = async (cond: SQL) => (await tx.execute(sql`
    SELECT id, movement_date::text AS d, txn_created_at AS c, transaction_id::text AS t, running_qty::text AS q, running_value::text AS v, last_cost::text AS l
    FROM inventory_movements
    WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND item_id = ${itemId} AND voided = false AND ${key} < ${at} AND ${cond}
    ORDER BY ${positionDesc()} LIMIT 1`)).rows[0] as { id: string; d: string; c: Date | string; t: string; q: string; v: string; l: string } | undefined;
  const state = (r: { q: string; v: string; l: string } | undefined): WalkState => (r ? { q: d(r.q), v: d(r.v), l: d(r.l) } : { ...ZERO_STATE });
  const seedRow = await latest(sql`TRUE`);
  const seed = state(seedRow);
  // S5: a walk that starts while on hand is below 0 replays (never rewrites) the rows since on hand was last 0 or more,
  // so the short-units queue and the sales sold short are rebuilt; that row is the walk's real seed.
  let walkSeed = seed;
  let prefix: MovementRow[] = [];
  if (seedRow && seed.q.lessThan(0)) {
    const calm = await latest(sql`running_qty >= 0`);
    walkSeed = state(calm);
    const from = calm ? sql`${key} >= (${calm.d}::date, ${new Date(calm.c).toISOString()}::timestamptz, ${calm.t}::uuid)` : sql`TRUE`;
    const before = await tx.select().from(inventoryMovements)
      .where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.companyId, companyId), eq(inventoryMovements.itemId, itemId),
        eq(inventoryMovements.voided, false), sql`${key} < ${at}`, from))
      .orderBy(positionAsc());
    prefix = calm ? before.slice(before.findIndex((m) => m.id === calm.id) + 1) : before;
  }
  const rows = await tx.select().from(inventoryMovements)
    .where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.companyId, companyId), eq(inventoryMovements.itemId, itemId),
      eq(inventoryMovements.voided, false), sql`${key} >= ${at}`))
    .orderBy(positionAsc());
  const all = [...prefix, ...rows];
  const walkRows: WalkRow[] = [...prefix.map((m) => toWalk(m, storedFigures(m))),
    ...rows.map((m) => (asGiven && m.transactionId === triggerId && m.valueMode === 'given' ? { ...toWalk(m, null), asGiven: true } : toWalk(m, null)))];
  // Linked returns (Q-P24e) whose sale sits before the rows walked: the sale's stored relief plus its stored
  // correction_share (S5), its quantity, and what its other returns (all before the walk) already took back.
  const walked = new Set(all.map((m) => m.id));
  const inWalk = new Set(all.filter((m) => m.kind === 'sale').map((m) => m.transactionId));
  const outside = [...new Set(all.filter((m) => m.valueMode === 'linked' && m.sourceTransactionId && !inWalk.has(m.sourceTransactionId))
    .map((m) => m.sourceTransactionId!))];
  const links = new Map<string, SaleLink>();
  for (const saleId of outside) {
    const [sale] = await tx.select().from(inventoryMovements).where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.transactionId, saleId),
      eq(inventoryMovements.itemId, itemId), sql`${inventoryMovements.sourceTransactionId} IS NULL`, eq(inventoryMovements.voided, false))).limit(1);
    if (!sale) throw AppError.internal('Costing: a linked return without its sale');
    const back = (await tx.select({ id: inventoryMovements.id, quantity: inventoryMovements.quantity, value: inventoryMovements.value }).from(inventoryMovements)
      .where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.sourceTransactionId, saleId), eq(inventoryMovements.itemId, itemId),
        eq(inventoryMovements.voided, false)))).filter((m) => !walked.has(m.id));
    links.set(saleId, {
      r: d(sale.value).negated().plus(d(sale.correctionShare)), s: d(sale.quantity).negated(),
      n: back.reduce((acc, m) => acc.plus(d(m.quantity)), new Decimal(0)), b: back.reduce((acc, m) => acc.plus(d(m.value)), new Decimal(0)),
    });
  }
  const full = walk(walkSeed, walkRows, links);
  const own = full.rows.slice(prefix.length);
  // Q-P24s: a value-only adjustment of the posting itself needs stock on hand at its date (400 INVENTORY_NO_STOCK).
  // Only the trigger is checked: later walks carry rows that were accepted when they were posted.
  rows.forEach((m, i) => {
    if (m.transactionId !== triggerId || m.kind !== 'adjust_value' || asGiven) return;
    const before = i === 0 ? seed : own[i - 1]!.after;
    if (!before.q.greaterThan(0)) {
      throw AppError.badRequest('A value-only adjustment needs the item in stock on its date. Adjust the quantity too, or date it when there is stock.',
        'INVENTORY_NO_STOCK', { itemId, date: m.movementDate, onHand: before.q.toFixed(4) });
    }
  });
  const share = (m: MovementRow) => (m.kind === 'sale' && m.sourceTransactionId === null ? full.shares.get(m.transactionId) ?? d(m.correctionShare) : d(0));
  const changed: Changed[] = [];
  const cols = newCols();
  rows.forEach((m, i) => {
    const r = own[i]!;
    const a = r.after;
    if (a.q.abs().greaterThanOrEqualTo(QTY_LIMIT) || a.v.abs().greaterThanOrEqualTo(MONEY_LIMIT)) {
      throw AppError.badRequest('The quantity on hand or the inventory value would be too large', 'VALIDATION_ERROR', { itemId });
    }
    const c = pushRow(cols, m, r, share(m));
    if (c.differs || m.transactionId === triggerId) changed.push(c.changed);
  });
  await writeRows(tx, tenantId, cols);
  // S5: sales before the start whose short units a walked row cured: their correction_share only (their figures never change here).
  const moved = prefix.filter((m) => m.kind === 'sale' && !share(m).equals(d(m.correctionShare)));
  for (let i = 0; i < moved.length; i += BULK) {
    const part = moved.slice(i, i + BULK);
    await tx.execute(sql`
      UPDATE inventory_movements m SET correction_share = v.s, updated_at = now()
      FROM unnest(${pgArray(part.map((m) => m.id))}::uuid[], ${pgArray(part.map((m) => share(m).toFixed(4)))}::numeric[]) AS v(id, s)
      WHERE m.id = v.id AND m.tenant_id = ${tenantId}`);
  }
  const shares = [...prefix, ...rows].filter((m) => m.kind === 'sale' && !share(m).equals(d(m.correctionShare)))
    .map((m) => ({ transactionId: m.transactionId, itemId, before: d(m.correctionShare).toFixed(2), after: share(m).toFixed(2) }));
  return { changed, shares, warning: negativeWarning(itemId, rows, own, triggerId) };
}

type Cols = Record<'id' | 'value' | 'correction' | 'residual' | 'q' | 'v' | 'l' | 's', string[]>;
const newCols = (): Cols => ({ id: [], value: [], correction: [], residual: [], q: [], v: [], l: [], s: [] });

/** Queues one walked row's figures, running state and correction_share for writeRows; whether its figures changed. */
function pushRow(cols: Cols, m: MovementRow, r: { fig: { value: Dec; correction: Dec; residual: Dec }; after: WalkState }, share: Dec): { differs: boolean; changed: Changed } {
  const f = r.fig;
  const a = r.after;
  const next = { value: f.value.toFixed(4), correction: f.correction.toFixed(4), residual: f.residual.toFixed(4) };
  const differs = !d(m.value).equals(f.value) || !d(m.correction).equals(f.correction) || !d(m.residual).equals(f.residual);
  cols.id.push(m.id); cols.value.push(next.value); cols.correction.push(next.correction); cols.residual.push(next.residual);
  cols.q.push(a.q.toFixed(4)); cols.v.push(a.v.toFixed(4)); cols.l.push(a.l.toFixed(6)); cols.s.push(share.toFixed(4));
  return { differs, changed: { row: { ...m, ...next }, before: cents(m), after: cents(next) } };
}

/** Batched (S13): one UPDATE ... FROM unnest(arrays) per 5,000 rows, eight array parameters each. */
async function writeRows(tx: Tx, tenantId: string, cols: Cols) {
  for (let i = 0; i < cols.id.length; i += BULK) {
    const part = (xs: string[]) => pgArray(xs.slice(i, i + BULK));
    await tx.execute(sql`
      UPDATE inventory_movements m SET value = v.value, correction = v.correction, residual = v.residual, running_qty = v.q,
        running_value = v.v, last_cost = v.l, correction_share = v.s, updated_at = now()
      FROM unnest(${part(cols.id)}::uuid[], ${part(cols.value)}::numeric[], ${part(cols.correction)}::numeric[], ${part(cols.residual)}::numeric[],
        ${part(cols.q)}::numeric[], ${part(cols.v)}::numeric[], ${part(cols.l)}::numeric[], ${part(cols.s)}::numeric[]) AS v(id, value, correction, residual, q, v, l, s)
      WHERE m.id = v.id AND m.tenant_id = ${tenantId}`);
  }
}

/**
 * NEGATIVE_STOCK of one walk (U-158, PR-4 S1), at most one per item: the
 * first walked row that
 * - is the posting's own outflow and leaves on hand below 0 (a new or edited
 *   sale while stock is already below 0 warns each time). The posting's own
 *   other rows (its inflows) never warn (RS1: a new row's stored on hand is
 *   only the column default);
 * - or is an earlier posting's row whose new on hand is below 0 where its
 *   stored on hand (before this posting) was 0 or more (a void, delete or
 *   edit of a receipt that cured negative stock warns on the first later row
 *   it takes below 0);
 * - or is an earlier value-only adjustment that had stock (stored on hand
 *   above 0) and now sits at on hand 0 or below (a new one is 400
 *   INVENTORY_NO_STOCK).
 */
function negativeWarning(itemId: string, rows: readonly MovementRow[], walked: readonly { after: WalkState }[], triggerId: string): InventoryWarning | null {
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i]!;
    const q = walked[i]!.after.q;
    const warn = (): InventoryWarning => ({ code: 'NEGATIVE_STOCK', itemId, date: m.movementDate, onHand: q.toFixed(4) });
    if (m.transactionId === triggerId) {
      if (d(m.quantity).lessThan(0) && q.lessThan(0)) return warn();
      continue;
    }
    const stored = d(m.runningQty);
    if (q.lessThan(0) && stored.greaterThanOrEqualTo(0)) return warn();
    if (m.kind === 'adjust_value' && !q.greaterThan(0) && stored.greaterThan(0)) return warn();
  }
  return null;
}

/**
 * Re-walks every item of a company from its first row (PR-4 RB1), in the
 * caller's transaction; after a tenant import (ids are new, so documents that
 * share a date and created_at may now sort the other way) and for any repair.
 * Every linked row first gets its sale's position (an archive made before
 * 0261 carries none). Rows on or before the closing date or the inventory
 * freeze date (U-311) keep their figures (closed periods and imported
 * opening stock are never restated); only their running figures follow the
 * order, rebuilt from those figures, and their sales' correction_share is
 * rebuilt by replaying them. Every later row is walked as a posting would;
 * the derived lines of documents whose figures changed are rewritten with one
 * balance delta per account and an audit row per document (trigger
 * `reason`). The caller holds the company exclusively (the import's tenant
 * lock); no costing lock is taken. Returns the documents whose figures or
 * correction_share changed.
 */
export async function rewalkCompany(tx: Tx, tenantId: string, companyId: string, reason: string, userId?: string): Promise<{ items: number; changedDocuments: number }> {
  await syncSalePositions(tx, tenantId, sql`r.company_id = ${companyId}`);
  const co = (await tx.execute(sql`SELECT lock_date::text AS lock_date, inventory_frozen_through::text AS frozen
    FROM companies WHERE tenant_id = ${tenantId} AND id = ${companyId}`)).rows[0] as { lock_date: string | null; frozen: string | null } | undefined;
  // U-311: rows on or before the inventory freeze date keep their figures too (imported opening stock is never re-priced).
  const lockDate = fixedThrough(co?.lock_date ? String(co.lock_date).slice(0, 10) : null, co?.frozen ? String(co.frozen).slice(0, 10) : null);
  const itemIds = ((await tx.execute(sql`SELECT DISTINCT item_id::text AS id FROM inventory_movements
    WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND voided = false ORDER BY 1`)).rows as Array<{ id: string }>).map((r) => r.id);
  const changedDocs = new Map<string, { itemId: string; before: string; after: string }[]>();
  const shareDocs = new Map<string, ShareMove[]>();
  const reconcile: MovementRow[] = [];
  for (const itemId of itemIds) {
    const all = await tx.select().from(inventoryMovements)
      .where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.companyId, companyId), eq(inventoryMovements.itemId, itemId),
        eq(inventoryMovements.voided, false)))
      .orderBy(positionAsc());
    let s: WalkState = { ...ZERO_STATE };
    const walkRows = all.map((m) => {
      if (!lockDate || m.movementDate > lockDate) return toWalk(m, null);
      const fig = storedFigures(m).fig;
      const q = s.q.plus(d(m.quantity));
      const v = s.v.plus(fig.value).plus(fig.correction).plus(fig.residual);
      s = { q, v, l: q.greaterThan(0) && v.greaterThan(0) ? round6(v.dividedBy(q)) : s.l };
      return toWalk(m, { fig, after: s });
    });
    // Every sale is registered from its stored row first, so a return that now sorts before its sale (a created_at tie) still has one.
    const links = new Map<string, SaleLink>(all.filter((m) => m.kind === 'sale' && m.sourceTransactionId === null).map((m) =>
      [m.transactionId, { r: d(m.value).negated().plus(d(m.correctionShare)), s: d(m.quantity).negated(), n: new Decimal(0), b: new Decimal(0) }]));
    const full = walk(ZERO_STATE, walkRows, links);
    const cols = newCols();
    all.forEach((m, i) => {
      const r = full.rows[i]!;
      const share = m.kind === 'sale' && m.sourceTransactionId === null ? full.shares.get(m.transactionId) ?? d(m.correctionShare) : d(0);
      const same = d(m.runningQty).equals(r.after.q) && d(m.runningValue).equals(r.after.v) && d(m.lastCost).equals(r.after.l)
        && d(m.correctionShare).equals(share);
      const c = pushRow(cols, m, r, share);
      if (c.differs) {
        reconcile.push(c.changed.row);
        changedDocs.set(m.transactionId, [...(changedDocs.get(m.transactionId) ?? []), { itemId, before: c.changed.before, after: c.changed.after }]);
      }
      if (!share.equals(d(m.correctionShare))) {
        shareDocs.set(m.transactionId, [...(shareDocs.get(m.transactionId) ?? []),
          { transactionId: m.transactionId, itemId, before: d(m.correctionShare).toFixed(2), after: share.toFixed(2) }]);
      }
      if (same && !c.differs) for (const k of Object.keys(cols) as Array<keyof Cols>) cols[k].pop();
    });
    await writeRows(tx, tenantId, cols);
  }
  const deltas = new Map<string, Dec>();
  await reconcileLines(tx, tenantId, reconcile, new Map(), deltas);
  const { applyAccountDeltas } = await import('./ledger.service.js');
  await applyAccountDeltas(tx, tenantId, deltas);
  await auditCostChanges(tx, tenantId, changedDocs, shareDocs, reason, userId);
  await backstop(tx, tenantId, [...changedDocs.keys()]);
  return { items: itemIds.length, changedDocuments: new Set([...changedDocs.keys(), ...shareDocs.keys()]).size };
}

interface LineSpec { role: DerivedLineRole; accountId: string; debit: string; credit: string }

/** Desired derived lines of a movement (signs: asset effect; the counter line mirrors it). */
function desiredLines(m: MovementRow, part: PartRow, counterAccountId: string, existingCounter: Map<string, string>): LineSpec[] {
  const out: LineSpec[] = [];
  const asset = part.assetAccountId!;
  const pair = (role: DerivedLineRole, counterRole: DerivedLineRole, effect: Dec, counter: string) => {
    if (effect.isZero()) return;
    const amt = effect.abs().toFixed(4);
    const assetDebit = effect.greaterThan(0);
    out.push({ role, accountId: asset, debit: assetDebit ? amt : '0', credit: assetDebit ? '0' : amt });
    // A stored derived line keeps its account (N7): a COGS account change applies to new lines only.
    const acct = existingCounter.get(counterRole) ?? counter;
    out.push({ role: counterRole, accountId: acct, debit: assetDebit ? '0' : amt, credit: assetDebit ? amt : '0' });
  };
  const cogs = part.cogsAccountId!;
  // A sale's relief, a return's value back in (linked or at average), a quantity-only adjustment.
  if (m.valueMode !== 'given') pair('inventory_relief', 'cogs', d(m.value), counterAccountId || cogs);
  pair('cost_correction', 'cost_correction', d(m.correction), cogs);
  pair('cost_residual', 'cost_residual', d(m.residual), cogs);
  return out;
}

/** Rows per batched statement (S13): ids per DELETE / SELECT and rows per INSERT; BULK rows per UPDATE ... FROM unnest(arrays). */
const BATCH = 1000;
const BULK = 5000;
/** A Postgres array literal of uuids or decimal strings (no quoting needed), passed as one parameter. */
const pgArray = (xs: readonly string[]) => `{${xs.join(',')}}`;
function chunks<T>(xs: readonly T[], n = BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** The line with the lowest line_order (then id), or undefined. */
function firstByOrder<T extends { lineOrder: number | null; id: string }>(lines: readonly T[]): T | undefined {
  return [...lines].sort((a, b) => ((a.lineOrder ?? 0) - (b.lineOrder ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
}

/**
 * Rewrites the derived lines of `movements` (S13: set-based, a constant
 * number of statements per 1,000 movements): the documents and their lines
 * are read in batches; a movement whose derived lines already match is
 * skipped; one whose lines keep their roles and accounts gets its amounts
 * updated in place; any other has its derived lines replaced. Balance deltas
 * collect in `deltas`. Movements of the same document are handled in the
 * given order, so new lines take line orders after the document's last.
 */
async function reconcileLines(tx: Tx, tenantId: string, movements: readonly MovementRow[], parts: Map<string, PartRow>, deltas: Map<string, Dec>) {
  const live = movements.filter((m) => !m.voided);
  if (live.length === 0) return;
  const missing = [...new Set(live.map((m) => m.itemId))].filter((id) => !parts.has(id));
  if (missing.length > 0) for (const [id, p] of await partsOf(tx, tenantId, missing)) parts.set(id, p);
  const txnIds = [...new Set(live.map((m) => m.transactionId))];
  const docs = new Map<string, { status: string; companyId: string | null; txnType: string }>();
  const linesOf = new Map<string, Array<typeof journalLines.$inferSelect>>();
  for (const ids of chunks(txnIds)) {
    const ds = await tx.select({ id: transactions.id, status: transactions.status, companyId: transactions.companyId, txnType: transactions.txnType })
      .from(transactions).where(and(eq(transactions.tenantId, tenantId), inArray(transactions.id, ids)));
    for (const doc of ds) docs.set(doc.id, doc);
    const ls = await tx.select().from(journalLines)
      .where(and(eq(journalLines.tenantId, tenantId), inArray(journalLines.transactionId, ids), eq(journalLines.isVoidReversal, false)));
    for (const l of ls) {
      const list = linesOf.get(l.transactionId) ?? [];
      list.push(l);
      linesOf.set(l.transactionId, list);
    }
  }
  const add = (accountId: string, v: Dec) => deltas.set(accountId, (deltas.get(accountId) ?? new Decimal(0)).plus(v));
  const key = (l: { role?: string | null; lineRole?: string | null; accountId: string; debit: string; credit: string }) =>
    `${l.role ?? l.lineRole}|${l.accountId}|${d(l.debit).toFixed(4)}|${d(l.credit).toFixed(4)}`;
  const slot = (l: { role?: string | null; lineRole?: string | null; accountId: string }) => `${l.role ?? l.lineRole}|${l.accountId}`;
  const nextOrder = new Map<string, number>();
  const toDelete: string[] = [];
  const toInsert: Array<typeof journalLines.$inferInsert> = [];
  const toUpdate: Array<{ id: string; debit: string; credit: string }> = [];
  for (const m of live) {
    const doc = docs.get(m.transactionId);
    if (!doc || doc.status !== 'posted') continue;
    const part = parts.get(m.itemId);
    if (!part) throw AppError.internal('Costing: movement of an item that is not an inventory part');
    const all = linesOf.get(m.transactionId) ?? [];
    const existing = all.filter((l) => isDerivedRole(l.lineRole) && l.inventoryMovementId === m.id);
    // One movement covers every line of the same part (specsFor): its item line is the one with the lowest
    // line_order, so a re-walk never flips a derived line's tag (U-342, P47 RS5; dimension-edit.service uses the same rule).
    const itemLine = firstByOrder(all.filter((l) => l.inventoryMovementId === m.id && !isDerivedRole(l.lineRole)))
      ?? firstByOrder(all.filter((l) => l.itemId === m.itemId && !isDerivedRole(l.lineRole)));
    // An adjustment's quantity-only line names the adjustment account; everything else counters on the item's COGS account.
    const counter = ADJUST_TYPES.has(doc.txnType) && itemLine && itemLine.accountId !== part.assetAccountId ? itemLine.accountId : part.cogsAccountId!;
    const existingCounter = new Map<string, string>();
    for (const l of existing) if (l.accountId !== part.assetAccountId) existingCounter.set(l.lineRole!, l.accountId);
    const want = desiredLines(m, part, counter, existingCounter);
    if (existing.map((l) => key(l)).sort().join(';') === want.map((l) => key(l)).sort().join(';')) continue;
    // Same roles on the same accounts, one line each: new amounts in place.
    const bySlot = new Map(existing.map((l) => [slot(l), l]));
    if (bySlot.size === existing.length && want.length === existing.length && want.every((l) => bySlot.has(slot(l)))) {
      for (const l of want) {
        const old = bySlot.get(slot(l))!;
        if (key(old) === key(l)) continue;
        toUpdate.push({ id: old.id, debit: l.debit, credit: l.credit });
        add(l.accountId, d(l.debit).minus(d(l.credit)).minus(d(old.debit).minus(d(old.credit))));
      }
      continue;
    }
    for (const l of existing) {
      toDelete.push(l.id);
      add(l.accountId, d(l.credit).minus(d(l.debit)));
    }
    if (want.length > 0) {
      const maxOrder = nextOrder.get(m.transactionId) ?? all.reduce((mx, l) => Math.max(mx, l.lineOrder ?? 0), 0);
      want.forEach((l, i) => toInsert.push({
        tenantId, companyId: doc.companyId, transactionId: m.transactionId, accountId: l.accountId, debit: l.debit, credit: l.credit,
        lineRole: l.role, inventoryMovementId: m.id, tagId: itemLine?.tagId ?? null,
        // projects-v1: the item line's project, by the same lowest-line_order rule as the tag.
        projectId: itemLine?.projectId ?? null, lineOrder: maxOrder + 1 + i,
      }));
      nextOrder.set(m.transactionId, maxOrder + want.length);
      for (const l of want) add(l.accountId, d(l.debit).minus(d(l.credit)));
    }
  }
  // Whole cents (U-303): the walk rounds every figure to the cent, so a
  // sub-cent derived line is an engine fault; refused like any posting.
  for (const r of [...toInsert, ...toUpdate]) {
    for (const [side, v] of [['debit', r.debit], ['credit', r.credit]] as const) {
      if (hasSubCent(v)) {
        throw AppError.badRequest(`inventoryLines.${side}: ${AMOUNT_SUBCENT_MESSAGE}`, AMOUNT_SUBCENT, { field: `inventoryLines.${side}` });
      }
    }
  }
  // Derived costing lines are maintained by the engine: they move no record stamp (U-291).
  await quietStamps(tx, async () => {
  for (const ids of chunks(toDelete)) {
    await tx.delete(journalLines).where(and(eq(journalLines.tenantId, tenantId), inArray(journalLines.id, ids)));
  }
  for (const rows of chunks(toInsert)) await tx.insert(journalLines).values(rows);
  for (const rows of chunks(toUpdate, BULK)) {
    await tx.execute(sql`
      UPDATE journal_lines jl SET debit = v.debit, credit = v.credit
      FROM unnest(${pgArray(rows.map((r) => r.id))}::uuid[], ${pgArray(rows.map((r) => r.debit))}::numeric[],
        ${pgArray(rows.map((r) => r.credit))}::numeric[]) AS v(id, debit, credit)
      WHERE jl.id = v.id AND jl.tenant_id = ${tenantId}`);
  }
  });
}

/**
 * B4 backstop before commit: for every touched posted document with
 * movements, the lines on inventory asset accounts add up to its movements'
 * written figures. Anything else is a bug: 500, everything rolls back.
 */
async function backstop(tx: Tx, tenantId: string, allIds: string[]) {
  for (const txnIds of chunks(allIds)) await backstopBatch(tx, tenantId, txnIds);
}

async function backstopBatch(tx: Tx, tenantId: string, txnIds: string[]) {
  if (txnIds.length === 0) return;
  const r = await tx.execute(sql`
    WITH mv AS (
      SELECT m.transaction_id, SUM(m.value + m.correction + m.residual) AS v
      FROM inventory_movements m
      WHERE m.tenant_id = ${tenantId} AND m.voided = false AND m.transaction_id IN (${sql.join(txnIds.map((i) => sql`${i}::uuid`), sql`, `)})
      GROUP BY m.transaction_id
    ), gl AS (
      SELECT jl.transaction_id, SUM(jl.debit - jl.credit) AS v
      FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
      WHERE jl.tenant_id = ${tenantId} AND jl.is_void_reversal = false AND jl.transaction_id IN (${sql.join(txnIds.map((i) => sql`${i}::uuid`), sql`, `)})
        AND (a.system_tag = ${INVENTORY_ASSET_TAG} OR EXISTS (
          SELECT 1 FROM items i WHERE i.tenant_id = a.tenant_id AND i.item_type = 'inventory_part' AND i.asset_account_id = a.id))
      GROUP BY jl.transaction_id
    )
    SELECT t.id FROM transactions t
    LEFT JOIN mv ON mv.transaction_id = t.id LEFT JOIN gl ON gl.transaction_id = t.id
    WHERE t.tenant_id = ${tenantId} AND t.id IN (${sql.join(txnIds.map((i) => sql`${i}::uuid`), sql`, `)}) AND t.status = 'posted'
      AND mv.transaction_id IS NOT NULL AND COALESCE(mv.v, 0) <> COALESCE(gl.v, 0)`);
  if (r.rows.length > 0) throw AppError.internal('Costing: inventory lines and stock movements disagree');
}

/** The lines of a document as a reader returns them (B3): derived lines out of `lines`, into `inventoryLines`. */
export function splitDerived<L extends { lineRole?: string | null; accountId: string; debit: string | null; credit: string | null; inventoryMovementId?: string | null }>(lines: L[]) {
  const kept: L[] = [];
  const inventoryLines: Array<{ role: string; accountId: string; amount: string; movementId: string | null }> = [];
  for (const l of lines) {
    if (isDerivedRole(l.lineRole)) {
      inventoryLines.push({ role: l.lineRole!, accountId: l.accountId, amount: d(l.debit).minus(d(l.credit)).toFixed(2), movementId: l.inventoryMovementId ?? null });
    } else kept.push(l);
  }
  return { lines: kept, inventoryLines };
}


/**
 * Whether a bulk account move would touch inventory (Q-P24q): the document
 * has stock movements, a line names an inventory part or carries a costing
 * role (cogs, inventory_relief: an imported document's QuickBooks pair, which
 * has no movement, P35.1 review E-B1), or one of the accounts is an inventory
 * asset account.
 */
export async function touchesInventory(tx: Tx, tenantId: string, txnId: string, accountIds: ReadonlyArray<string | undefined>): Promise<boolean> {
  if ((await movementItemIds(tx, tenantId, txnId)).length > 0) return true;
  const part = await tx.execute(sql`
    SELECT 1 FROM journal_lines jl LEFT JOIN items i ON i.id = jl.item_id AND i.tenant_id = jl.tenant_id
    WHERE jl.tenant_id = ${tenantId} AND jl.transaction_id = ${txnId} AND jl.is_void_reversal = false
      AND (i.item_type = 'inventory_part' OR jl.line_role IN ('cogs', 'inventory_relief'))
    LIMIT 1`);
  if (part.rows.length > 0) return true;
  return (await inventoryAssetAccounts(tx, tenantId, accountIds.filter((a): a is string => !!a))).size > 0;
}

/** OpenAPI note for every posting route that takes inventory part lines (inventory-costing-v1). */
export const INVENTORY_ROUTE_NOTE = 'Inventory parts (inventory-costing-v1): bills, checks and card charges (expense) buy them at the line amount, '
  + 'vendor credits return them at the line amount, invoices, sales receipts and cash sales sell them at average cost, credit memos take them back '
  + '(a line with returnOf {transactionId} of an invoice or sales receipt that sold the item: at that sale\'s cost; without it at the current average). '
  + 'A part line needs a quantity above 0; on a purchase document it posts to the part\'s inventory asset account (400 VALIDATION_ERROR otherwise); '
  + 'a line on an inventory asset account without a part is 400 INVENTORY_ACCOUNT_DIRECT outside journal entries; a client-sent lineRole cogs | '
  + 'inventory_relief | cost_correction | cost_residual is 400 VALIDATION_ERROR; parts on any other document type are 400 INVENTORY_DOCUMENT_UNSUPPORTED; '
  + 'parts on a new or edited document while the company has inventory turned off are 400 INVENTORY_OFF, an edit of an older document with parts '
  + 'that changes only its memo or another field included (void and delete stay allowed; turn inventory back on to edit it); '
  + 'returnOf off a credit memo, or naming a document that is not a posted sale of the item, is 400 VALIDATION_ERROR; returnOf naming a sale from '
  + 'imported books (imports-historical-v1: it sold the item on its lines but moved no stock) is 409 INVENTORY_RETURN_IMPORTED {lineIndex, '
  + 'transactionId}: enter the return without returnOf; bulk recategorize of a document with a part line or a cogs/inventory_relief line is 409 '
  + 'INVENTORY_DOCUMENT; a return dated before its sale '
  + 'is 400 RETURN_BEFORE_SALE; returning more than the sale sold (all its linked returns together) is 400 RETURN_EXCEEDS_SALE; voiding or deleting '
  + 'a sale with live linked returns, taking the item off it, selling fewer units than were returned or dating it after a return is 409 '
  + 'SALE_HAS_RETURNS; a document with parts dated on or before the closing date (old or new date) is 409 INVENTORY_PERIOD_CLOSED, closingPassword '
  + 'or not; on or before the company\'s inventory freeze date (old or new date, imports-inventory-freeze-v1) 409 INVENTORY_FROZEN_BEFORE {date}, also any edit of an imported document with parts dated on or before it; 409 RETRY after a deadlock or lock timeout (the posting rolled back: resend it under the same Idempotency-Key); editing a document '
  + 'with parts that is part of a completed bank reconciliation is 409 INVENTORY_DOCUMENT. Derived costing lines come back as inventoryLines '
  + '[{role, accountId, amount (debit positive), movementId}], never in lines. NEGATIVE_STOCK is allowed: the reply\'s warnings[] carries '
  + '{code: NEGATIVE_STOCK, itemId, date, onHand}, at most one per item, for the first row the posting changes that is its own outflow ending below 0 '
  + '(each sale while stock is already below 0 warns again; its own inflows never warn), or an earlier row whose on hand is below 0 and was 0 or more '
  + 'before it, or an earlier value-only adjustment that had stock and now sits at on hand 0 or below (create, edit, void, delete). '
  + UNIT_LINE_NOTE;

/**
 * NEGATIVE_STOCK for a preview (U-158): what posting `doc` would warn,
 * computed from the stored stock ledger in memory, with nothing written. The
 * document's movement (quantities only) is placed at its position (an
 * edited document keeps its created_at) and each item's running quantity is
 * replayed from its first affected position.
 */
export async function previewInventoryWarnings(executor: DbOrTx, tenantId: string, companyId: string | null | undefined,
  doc: { txnType: string; txnDate: string; editingId?: string | null; lines: ReadonlyArray<{ itemId?: string | null; quantity?: string | null; unitId?: string | null; baseQuantity?: string | null }> }): Promise<InventoryWarning[]> {
  if (!STOCK_TYPES.has(doc.txnType) || ADJUST_TYPES.has(doc.txnType)) return [];
  // Lines naming a unit (U-161) count in base units.
  const lines = doc.lines.some((l) => !!l.unitId) ? await resolveLineUnits(executor, tenantId, doc.lines.map((l) => ({ ...l }))) : doc.lines;
  const parts = await partsOf(executor, tenantId, lines.map((l) => l.itemId));
  if (parts.size === 0 && !doc.editingId) return [];
  const sign = SALE_TYPES.has(doc.txnType) || VENDOR_RETURN_TYPES.has(doc.txnType) ? -1 : 1;
  const qtyByItem = new Map<string, Dec>();
  for (const l of lines) {
    if (!l.itemId || !parts.has(l.itemId)) continue;
    let q: Dec;
    try { q = baseQuantity(l); } catch { continue; }
    qtyByItem.set(l.itemId, (qtyByItem.get(l.itemId) ?? new Decimal(0)).plus(q.times(sign)));
  }
  const co = companyId ? companyId : ((await executor.execute(sql`SELECT id FROM companies WHERE tenant_id = ${tenantId} ORDER BY created_at, id LIMIT 1`)).rows[0] as { id: string } | undefined)?.id;
  if (!co) return [];
  // U-311: nothing moves stock on or before the freeze date (an imported document's parts included), so nothing to warn.
  const frozen = (await executor.execute(sql`SELECT 1 FROM companies WHERE tenant_id = ${tenantId} AND id = ${co}
    AND inventory_frozen_through >= ${doc.txnDate}::date`)).rows.length > 0;
  if (frozen) return [];
  let createdAt = new Date();
  const oldByItem = new Map<string, { date: string; created: Date }>();
  const selfId = doc.editingId ?? 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  if (doc.editingId) {
    const [t] = await executor.select({ createdAt: transactions.createdAt }).from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, doc.editingId))).limit(1);
    if (t?.createdAt) createdAt = t.createdAt;
    const olds = await executor.select().from(inventoryMovements).where(and(eq(inventoryMovements.tenantId, tenantId),
      eq(inventoryMovements.transactionId, doc.editingId), eq(inventoryMovements.voided, false)));
    for (const m of olds) {
      oldByItem.set(m.itemId, { date: m.movementDate, created: m.txnCreatedAt });
      if (!qtyByItem.has(m.itemId)) qtyByItem.set(m.itemId, new Decimal(0));
    }
  }
  const out: InventoryWarning[] = [];
  for (const [itemId, qty] of [...qtyByItem].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const rows = (await executor.select({ transactionId: inventoryMovements.transactionId, date: inventoryMovements.movementDate,
      created: inventoryMovements.txnCreatedAt, quantity: inventoryMovements.quantity, stored: inventoryMovements.runningQty, kind: inventoryMovements.kind }).from(inventoryMovements)
      .where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.companyId, co), eq(inventoryMovements.itemId, itemId),
        eq(inventoryMovements.voided, false)))
      .orderBy(positionAsc()))
      .filter((r) => r.transactionId !== doc.editingId);
    const mine = { transactionId: selfId, date: doc.txnDate, created: createdAt, quantity: qty.toFixed(4), stored: '0', kind: 'receipt' as const };
    const before = (r: { date: string; created: Date; transactionId: string }) => cmpPos(pos({ movementDate: r.date, txnCreatedAt: r.created, transactionId: r.transactionId }),
      pos({ movementDate: mine.date, txnCreatedAt: mine.created, transactionId: mine.transactionId })) < 0;
    const at = rows.findIndex((r) => !before(r));
    const merged = [...rows.slice(0, at < 0 ? rows.length : at), mine, ...(at < 0 ? [] : rows.slice(at))];
    const old = oldByItem.get(itemId);
    const start = old ? cmpPos(pos({ movementDate: old.date, txnCreatedAt: old.created, transactionId: selfId }), pos({ movementDate: mine.date, txnCreatedAt: mine.created, transactionId: selfId })) < 0
      ? { date: old.date, created: old.created } : { date: mine.date, created: mine.created } : { date: mine.date, created: mine.created };
    let q = new Decimal(0);
    for (const r of merged) {
      q = q.plus(d(r.quantity));
      const inWindow = cmpPos(pos({ movementDate: r.date, txnCreatedAt: r.created, transactionId: r.transactionId }),
        pos({ movementDate: start.date, txnCreatedAt: start.created, transactionId: selfId })) >= 0 || r === mine;
      // PR-4 S1 (as the walk, negativeWarning): the document's own outflow ending below 0 warns every time (its inflow never);
      // a later row warns when it newly goes below 0, a value-only adjustment when it had stock and no longer has.
      const fresh = r === mine ? d(r.quantity).lessThan(0) && q.lessThan(0)
        : (d(r.stored).greaterThanOrEqualTo(0) && q.lessThan(0)) || (r.kind === 'adjust_value' && d(r.stored).greaterThan(0) && !q.greaterThan(0));
      if (inWindow && fresh) {
        out.push({ code: 'NEGATIVE_STOCK', itemId, date: r.date, onHand: q.toFixed(4) });
        break;
      }
    }
  }
  return out;
}

/** OpenAPI note for the invoice, credit memo and sales receipt previews (U-158). */
export const INVENTORY_PREVIEW_NOTE = 'warnings[] (inventory-costing-v1): {code: NEGATIVE_STOCK, itemId, date, onHand} when posting this body would take an item on hand below 0: per item, the body\'s own outflow ending below 0 (each sale while stock is already below 0; its own inflows never warn), or the first later row that was 0 or more and would go below 0, or a later value-only adjustment that had stock and would sit at 0 or below (PR-4 S1), computed from the stock ledger with nothing written; posting is still allowed.';
