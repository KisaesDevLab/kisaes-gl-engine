// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { eq, and } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
const Decimal = DecimalLib.default || DecimalLib;
import { PAYMENT_METHODS, type CreateCashSaleInput, type JournalLineInput, type PaymentMethod } from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, transactions } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import * as ledger from './ledger.service.js';
import * as documentNumbers from './document-number.service.js';
import * as formsPrint from './forms-print.service.js';
import * as invoiceTemplates from './invoice-template.service.js';
import { claimIdempotency } from './idempotency.service.js';
import { getDefaultTaxRate } from './invoice.service.js';
import { computeSalesDocument } from '../utils/sales-compute.js';
import { assertItemsInScope } from './bill.service.js';

async function getSystemAccount(tenantId: string, systemTag: string): Promise<string> {
  const account = await db.query.accounts.findFirst({
    where: and(eq(accounts.tenantId, tenantId), eq(accounts.systemTag, systemTag)),
  });
  if (!account) throw AppError.internal(`System account '${systemTag}' not found.`);
  return account.id;
}

/** A signed amount as a journal side: positive on `positive`, negative on the other side. */
function side(amount: string, positive: 'debit' | 'credit'): { debit: string; credit: string } {
  const d = new Decimal(amount);
  const abs = d.abs().toFixed(4);
  return (d.isNegative() ? positive === 'credit' : positive === 'debit')
    ? { debit: abs, credit: '0' } : { debit: '0', credit: abs };
}

/**
 * The cash sale's figures to the cent (U-122, sales-cents-v1): line =
 * round2(qty x rate); tax = round2(taxable base x rate) once per rate,
 * allocated to the taxable lines; the request company's default rate for a
 * taxable line that sends none. Deposit account debited the total.
 */
async function buildCashSalePayload(tenantId: string, input: CreateCashSaleInput, companyId?: string) {
  const defaultTaxRate = await getDefaultTaxRate(db, tenantId, companyId);
  const computed = computeSalesDocument(input.lines.map((l) => ({
    quantity: l.quantity, unitPrice: l.unitPrice, isTaxable: l.isTaxable !== false, taxRate: l.taxRate,
  })), defaultTaxRate);

  const revenueLines = input.lines.map((line, i) => {
    const c = computed.lines[i]!;
    return {
      accountId: line.accountId,
      ...side(c.amount, 'credit'),
      // An inventory item sold (U-158): the core posts its cost of goods.
      ...(line.itemId ? { itemId: line.itemId } : {}),
      description: line.description,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      ...(line.unitId ? { unitId: line.unitId } : {}),
      isTaxable: c.isTaxable,
      taxRate: c.taxRate,
      taxAmount: new Decimal(c.taxAmount).toFixed(4),
      tagId: line.tagId,
    };
  });

  const journalLines: any[] = [
    { accountId: input.depositToAccountId, ...side(computed.total, 'debit') },
    ...revenueLines,
  ];

  if (!new Decimal(computed.taxTotal).isZero()) {
    const taxAccountId = await getSystemAccount(tenantId, 'sales_tax_payable');
    journalLines.push({ accountId: taxAccountId, ...side(computed.taxTotal, 'credit'), description: 'Sales Tax' });
  }

  return {
    txnType: 'cash_sale' as const,
    txnDate: input.txnDate,
    contactId: input.contactId,
    memo: input.memo,
    subtotal: new Decimal(computed.subtotal).toFixed(4),
    taxAmount: new Decimal(computed.taxTotal).toFixed(4),
    total: new Decimal(computed.total).toFixed(4),
    lines: journalLines,
  };
}

export async function createCashSale(tenantId: string, input: CreateCashSaleInput, userId?: string, companyId?: string) {
  return (await createCashSaleWithWarnings(tenantId, input, userId, companyId)).transaction;
}

/**
 * Create a cash sale (sales receipt). U-111: it takes a document number —
 * the typed txnNumber (duplicates 409 DOCUMENT_NUMBER_IN_USE, or warnings
 * with warnOnly) or the next from the company's cash_sale counter. U-113:
 * printLater marks it for the forms print queue.
 */
export async function createCashSaleWithWarnings(
  tenantId: string, input: CreateCashSaleInput, userId?: string, companyId?: string,
) {
  const payload = await buildCashSalePayload(tenantId, input, companyId);
  // Number and posting in one transaction: a refused post takes no number.
  return await db.transaction(async (tx) => {
    await claimIdempotency(tx);
    await assertItemsInScope(tx, tenantId, companyId, input.lines.map((l) => l.itemId ?? null));
    const { txnNumber, warnings } = await documentNumbers.numberForNew(tenantId, 'cash_sale', input.txnNumber, {
      companyId, warnOnly: input.warnOnly === true, executor: tx,
    });
    const transaction = await ledger.postTransaction(tenantId, {
      ...payload, txnNumber, printLater: input.printLater === true,
    }, userId, companyId, tx);
    return { transaction, warnings };
  });
}

/** The header of a stored cash sale that its copy keeps (duplicateCashSale). */
export interface CashSaleCopySource {
  id: string;
  companyId: string | null;
  contactId: string | null;
  memo: string | null;
  subtotal: string | null;
  taxAmount: string | null;
  total: string | null;
  salesTaxId: string | null;
  paymentMethod: string | null;
  projectId: string | null;
  customerMessage: string | null;
  hideZeroLines: boolean | null;
  layoutId: string | null;
}

/**
 * The copy of a cash sale (sales receipt) that POST /transactions/:id/duplicate
 * posts. `lines` are the original's journal lines as that route copies them.
 *
 * The copy is a receipt of its own: it takes the next number of the company's
 * cash_sale counter, claimed in the same database transaction as the post (a
 * refused copy takes no number), the way a new receipt does (numberForNew).
 * It keeps the stored subtotal, tax and total, the sales tax, payment method,
 * project, memo, customer message, hide-zero-lines and the layout (unless the
 * layout is archived). It does not keep what belongs to the original alone:
 * its payment reference (a check or confirmation number), its print-later
 * mark, send history and header tags.
 */
export async function duplicateCashSale(
  tenantId: string, original: CashSaleCopySource, lines: JournalLineInput[],
  opts: { txnDate: string; userId?: string; companyId?: string },
) {
  const numberScope = opts.companyId ?? original.companyId ?? undefined;
  const paymentMethod = (PAYMENT_METHODS as readonly string[]).includes(original.paymentMethod ?? '')
    ? original.paymentMethod as PaymentMethod : undefined;
  return db.transaction(async (tx) => {
    const { txnNumber } = await documentNumbers.numberForNew(tenantId, 'cash_sale', undefined, {
      companyId: numberScope, executor: tx,
    });
    const copy = await ledger.postTransaction(tenantId, {
      txnType: 'cash_sale',
      txnNumber,
      txnDate: opts.txnDate,
      contactId: original.contactId || undefined,
      memo: original.memo || undefined,
      paymentMethod,
      subtotal: original.subtotal || undefined,
      taxAmount: original.taxAmount || undefined,
      total: original.total || undefined,
      // The copy keeps the original's sales tax (U-147), as an invoice copy does.
      salesTaxId: original.salesTaxId ?? null,
      // projects-v1 (RS3): an inactive project posts with a warning (Q-P47af).
      projectId: original.projectId ?? null,
      lines,
    }, opts.userId, opts.companyId, tx, { copy: true });
    const layoutId = await invoiceTemplates.clientDefaultLayoutId(tx, tenantId, { defaultInvoiceLayoutId: original.layoutId }, copy.companyId);
    const header = {
      customerMessage: original.customerMessage ?? null,
      hideZeroLines: original.hideZeroLines === true,
      ...(layoutId ? { layoutId } : {}),
    };
    await tx.update(transactions).set(header).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, copy.id)));
    return { ...copy, ...header };
  });
}

export async function updateCashSale(tenantId: string, txnId: string, input: CreateCashSaleInput, userId?: string, companyId?: string) {
  return (await updateCashSaleWithWarnings(tenantId, txnId, input, userId, companyId)).transaction;
}

/** Edit a cash sale; a sent txnNumber replaces the number (duplicate check as on create), absent keeps it. */
export async function updateCashSaleWithWarnings(
  tenantId: string, txnId: string, input: CreateCashSaleInput, userId?: string, companyId?: string,
) {
  const payload = await buildCashSalePayload(tenantId, input, companyId);
  const newNumber = input.txnNumber?.trim();
  // The ledger edit and the print-later mark commit together (U-113).
  return await db.transaction(async (tx) => {
    await claimIdempotency(tx);
    await assertItemsInScope(tx, tenantId, companyId, input.lines.map((l) => l.itemId ?? null));
    let warnings: documentNumbers.DocumentNumberWarning[] = [];
    if (newNumber) {
      warnings = await documentNumbers.checkDuplicate(tenantId, 'cash_sale', newNumber, {
        companyId, excludeId: txnId, warnOnly: input.warnOnly === true, executor: tx,
      });
    }
    const transaction = await ledger.updateTransaction(tenantId, txnId, {
      ...payload, ...(newNumber ? { txnNumber: newNumber } : {}),
      // item-groups-v1: this payload carries no groups, so a grouped sale is 409
      // GROUP_LINES_MISSING unless the caller says the lines sent are all it keeps.
      groupLinesComplete: input.groupLinesComplete,
    }, userId, companyId, tx);
    if (input.printLater !== undefined) await formsPrint.setPrintLater(tx, tenantId, txnId, input.printLater, companyId);
    return { transaction: { ...transaction, ...(input.printLater !== undefined ? { printLater: input.printLater } : {}) }, warnings };
  });
}
