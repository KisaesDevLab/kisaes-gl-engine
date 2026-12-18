// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Credit memos (U-138, credit-memo-edit-v1) and sales receipts (U-143,
 * sales-receipt-lines-v1) on the invoice line model: the same line
 * resolution, price level and computeInvoice as an invoice (so preview =
 * post), one rate per document (P20 basic tax), whole cents.
 *
 *   Credit memo: Dr each income line, Dr Sales Tax Payable the tax, Cr A/R
 *   the total; stores subtotal and tax_amount; total <= 0.00 is 400
 *   CREDIT_MEMO_TOTAL_NOT_POSITIVE (Q-P22r); applications at save are
 *   written in the same database transaction (applied_date NULL, Q-P22b).
 *   Sales receipt: Dr the deposit account (default Payments Clearing) the
 *   total, Cr income, Cr Sales Tax Payable; a total below 0.00 needs a bank
 *   account (400 NEGATIVE_RECEIPT_NEEDS_BANK).
 *
 * The old POST /transactions paths are unchanged.
 */

import { exemptionWarnings } from './tax-exemptions.service.js';
import { and, eq, sql } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
import type { CreditMemoInput, CreditMemoPreviewInput, SalesReceiptInput, SalesReceiptPreviewInput } from '@kis-books/shared';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import { accounts, contacts, transactions } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import * as ledger from './ledger.service.js';
import * as documentNumbers from './document-number.service.js';
import * as formsPrint from './forms-print.service.js';
import * as invoiceTemplates from './invoice-template.service.js';
import { claimIdempotency } from './idempotency.service.js';
import { auditLog } from '../middleware/audit.js';
import { computeSalesDocument, salesDocumentJournal, salesDocumentPreviewLines, writeSalesDocumentTags, previewSalesTax } from './invoice.service.js';
import * as salesTaxSvc from './sales-tax.service.js';
import { getBalances } from './contacts.service.js';
import { liveDepositsForSource } from './deposit-links.service.js';
import { listSendHistory } from './document-send.service.js';
import * as costing from './inventory-costing.service.js';
import * as historicalEdit from './imports/historical-edit.js';

/** A form's send history (U-126), as GET /invoices/:id returns it; on both records since U-144 (sales-doc-email-v1). */
export type SendHistory = Awaited<ReturnType<typeof listSendHistory>>;

const Decimal = DecimalLib.default || DecimalLib;
type DecimalValue = InstanceType<typeof Decimal>;
type TxnRow = typeof transactions.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const m4 = (v: string | DecimalValue) => new Decimal(v).toFixed(4);
const m2 = (v: string | DecimalValue | null | undefined) => new Decimal(v ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);

function notPositive(total: string): AppError {
  return AppError.badRequest('A credit memo must be for more than 0.00. Record a return with money back as a sales receipt.',
    'CREDIT_MEMO_TOTAL_NOT_POSITIVE', { total });
}

async function loadDoc(executor: DbOrTx, tenantId: string, id: string, type: 'credit_memo' | 'cash_sale', companyId?: string): Promise<TxnRow> {
  const what = type === 'credit_memo' ? 'Credit memo' : 'Sales receipt';
  if (!UUID_RE.test(id)) throw AppError.notFound(`${what} not found`);
  const [row] = await executor.select().from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, id))).limit(1);
  if (!row || row.txnType !== type || row.status === 'deleted' || ledger.inOtherCompany(row, companyId)) {
    throw AppError.notFound(`${what} not found`);
  }
  return row;
}

async function systemAccount(executor: DbOrTx, tenantId: string, tag: string): Promise<string | null> {
  const [row] = await executor.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.systemTag, tag))).limit(1);
  return row?.id ?? null;
}

/**
 * A credit memo's journal with each line's returnOf (U-158): the journal is
 * the head (A/R) line, then one line per form line, then the tax line.
 */
function withReturnLinks<L extends object>(journal: L[], lines: ReadonlyArray<{ returnOf?: { transactionId: string } | null }>): L[] {
  return journal.map((l, j) => {
    const link = j >= 1 && j <= lines.length ? lines[j - 1]!.returnOf : null;
    return link ? { ...l, returnOf: link } : l;
  });
}

/**
 * An edit's credit-memo lines that omit returnOf keep the stored link of the
 * line at the same position with the same item (review L1: an older client
 * must not unlink a return by omission); null removes it.
 */
async function keepReturnLinks(executor: DbOrTx, tenantId: string, id: string, lines: CreditMemoInput['lines']): Promise<CreditMemoInput['lines']> {
  if (lines.every((l) => l.returnOf !== undefined)) return lines;
  const res = await executor.execute(sql`
    SELECT jl.item_id, m.source_transaction_id AS return_of FROM journal_lines jl
    LEFT JOIN inventory_movements m ON m.id = jl.inventory_movement_id AND m.tenant_id = jl.tenant_id
    WHERE jl.tenant_id = ${tenantId} AND jl.transaction_id = ${id} AND jl.is_void_reversal = false
      AND (jl.line_role IS NULL OR jl.line_role NOT IN ('cogs', 'inventory_relief', 'cost_correction', 'cost_residual'))
    ORDER BY jl.line_order, jl.id`);
  const stored = (res.rows as Array<{ item_id: string | null; return_of: string | null }>).slice(1);
  return lines.map((l, i) => {
    if (l.returnOf !== undefined) return l;
    const st = stored[i];
    return st && st.return_of && st.item_id && st.item_id === l.itemId ? { ...l, returnOf: { transactionId: st.return_of } } : l;
  });
}

/** Header fields stored after the post (as an invoice stores them). */
async function writeHeader(tx: Tx, tenantId: string, row: TxnRow, input: CreditMemoInput | SalesReceiptInput, customer: { id: string } | null) {
  const formType = invoiceTemplates.formTypeOfTxn(row.txnType) ?? 'sales_receipt';
  await invoiceTemplates.assertInvoiceLayout(tx, tenantId, input.layoutId, row.companyId, row.layoutId, formType);
  // U-340: the client's default invoice layout applies only while the company
  // has no layout of this form; after that the form's own default prints.
  const clientLayout = async () => (customer && !(await invoiceTemplates.hasLayoutsOf(tx, tenantId, row.companyId, formType))
    ? invoiceTemplates.clientDefaultLayoutId(tx, tenantId, customer as never, row.companyId) : null);
  const header = {
    customerMessage: input.customerMessage ?? row.customerMessage ?? null,
    hideZeroLines: input.hideZeroLines ?? row.hideZeroLines ?? false,
    layoutId: input.layoutId !== undefined ? input.layoutId
      : row.layoutId ?? (await clientLayout()),
  };
  await tx.update(transactions).set(header).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, row.id)));
  await writeSalesDocumentTags(tx, tenantId, row.id, row.companyId, input.tagIds);
}

// ─── Records ────────────────────────────────────────────────────────

export interface SalesDocumentLineRecord {
  accountId: string; itemId: string | null; description: string | null; quantity: string | null; unitPrice: string | null;
  amount: string; isTaxable: boolean; taxRate: string; taxAmount: string; tagId: string | null; serviceDate: string | null;
  /** U-147: the line's sales tax code. */
  taxCode: { id: string; code: string; taxable: boolean } | null;
  /** U-158: on a credit memo line, the sale whose units it returns; null otherwise. */
  returnOf: { transactionId: string } | null;
  /** U-161: the unit quantity and unitPrice are in (null = base) and the quantity in base units (null without a unit). */
  unitId: string | null;
  baseQuantity: string | null;
  /**
   * Group items (item-groups-v1): the line's group ({key, role}) or null; a
   * header adds groupQuantity, printMembers, groupAmount (its members' amounts,
   * 2 places) and groupRate (null when groupAmount / groupQuantity doesn't end
   * within 4 places).
   */
  group: { key: number; role: 'header' | 'member' } | null;
  groupQuantity?: string;
  printMembers?: boolean;
  groupAmount?: string;
  groupRate?: string | null;
}

/** Derived costing lines of a document (U-157 B3): never in `lines`. */
export type InventoryLineRecord = { role: string; accountId: string; amount: string; movementId: string | null };

async function inventoryLinesOf(executor: DbOrTx, tenantId: string, id: string): Promise<InventoryLineRecord[]> {
  const res = await executor.execute(sql`
    SELECT line_role, account_id, debit::text AS debit, credit::text AS credit, inventory_movement_id
    FROM journal_lines WHERE tenant_id = ${tenantId} AND transaction_id = ${id} AND is_void_reversal = false
      AND line_role IN ('cogs', 'inventory_relief', 'cost_correction', 'cost_residual')
    ORDER BY line_order, id`);
  return costing.splitDerived((res.rows as Array<Record<string, string | null>>).map((r) => ({
    lineRole: r['line_role'], accountId: String(r['account_id']), debit: r['debit'] ?? null, credit: r['credit'] ?? null, inventoryMovementId: r['inventory_movement_id'],
  }))).inventoryLines;
}

/** The income lines of a sales document (not its head line or the Sales Tax line), as the form shows them. */
async function documentLines(executor: DbOrTx, tenantId: string, row: TxnRow, sign: 1 | -1): Promise<SalesDocumentLineRecord[]> {
  const res = await executor.execute(sql`
    SELECT jl.account_id, jl.item_id, jl.description, jl.quantity::text AS quantity, jl.unit_price::text AS unit_price,
      (jl.credit - jl.debit)::text AS net, jl.is_taxable, jl.tax_rate::text AS tax_rate, jl.tax_amount::text AS tax_amount, jl.tax_code_id,
      jl.tag_id, to_char(jl.service_date, 'YYYY-MM-DD') AS service_date, jl.line_order, a.system_tag, m.source_transaction_id AS return_of,
      jl.unit_id, jl.base_quantity::text AS base_quantity,
      jl.group_key, jl.group_role, jl.group_quantity::text AS group_quantity, jl.group_print_members
    FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
    LEFT JOIN inventory_movements m ON m.id = jl.inventory_movement_id AND m.tenant_id = jl.tenant_id
    WHERE jl.tenant_id = ${tenantId} AND jl.transaction_id = ${row.id} AND jl.is_void_reversal = false
      AND (jl.line_role IS NULL OR jl.line_role NOT IN ('cogs', 'inventory_relief', 'cost_correction', 'cost_residual'))
    ORDER BY jl.line_order, jl.id
  `);
  const rows = res.rows as Array<Record<string, unknown>>;
  const codes = await salesTaxSvc.codesById(executor, tenantId, rows.map((r) => r['tax_code_id'] as string | null));
  // The head line (A/R or the deposit account) is the first; the Sales Tax line is tagged.
  const formRows = rows.slice(1).filter((r) => r['system_tag'] !== 'sales_tax_payable');
  const out: SalesDocumentLineRecord[] = formRows.map((r) => ({
    accountId: String(r['account_id']),
    itemId: (r['item_id'] as string | null) ?? null,
    description: (r['description'] as string | null) ?? null,
    quantity: r['quantity'] == null ? null : new Decimal(String(r['quantity'])).toFixed(4),
    unitPrice: r['unit_price'] == null ? null : new Decimal(String(r['unit_price'])).toFixed(4),
    amount: m2(new Decimal(String(r['net'])).times(sign)),
    isTaxable: r['is_taxable'] === true,
    taxRate: new Decimal(String(r['tax_rate'] ?? '0')).toFixed(6),
    taxAmount: m2(String(r['tax_amount'] ?? '0')),
    tagId: (r['tag_id'] as string | null) ?? null,
    serviceDate: (r['service_date'] as string | null) ?? null,
    taxCode: r['tax_code_id'] ? codes.get(String(r['tax_code_id'])) ?? null : null,
    returnOf: r['return_of'] ? { transactionId: String(r['return_of']) } : null,
    unitId: (r['unit_id'] as string | null) ?? null,
    baseQuantity: r['base_quantity'] == null ? null : new Decimal(String(r['base_quantity'])).toFixed(4),
    group: r['group_role'] ? { key: Number(r['group_key']), role: r['group_role'] as 'header' | 'member' } : null,
  }));
  // Group items (item-groups-v1): each header's figures from its members, in the form's sense.
  out.forEach((l, i) => {
    if (l.group?.role !== 'header') return;
    const key = l.group.key;
    const amount = out.reduce((s, m) => (m.group?.role === 'member' && m.group.key === key ? s.plus(m.amount) : s), new Decimal(0));
    const qty = String(formRows[i]!['group_quantity'] ?? '1');
    const rate = amount.dividedBy(qty);
    l.groupQuantity = new Decimal(qty).toFixed(4);
    l.printMembers = formRows[i]!['group_print_members'] !== false;
    l.groupAmount = m2(amount);
    l.groupRate = rate.decimalPlaces() <= 4 ? rate.toFixed(4) : null;
  });
  return out;
}

export interface CreditMemoRecord {
  id: string; number: string | null; date: string; customerId: string | null;
  /** Where it came from (import_historical: a history import, imports-historical-edit-v1); null when entered. */
  source: string | null;
  lines: SalesDocumentLineRecord[];
  totals: { subtotal: string; taxTotal: string; total: string };
  memo: string | null; customerMessage: string | null; hideZeroLines: boolean; layoutId: string | null; printLater: boolean;
  updatedAt: string | null; status: string;
  /** appliedDate null: applied when the memo was saved (dated with the memo). */
  applications: Array<{ invoiceId: string; invoiceNumber: string | null; amount: string; appliedDate: string | null; voided: boolean }>;
  refunds: Array<{ refundId: string; date: string; amount: string; method: string | null; voided: boolean }>;
  remaining: string;
  sendHistory: SendHistory;
  /** U-147: the memo's sales tax with its members' (negative) tax; null without one. */
  salesTax: Awaited<ReturnType<typeof salesTaxSvc.documentSalesTax>>;
  /** imports-historical-edit-v1: the posted sale tax rows (negative on a memo). */
  salesTaxRows: Awaited<ReturnType<typeof salesTaxSvc.documentSalesTaxRows>>;
  /** U-157 B3: the costing walk's lines (returned units back into stock), never in `lines`. */
  inventoryLines: InventoryLineRecord[];
}

export async function getCreditMemoRecord(executor: DbOrTx, tenantId: string, id: string, companyId?: string): Promise<CreditMemoRecord> {
  const row = await loadDoc(executor, tenantId, id, 'credit_memo', companyId);
  const apps = await executor.execute(sql`
    SELECT pa.invoice_id, inv.txn_number, pa.amount::text AS amount, to_char(pa.applied_date, 'YYYY-MM-DD') AS d,
      (pa.voided_at IS NOT NULL OR pa.reversed_by_txn_id IS NOT NULL) AS voided
    FROM payment_applications pa LEFT JOIN transactions inv ON inv.id = pa.invoice_id AND inv.tenant_id = pa.tenant_id
    WHERE pa.tenant_id = ${tenantId} AND pa.payment_id = ${id}
    ORDER BY pa.created_at, inv.txn_date NULLS LAST, inv.txn_number NULLS LAST, pa.invoice_id, pa.id
  `);
  const refunds = await executor.execute(sql`
    SELECT r.id, to_char(r.txn_date, 'YYYY-MM-DD') AS d, r.total::text AS total, r.payment_method, r.status
    FROM transactions r WHERE r.tenant_id = ${tenantId} AND r.source_payment_id = ${id} AND r.txn_type = 'customer_refund'
      AND r.status <> 'deleted'
    ORDER BY r.txn_date, r.created_at
  `);
  const appRows = (apps.rows as Array<Record<string, unknown>>).map((r) => ({
    invoiceId: String(r['invoice_id']), invoiceNumber: (r['txn_number'] as string | null) ?? null,
    amount: m2(String(r['amount'])), appliedDate: (r['d'] as string | null) ?? null, voided: r['voided'] === true,
  }));
  const refundRows = (refunds.rows as Array<Record<string, unknown>>).map((r) => ({
    refundId: String(r['id']), date: String(r['d']), amount: m2(String(r['total'])),
    method: (r['payment_method'] as string | null) ?? null, voided: r['status'] !== 'posted',
  }));
  const used = appRows.filter((a) => !a.voided).reduce((s, a) => s.plus(a.amount), new Decimal(0))
    .plus(refundRows.filter((r) => !r.voided).reduce((s, r) => s.plus(r.amount), new Decimal(0)));
  const total = new Decimal(row.total ?? '0');
  const lines = await documentLines(executor, tenantId, row, -1);
  return {
    id: row.id, number: row.txnNumber, date: row.txnDate, customerId: row.contactId, source: row.source ?? null,
    lines,
    totals: {
      subtotal: m2(row.subtotal ?? lines.reduce((s, l) => s.plus(l.amount), new Decimal(0))),
      taxTotal: m2(row.taxAmount ?? '0'),
      total: m2(total),
    },
    memo: row.memo, customerMessage: row.customerMessage ?? null, hideZeroLines: row.hideZeroLines === true,
    layoutId: row.layoutId ?? null, printLater: row.printStatus === 'queue',
    updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null, status: row.status,
    applications: appRows, refunds: refundRows,
    remaining: row.status === 'posted' ? m2(Decimal.max(total.minus(used), 0)) : '0.00',
    sendHistory: await listSendHistory(executor, tenantId, id),
    salesTax: await salesTaxSvc.documentSalesTax(executor, tenantId, row),
    salesTaxRows: await salesTaxSvc.documentSalesTaxRows(executor, tenantId, id),
    inventoryLines: await inventoryLinesOf(executor, tenantId, id),
  };
}

export interface SalesReceiptRecord {
  salesTax: Awaited<ReturnType<typeof salesTaxSvc.documentSalesTax>>;
  /** imports-historical-edit-v1: the posted sale tax rows. */
  salesTaxRows: Awaited<ReturnType<typeof salesTaxSvc.documentSalesTaxRows>>;
  id: string; number: string | null; date: string; customerId: string | null; depositToAccountId: string | null;
  /** Where it came from (import_historical: a history import, imports-historical-edit-v1); null when entered. */
  source: string | null;
  paymentMethod: string | null; refNo: string | null;
  lines: SalesDocumentLineRecord[];
  totals: { subtotal: string; taxTotal: string; total: string };
  memo: string | null; customerMessage: string | null; hideZeroLines: boolean; layoutId: string | null; printLater: boolean;
  updatedAt: string | null; status: string; deposited: boolean;
  sendHistory: SendHistory;
  /** U-157 B3: the costing walk's lines (cost of goods sold), never in `lines`. */
  inventoryLines: InventoryLineRecord[];
}

async function headAccount(executor: DbOrTx, tenantId: string, id: string): Promise<string | null> {
  const res = await executor.execute(sql`
    SELECT account_id FROM journal_lines WHERE tenant_id = ${tenantId} AND transaction_id = ${id} AND is_void_reversal = false
    ORDER BY line_order, id LIMIT 1
  `);
  return (res.rows as Array<{ account_id: string }>)[0]?.account_id ?? null;
}

export async function getSalesReceiptRecord(executor: DbOrTx, tenantId: string, id: string, companyId?: string): Promise<SalesReceiptRecord> {
  const row = await loadDoc(executor, tenantId, id, 'cash_sale', companyId);
  const lines = await documentLines(executor, tenantId, row, 1);
  return {
    id: row.id, number: row.txnNumber, date: row.txnDate, customerId: row.contactId, source: row.source ?? null,
    depositToAccountId: await headAccount(executor, tenantId, id),
    paymentMethod: row.paymentMethod ?? null, refNo: row.referenceNumber ?? null,
    lines,
    totals: {
      subtotal: m2(row.subtotal ?? lines.reduce((s, l) => s.plus(l.amount), new Decimal(0))),
      taxTotal: m2(row.taxAmount ?? '0'), total: m2(row.total ?? '0'),
    },
    memo: row.memo, customerMessage: row.customerMessage ?? null, hideZeroLines: row.hideZeroLines === true,
    layoutId: row.layoutId ?? null, printLater: row.printStatus === 'queue',
    updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null, status: row.status,
    deposited: (await liveDepositsForSource(executor, tenantId, id)).length > 0,
    sendHistory: await listSendHistory(executor, tenantId, id),
    salesTax: await salesTaxSvc.documentSalesTax(executor, tenantId, row),
    salesTaxRows: await salesTaxSvc.documentSalesTaxRows(executor, tenantId, id),
    inventoryLines: await inventoryLinesOf(executor, tenantId, id),
  };
}

/**
 * The edit of a credit memo or sales receipt a history import posted
 * (imports-historical-edit-v1): the request must send the document back as
 * its GET reads it (date, client, sales tax, header tags, deposit account,
 * form lines; historical-edit.ts). Then memo, number, message,
 * hide-zero-lines, layout, print-later and, on a receipt, payment method and
 * reference are written; its lines, tax rows, totals and applications stay
 * as imported. Else 409 IMPORT_HISTORICAL_LOCKED {changed}.
 */
async function historicalSalesDocEdit(
  tx: Tx, tenantId: string, row: TxnRow, kind: 'credit_memo' | 'cash_sale', input: CreditMemoInput | SalesReceiptInput,
  userId: string | undefined, companyId: string | undefined,
): Promise<documentNumbers.DocumentNumberWarning[]> {
  const receipt = kind === 'cash_sale' ? input as SalesReceiptInput : null;
  const lineEdit = await historicalEdit.formLines(tx, tenantId, row.id, kind, input.lines.map((l) => ({
    accountId: l.accountId, itemId: l.itemId, quantity: l.quantity, unitPrice: l.unitPrice, description: l.description,
    tagId: l.tagId, taxCodeId: l.taxCodeId, isTaxable: l.isTaxable, serviceDate: l.serviceDate, unitId: l.unitId, taxRate: l.taxRate,
    customValues: l.customValues, projectId: l.projectId,
    extras: {
      discountPercent: l.discountPercent, billableSourceLineId: l.billableSourceLineId, markupPercent: l.markupPercent,
      returnOf: 'returnOf' in l ? (l as { returnOf?: unknown }).returnOf : undefined,
    },
  })));
  const changes = [
    ...historicalEdit.headerChanges([
      ['txnDate', input.txnDate, row.txnDate],
      // A receipt's client left out is none, as a full edit reads it.
      ['contactId', receipt ? receipt.contactId ?? null : input.contactId, row.contactId],
      // projects-v1: an imported document's project is locked like its amounts (Q-P47p); left out is unchanged.
      ['projectId', input.projectId, row.projectId ?? null, 'exact'],
      ['salesTaxId', input.salesTaxId, await historicalEdit.effectiveSalesTaxId(tx, tenantId, row)],
      ['useCurrentRates', input.useCurrentRates === true ? true : undefined, false, 'exact'],
      ['depositToAccountId', receipt?.depositToAccountId, receipt ? await headAccount(tx, tenantId, row.id) : null],
    ]),
    ...lineEdit.changes,
  ];
  await historicalEdit.assertHeaderOnly(tx, tenantId, row.id, changes);
  const newNumber = input.txnNumber?.trim();
  let warnings: documentNumbers.DocumentNumberWarning[] = [];
  if (newNumber && newNumber !== row.txnNumber) {
    warnings = await documentNumbers.checkDuplicate(tenantId, kind, newNumber, {
      companyId, excludeId: row.id, warnOnly: input.warnOnly === true, executor: tx,
    });
  }
  if (input.layoutId !== undefined) {
    await invoiceTemplates.assertInvoiceLayout(tx, tenantId, input.layoutId, row.companyId, row.layoutId,
      invoiceTemplates.formTypeOfTxn(row.txnType) ?? 'sales_receipt');
  }
  await historicalEdit.applyHeaderEdit(tx, tenantId, row, {
    // As a full edit: a memo left out clears it; the other fields left out keep theirs.
    memo: input.memo || null,
    ...(newNumber ? { txnNumber: newNumber } : {}),
    ...(input.customerMessage !== undefined ? { customerMessage: input.customerMessage || null } : {}),
    ...(input.hideZeroLines !== undefined ? { hideZeroLines: input.hideZeroLines } : {}),
    ...(input.layoutId !== undefined ? { layoutId: input.layoutId } : {}),
    ...(receipt?.paymentMethod !== undefined ? { paymentMethod: receipt.paymentMethod } : {}),
    ...(receipt?.refNo !== undefined ? { referenceNumber: receipt.refNo || null } : {}),
  }, userId, { lineTags: lineEdit.lineTags });
  // Tags are reporting only: header tags sent are written (left out: kept), as a full edit.
  if (input.tagIds !== undefined) {
    await historicalEdit.assertTagsHere(tx, tenantId, input.tagIds);
    await writeSalesDocumentTags(tx, tenantId, row.id, row.companyId, input.tagIds);
  }
  if (input.printLater !== undefined) await formsPrint.setPrintLater(tx, tenantId, row.id, input.printLater, companyId);
  return warnings;
}

// ─── Credit memos ───────────────────────────────────────────────────

/** POST /credit-memos/preview: every figure of the form, posting nothing. Problems in problems[], never 4xx. */
export async function previewCreditMemo(tenantId: string, input: CreditMemoPreviewInput, companyId?: string) {
  let existing: TxnRow | undefined;
  if (input.editingId) existing = await loadDoc(db, tenantId, input.editingId, 'credit_memo', companyId);
  const doc = await computeSalesDocument(db, tenantId, input, companyId, { existingId: existing?.id ?? null });
  const problems: Array<{ code: string; message?: string }> = [...doc.tax.problems];
  const total = new Decimal(doc.computed.total);
  if (!total.greaterThan(0)) problems.push({ code: 'CREDIT_MEMO_TOTAL_NOT_POSITIVE' });

  // Open invoices of the client, oldest first; an edited memo's own applications count as open again.
  const own = new Map<string, DecimalValue>();
  if (existing && existing.status === 'posted') {
    const res = await db.execute(sql`
      SELECT invoice_id, SUM(amount)::text AS amount FROM payment_applications
      WHERE tenant_id = ${tenantId} AND payment_id = ${existing.id} AND voided_at IS NULL AND reversed_by_txn_id IS NULL
      GROUP BY invoice_id`);
    for (const r of res.rows as Array<{ invoice_id: string; amount: string }>) own.set(r.invoice_id, new Decimal(r.amount));
  }
  const scope = companyId ? sql`AND (t.company_id = ${companyId} OR t.company_id IS NULL)` : sql``;
  const invRes = await db.execute(sql`
    SELECT t.id, t.txn_number, to_char(t.txn_date, 'YYYY-MM-DD') AS d, to_char(t.due_date, 'YYYY-MM-DD') AS due, t.balance_due::text AS bal
    FROM transactions t
    WHERE t.tenant_id = ${tenantId} AND t.txn_type = 'invoice' AND t.status = 'posted' AND t.contact_id = ${input.contactId} ${scope}
      AND t.invoice_status IS DISTINCT FROM 'void'
    ORDER BY t.txn_date, t.txn_number NULLS FIRST, t.id
  `);
  const openInvoices = (invRes.rows as Array<Record<string, unknown>>).map((r) => {
    const exact = new Decimal(String(r['bal'] ?? '0')).plus(own.get(String(r['id'])) ?? 0);
    return {
      invoiceId: String(r['id']), number: (r['txn_number'] as string | null) ?? null, date: String(r['d']),
      dueDate: (r['due'] as string | null) ?? String(r['d']),
      balanceDue: m2(exact), balanceDueExact: exact.toFixed(4),
    };
  }).filter((i) => new Decimal(i.balanceDue).greaterThan(0));
  let left = Decimal.max(total, 0);
  const suggestedApplications: Array<{ invoiceId: string; amount: string }> = [];
  for (const inv of openInvoices) {
    if (!left.greaterThan(0)) break;
    const x = Decimal.min(left, inv.balanceDue);
    suggestedApplications.push({ invoiceId: inv.invoiceId, amount: x.toFixed(2) });
    left = left.minus(x);
  }
  const balances = await getBalances(tenantId, [input.contactId], companyId);
  let before = new Decimal(balances.get(input.contactId)?.openBalance ?? '0');
  if (existing && existing.status === 'posted' && existing.contactId === input.contactId) before = before.plus(existing.total ?? '0');
  return {
    lines: salesDocumentPreviewLines(doc),
    subtotal: doc.computed.subtotal,
    taxableBase: doc.computed.taxableBase,
    taxRate: new Decimal(doc.company?.defaultSalesTaxRate || '0').toFixed(6),
    taxTotal: doc.computed.taxTotal,
    total: doc.computed.total,
    taxGroups: doc.computed.taxGroups,
    // U-147: the memo reverses tax, so its members show negative (as GET).
    salesTax: await previewSalesTax(db, tenantId, companyId, doc.tax, doc.computed, -1),
    contactBalanceBefore: before.toFixed(2),
    contactBalanceAfter: before.minus(total).toFixed(2),
    openInvoices,
    suggestedApplications,
    remainingCredit: Decimal.max(left, 0).toFixed(2),
    problems,
    // U-158: NEGATIVE_STOCK the post would warn (returns add stock; an edit may take it away).
    warnings: await costing.previewInventoryWarnings(db, tenantId, companyId ?? existing?.companyId, {
      txnType: 'credit_memo', txnDate: input.txnDate, editingId: existing?.id ?? null, lines: input.lines,
    }),
  };
}

/** POST /credit-memos (U-138): figures, number, posting and applications at save in one database transaction. */
export async function createCreditMemoDocument(tenantId: string, input: CreditMemoInput, userId?: string, companyId?: string) {
  return db.transaction(async (tx) => {
    await claimIdempotency(tx);
    const doc = await computeSalesDocument(tx, tenantId, input, companyId);
    if (!new Decimal(doc.computed.total).greaterThan(0)) throw notPositive(doc.computed.total);
    // Lock order (U-146 S1): payments -> invoices -> the number counter ->
    // account rows, as Receive Payment and finance charges take them. The
    // memo is new (no one else can hold it), so its invoices come first,
    // before numberForNew locks the counter and the posting the accounts.
    if (input.applications && input.applications.length > 0) {
      const payments = await import('./payment.service.js');
      await payments.lockInvoices(tx, tenantId, input.applications.map((a) => a.invoiceId));
    }
    const { txnNumber, warnings } = await documentNumbers.numberForNew(tenantId, 'credit_memo', input.txnNumber, {
      companyId, warnOnly: input.warnOnly === true, executor: tx,
    });
    const posted = await ledger.postTransaction(tenantId, {
      txnType: 'credit_memo', txnNumber, printLater: input.printLater === true, txnDate: input.txnDate,
      contactId: input.contactId, memo: input.memo,
      subtotal: m4(doc.computed.subtotal), taxAmount: m4(doc.computed.taxTotal), total: m4(doc.computed.total),
      salesTaxId: doc.tax.salesTaxId, salesTaxRates: doc.tax.unit?.members ?? null,
      projectId: input.projectId ?? null, // projects-v1: stamped on every line by the ledger
      lines: withReturnLinks(await salesDocumentJournal(tx, tenantId, doc, { reverse: true }), input.lines),
    } as ledger.PostTransactionInput, userId, companyId, tx);
    const [row] = await tx.select().from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, posted.id))).for('update').limit(1);
    await writeHeader(tx, tenantId, row!, input, doc.customer);
    if (input.applications && input.applications.length > 0) {
      const payments = await import('./payment.service.js');
      await payments.applyCreditInTx(tx, tenantId, row!, { date: input.txnDate, applications: input.applications }, userId, companyId, { withSource: true });
    }
    return { creditMemo: await getCreditMemoRecord(tx, tenantId, posted.id, companyId), warnings };
  });
}

/**
 * PUT /credit-memos/:id (U-138): expectedUpdatedAt (409 STALE); the
 * closing date meets the old date, the new date and every live refund's
 * date (rule 3b books memo lines at refund dates, S7). 409 CREDIT_IN_USE
 * {inUse} when the new total is below what is applied and refunded, or
 * the client changes while an application or refund is live; 400
 * SOURCE_DATE_AFTER_USE when the new date is after its first use. Live
 * applications stay; applications in the body are 400 VALIDATION_ERROR
 * (apply with /credit-memos/:id/apply), never dropped silently.
 */
export async function updateCreditMemoDocument(tenantId: string, id: string, input: CreditMemoInput, userId?: string, companyId?: string) {
  if (input.applications && input.applications.length > 0) {
    throw AppError.badRequest('A credit memo edit doesn’t apply credit. Apply it with POST /credit-memos/:id/apply.', 'VALIDATION_ERROR',
      { field: 'applications' });
  }
  return db.transaction(async (tx) => {
    await claimIdempotency(tx);
    const payments = await import('./payment.service.js');
    await payments.lockForVoidInTx(tx, tenantId, { id, txnType: 'credit_memo', sourceTxnId: null });
    const [row] = await tx.select().from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, id))).for('update').limit(1);
    if (!row || row.txnType !== 'credit_memo' || row.status === 'deleted' || ledger.inOtherCompany(row, companyId)) {
      throw AppError.notFound('Credit memo not found');
    }
    if (row.status !== 'posted') throw AppError.badRequest('Cannot update a void transaction');
    ledger.assertNotStale(row, input.expectedUpdatedAt, 'This credit memo');
    // A history import's credit memo (imports-historical-edit-v1): header only.
    if (historicalEdit.isHistorical(row)) {
      const warnings = await historicalSalesDocEdit(tx, tenantId, row, 'credit_memo', input, userId, companyId);
      return { creditMemo: await getCreditMemoRecord(tx, tenantId, id, companyId), warnings };
    }
    const doc = await computeSalesDocument(tx, tenantId, input, companyId, { existingId: id });
    const total = new Decimal(doc.computed.total);
    if (!total.greaterThan(0)) throw notPositive(doc.computed.total);
    const used = await tx.execute(sql`
      SELECT
        COALESCE((SELECT SUM(amount) FROM payment_applications WHERE tenant_id = ${tenantId} AND payment_id = ${id}
          AND voided_at IS NULL AND reversed_by_txn_id IS NULL), 0)::text AS applied,
        COALESCE((SELECT SUM(total) FROM transactions WHERE tenant_id = ${tenantId} AND source_payment_id = ${id}
          AND txn_type = 'customer_refund' AND status = 'posted'), 0)::text AS refunded
    `);
    const u = (used.rows as Array<{ applied: string; refunded: string }>)[0]!;
    const inUse = new Decimal(u.applied).plus(u.refunded);
    if (inUse.greaterThan(0) && input.contactId !== row.contactId) {
      throw AppError.conflict(`${m2(inUse)} of this credit is applied or refunded, so it can't move to another client. Unapply it first.`,
        'CREDIT_IN_USE', { inUse: m2(inUse) });
    }
    if (total.lessThan(inUse)) {
      throw AppError.conflict(`This credit is applied to invoices or refunded. Unapply it first, or keep the total at least ${m2(inUse)}.`,
        'CREDIT_IN_USE', { inUse: m2(inUse) });
    }
    if (input.txnDate !== row.txnDate) await payments.assertSourceDate(tx, tenantId, id, input.txnDate);
    const refundDates = await tx.execute(sql`
      SELECT DISTINCT to_char(txn_date, 'YYYY-MM-DD') AS d FROM transactions WHERE tenant_id = ${tenantId}
        AND source_payment_id = ${id} AND txn_type = 'customer_refund' AND status = 'posted' ORDER BY 1`);
    for (const r of refundDates.rows as Array<{ d: string }>) {
      await ledger.checkLockDate(tx, tenantId, r.d, row.companyId, undefined, { txnId: id, oldDate: r.d, newDate: r.d });
    }
    const newNumber = input.txnNumber?.trim();
    let warnings: documentNumbers.DocumentNumberWarning[] = [];
    if (newNumber && newNumber !== row.txnNumber) {
      warnings = await documentNumbers.checkDuplicate(tenantId, 'credit_memo', newNumber, {
        companyId, excludeId: id, warnOnly: input.warnOnly === true, executor: tx,
      });
    }
    await ledger.updateTransaction(tenantId, id, {
      customValuesComplete: input.customValuesComplete, // custom-fields-v1
      projectsComplete: input.projectsComplete, projectId: input.projectId, // projects-v1: undefined keeps (ledger keep rule)
      groupLinesComplete: input.groupLinesComplete, // item-groups-v1
      txnType: 'credit_memo', txnDate: input.txnDate, contactId: input.contactId, memo: input.memo,
      ...(newNumber ? { txnNumber: newNumber } : {}),
      subtotal: m4(doc.computed.subtotal), taxAmount: m4(doc.computed.taxTotal), total: m4(doc.computed.total),
      salesTaxId: doc.tax.salesTaxId, salesTaxRates: doc.tax.unit?.members ?? null,
      lines: withReturnLinks(await salesDocumentJournal(tx, tenantId, doc, { reverse: true }), await keepReturnLinks(tx, tenantId, id, input.lines)),
    } as ledger.PostTransactionInput, userId, companyId, tx);
    if (input.printLater !== undefined) await formsPrint.setPrintLater(tx, tenantId, id, input.printLater, companyId);
    const [fresh] = await tx.select().from(transactions).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, id))).limit(1);
    await writeHeader(tx, tenantId, fresh!, input, doc.customer);
    await tx.update(transactions).set({ updatedAt: new Date() }).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, id)));
    await auditLog(tenantId, 'update', 'credit_memo', id, { total: row.total, txnDate: row.txnDate }, { total: m4(total), txnDate: input.txnDate, via: 'edit' }, userId, tx);
    return { creditMemo: await getCreditMemoRecord(tx, tenantId, id, companyId), warnings };
  });
}

// ─── Sales receipts ─────────────────────────────────────────────────

/**
 * The deposit account of a receipt: sent, else Payments Clearing. An asset
 * of this company, not A/R or Customer Deposits (400 DEPOSIT_ACCOUNT_INVALID).
 * A total below 0.00 (a return with money back) needs a bank account: 400
 * NEGATIVE_RECEIPT_NEEDS_BANK on Payments Clearing.
 */
async function receiptDepositTo(
  executor: DbOrTx, tenantId: string, companyId: string | undefined, sent: string | undefined, total: DecimalValue,
): Promise<{ accountId: string; problem: string | null }> {
  const pc = await systemAccount(executor, tenantId, 'payments_clearing');
  const accountId = sent ?? pc;
  if (!accountId) throw AppError.internal('Payments Clearing account not found');
  const [acct] = await executor.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, accountId))).limit(1);
  if (!acct || ledger.inOtherCompany(acct, companyId) || acct.accountType !== 'asset'
    || acct.systemTag === 'accounts_receivable' || acct.systemTag === 'customer_deposits' || acct.detailType === 'accounts_receivable') {
    return { accountId, problem: 'DEPOSIT_ACCOUNT_INVALID' };
  }
  if (total.isNegative() && acct.systemTag === 'payments_clearing') return { accountId, problem: 'NEGATIVE_RECEIPT_NEEDS_BANK' };
  return { accountId, problem: null };
}

function receiptProblem(code: string, accountId: string): AppError {
  return code === 'NEGATIVE_RECEIPT_NEEDS_BANK'
    ? AppError.badRequest('A sales receipt below 0.00 pays money back: choose the bank account it comes from, not Payments Clearing.',
      'NEGATIVE_RECEIPT_NEEDS_BANK', { accountId })
    : AppError.badRequest('Choose a bank account or Payments Clearing to deposit the sale to.', 'DEPOSIT_ACCOUNT_INVALID', { accountId });
}

/** POST /sales-receipts/preview: every figure, posting nothing; problems[] (NEGATIVE_RECEIPT_NEEDS_BANK, DEPOSIT_ACCOUNT_INVALID). */
export async function previewSalesReceipt(tenantId: string, input: SalesReceiptPreviewInput, companyId?: string) {
  if (input.editingId) await loadDoc(db, tenantId, input.editingId, 'cash_sale', companyId);
  const doc = await computeSalesDocument(db, tenantId, input, companyId, { existingId: input.editingId ?? null });
  const dep = await receiptDepositTo(db, tenantId, companyId, input.depositToAccountId, new Decimal(doc.computed.total));
  let before = new Decimal(0);
  if (input.contactId) {
    const balances = await getBalances(tenantId, [input.contactId], companyId);
    before = new Decimal(balances.get(input.contactId)?.openBalance ?? '0');
  }
  return {
    lines: salesDocumentPreviewLines(doc),
    subtotal: doc.computed.subtotal,
    taxableBase: doc.computed.taxableBase,
    taxRate: new Decimal(doc.company?.defaultSalesTaxRate || '0').toFixed(6),
    taxTotal: doc.computed.taxTotal,
    total: doc.computed.total,
    taxGroups: doc.computed.taxGroups,
    salesTax: await previewSalesTax(db, tenantId, companyId, doc.tax, doc.computed),
    depositToAccountId: dep.accountId,
    contactBalanceBefore: before.toFixed(2),
    contactBalanceAfter: before.toFixed(2),
    problems: [...(dep.problem ? [{ code: dep.problem }] : []), ...doc.tax.problems],
    // U-151: exemption certificate warnings for a non-taxable client; U-158: NEGATIVE_STOCK the post would warn.
    warnings: [...(input.contactId ? await exemptionWarnings(db, tenantId, companyId ?? null,
      (await db.select({ id: contacts.id, taxCodeId: contacts.taxCodeId }).from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, input.contactId))).limit(1))[0], input.txnDate) : []),
    ...await costing.previewInventoryWarnings(db, tenantId, companyId, {
      txnType: 'cash_sale', txnDate: input.txnDate, editingId: input.editingId ?? null, lines: input.lines,
    })],
  };
}

export async function createSalesReceipt(tenantId: string, input: SalesReceiptInput, userId?: string, companyId?: string) {
  return db.transaction(async (tx) => {
    await claimIdempotency(tx);
    const doc = await computeSalesDocument(tx, tenantId, input, companyId);
    const dep = await receiptDepositTo(tx, tenantId, companyId, input.depositToAccountId, new Decimal(doc.computed.total));
    if (dep.problem) throw receiptProblem(dep.problem, dep.accountId);
    const { txnNumber, warnings } = await documentNumbers.numberForNew(tenantId, 'cash_sale', input.txnNumber, {
      companyId, warnOnly: input.warnOnly === true, executor: tx,
    });
    const posted = await ledger.postTransaction(tenantId, {
      txnType: 'cash_sale', txnNumber, printLater: input.printLater === true, txnDate: input.txnDate,
      contactId: input.contactId ?? undefined, memo: input.memo, paymentMethod: input.paymentMethod, referenceNumber: input.refNo,
      subtotal: m4(doc.computed.subtotal), taxAmount: m4(doc.computed.taxTotal), total: m4(doc.computed.total),
      salesTaxId: doc.tax.salesTaxId, salesTaxRates: doc.tax.unit?.members ?? null,
      projectId: input.projectId ?? null, // projects-v1: stamped on every line by the ledger
      lines: await salesDocumentJournal(tx, tenantId, doc, { headAccountId: dep.accountId }),
    } as ledger.PostTransactionInput, userId, companyId, tx);
    const [row] = await tx.select().from(transactions).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, posted.id))).limit(1);
    await writeHeader(tx, tenantId, row!, input, doc.customer);
    return { salesReceipt: await getSalesReceiptRecord(tx, tenantId, posted.id, companyId), warnings };
  });
}

/** PUT /sales-receipts/:id: STALE; closing on both dates (updateTransaction); deposited: depositTo and amount can't change (409 TXN_DEPOSITED). */
export async function updateSalesReceipt(tenantId: string, id: string, input: SalesReceiptInput, userId?: string, companyId?: string) {
  return db.transaction(async (tx) => {
    await claimIdempotency(tx);
    const [row] = await tx.select().from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, id))).for('update').limit(1);
    if (!row || row.txnType !== 'cash_sale' || row.status === 'deleted' || ledger.inOtherCompany(row, companyId)) {
      throw AppError.notFound('Sales receipt not found');
    }
    if (row.status !== 'posted') throw AppError.badRequest('Cannot update a void transaction');
    ledger.assertNotStale(row, input.expectedUpdatedAt, 'This sales receipt');
    // A history import's sales receipt (imports-historical-edit-v1): header only.
    if (historicalEdit.isHistorical(row)) {
      const warnings = await historicalSalesDocEdit(tx, tenantId, row, 'cash_sale', input, userId, companyId);
      return { salesReceipt: await getSalesReceiptRecord(tx, tenantId, id, companyId), warnings };
    }
    const doc = await computeSalesDocument(tx, tenantId, input, companyId, { existingId: id });
    const dep = await receiptDepositTo(tx, tenantId, companyId, input.depositToAccountId ?? (await headAccount(tx, tenantId, id)) ?? undefined,
      new Decimal(doc.computed.total));
    if (dep.problem) throw receiptProblem(dep.problem, dep.accountId);
    const deposits = await liveDepositsForSource(tx, tenantId, id);
    if (deposits.length > 0 && (dep.accountId !== await headAccount(tx, tenantId, id) || !new Decimal(row.total ?? '0').equals(doc.computed.total))) {
      throw AppError.conflict('This sales receipt is in a deposit. Remove it from the deposit first.', 'TXN_DEPOSITED',
        { depositIds: [...new Set(deposits.map((d) => d.depositId))] });
    }
    const newNumber = input.txnNumber?.trim();
    let warnings: documentNumbers.DocumentNumberWarning[] = [];
    if (newNumber && newNumber !== row.txnNumber) {
      warnings = await documentNumbers.checkDuplicate(tenantId, 'cash_sale', newNumber, {
        companyId, excludeId: id, warnOnly: input.warnOnly === true, executor: tx,
      });
    }
    await ledger.updateTransaction(tenantId, id, {
      customValuesComplete: input.customValuesComplete, // custom-fields-v1
      projectsComplete: input.projectsComplete, projectId: input.projectId, // projects-v1: undefined keeps (ledger keep rule)
      groupLinesComplete: input.groupLinesComplete, // item-groups-v1
      txnType: 'cash_sale', txnDate: input.txnDate, contactId: input.contactId ?? undefined, memo: input.memo,
      paymentMethod: input.paymentMethod, referenceNumber: input.refNo,
      ...(newNumber ? { txnNumber: newNumber } : {}),
      subtotal: m4(doc.computed.subtotal), taxAmount: m4(doc.computed.taxTotal), total: m4(doc.computed.total),
      salesTaxId: doc.tax.salesTaxId, salesTaxRates: doc.tax.unit?.members ?? null,
      lines: await salesDocumentJournal(tx, tenantId, doc, { headAccountId: dep.accountId }),
    } as ledger.PostTransactionInput, userId, companyId, tx);
    if (input.printLater !== undefined) await formsPrint.setPrintLater(tx, tenantId, id, input.printLater, companyId);
    const [fresh] = await tx.select().from(transactions).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, id))).limit(1);
    await writeHeader(tx, tenantId, fresh!, input, doc.customer);
    await tx.update(transactions).set({ updatedAt: new Date() }).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, id)));
    return { salesReceipt: await getSalesReceiptRecord(tx, tenantId, id, companyId), warnings };
  });
}
