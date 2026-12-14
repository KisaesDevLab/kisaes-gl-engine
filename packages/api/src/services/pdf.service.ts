// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import fs from 'fs';
import path from 'path';
import { eq, and } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
const Decimal = DecimalLib.default || DecimalLib;
import { db } from '../db/index.js';
import { companies, contacts, transactions, journalLines, accounts, items, projects } from '../db/schema/index.js';
import type { InvoiceLayoutColumns } from '../db/schema/templates.js';
import {
  columnCanHide, fieldFitsColumn, fieldFitsHeader, headerFitsForm, headerRequired, standardColumnWidth,
  type FormColumnKey, type FormDesign, type FormHeaderKey,
} from '@kis-books/shared';
import { AppError } from '../utils/errors.js';
import * as invoiceTemplateService from './invoice-template.service.js';
import { isDerivedRole } from './inventory-costing.service.js';

interface InvoicePdfData {
  company: {
    businessName: string;
    addressLine1: string | null;
    city: string | null;
    state: string | null;
    zip: string | null;
    phone: string | null;
    email: string | null;
    logoUrl: string | null;
  };
  customer: {
    displayName: string;
    billingLine1: string | null;
    billingCity: string | null;
    billingState: string | null;
    billingZip: string | null;
    email: string | null;
  };
  invoice: {
    txnNumber: string | null;
    txnDate: string;
    dueDate: string | null;
    paymentTerms: string | null;
    subtotal: string;
    taxAmount: string;
    total: string;
    amountPaid: string;
    balanceDue: string;
    memo: string | null;
    invoiceStatus: string | null;
    /** The customer's PO number (U-123), shown when the template's showPoNumber is on. */
    poNumber: string | null;
  };
  lines: Array<{
    description: string | null;
    quantity: string | null;
    unitPrice: string | null;
    amount: string;
    accountName: string;
    /** U-129: a percent discount prints its percent; a subtotal prints no quantity or rate. */
    kind?: 'line' | 'discount_percent' | 'subtotal' | 'group_header' | 'group_total' | 'group';
    discountPercent?: string | null;
    /** U-130: printed when the layout shows those columns. */
    serviceDate?: string | null;
    itemName?: string | null;
    /** U-340: the line's custom field values (custom-fields-v1), printed in a design's custom columns. */
    customValues?: Record<string, string | boolean> | null;
  }>;
  /** The line columns the invoice's layout prints (U-130); the amount always prints. */
  columns: InvoiceLayoutColumns;
  accentColor: string;
  footerText: string;
  showTerms: boolean;
  showPoNumber: boolean;
  documentType: 'Invoice' | 'Sales Receipt';
  /**
   * U-340 (form-layouts-v2): the layout's design. NULL prints the form as
   * before; a design sets the title, the header details and the columns
   * (order, labels, hidden), the font family and the nudge. The logo
   * position is the client's (this PDF prints no logo, as before).
   */
  design: FormDesign | null;
  formType: 'invoice' | 'sales_receipt';
  /** Sales receipts: printed as header details when the design shows them. */
  paymentMethod: string | null;
  referenceNumber: string | null;
  /**
   * U-340a (form-layouts-project-v1): the document's header project name
   * (projects-v1), printed when the design shows the `project` detail. It
   * prints as the name alone, as the customer prints by its name alone.
   */
  projectName: string | null;
  /** U-340: the custom fields the design names (by lower-case id) and the customer's values. */
  designFields: ReadonlyMap<string, invoiceTemplateService.DesignField>;
  customerValues: Record<string, string | boolean> | null;
}

async function gatherInvoiceData(tenantId: string, invoiceId: string): Promise<InvoicePdfData> {
  const txn = await db.query.transactions.findFirst({
    where: and(eq(transactions.tenantId, tenantId), eq(transactions.id, invoiceId)),
  });
  if (!txn || !['invoice', 'cash_sale'].includes(txn.txnType)) throw AppError.notFound('Invoice or cash sale not found');

  const company = await db.query.companies.findFirst({
    where: eq(companies.tenantId, tenantId),
  });
  if (!company) throw AppError.internal('Company not found');

  // Branding comes from the tenant's default invoice template (Settings →
  // Invoice Template). Falls back to the built-in defaults when none is set.
  // U-111: the invoice's company template (legacy tenant-wide fallback).
  // U-130: the invoice's own layout (layoutId), else the company default.
  const formType = txn.txnType === 'cash_sale' ? 'sales_receipt' as const : 'invoice' as const;
  const template = await invoiceTemplateService.layoutForDocument(tenantId, txn, formType);
  const columns = invoiceTemplateService.layoutColumns(template);
  const itemNames = new Map<string, string>();
  const itemName = async (itemId: string | null) => {
    if (!columns.item || !itemId) return null;
    if (!itemNames.has(itemId)) {
      const it = await db.query.items.findFirst({ where: and(eq(items.tenantId, tenantId), eq(items.id, itemId)) });
      itemNames.set(itemId, it?.name ?? '');
    }
    return itemNames.get(itemId) || null;
  };

  let customer = { displayName: 'Customer', billingLine1: null as string | null, billingCity: null as string | null, billingState: null as string | null, billingZip: null as string | null, email: null as string | null };
  let customerValues: Record<string, string | boolean> | null = null;
  if (txn.contactId) {
    const c = await db.query.contacts.findFirst({
      where: and(eq(contacts.tenantId, tenantId), eq(contacts.id, txn.contactId)),
    });
    if (c) {
      customer = c;
      customerValues = c.customValues ?? null;
    }
  }

  const lines = (await db.select().from(journalLines)
    // Void-reversal rows (rule 23) are GL artifacts — a voided invoice's
    // PDF should render the document as issued, not doubled lines.
    .where(and(
      eq(journalLines.tenantId, tenantId),
      eq(journalLines.transactionId, invoiceId),
      eq(journalLines.isVoidReversal, false),
    ))
    .orderBy(journalLines.lineOrder))
    // Derived costing lines (U-157: COGS and inventory relief) are not on the form.
    .filter((l) => !isDerivedRole(l.lineRole));

  // The form's own lines: the item lines (they carry a quantity, or a price
  // source when priced by invoice-pricing-v1, U-129; a negative one, such as
  // a discount, is a debit) and any other credit line. The A/R or deposit
  // line and the sales tax line are left out. hideZeroLines (U-123) leaves
  // $0 lines off. A subtotal line (price source 'none') posts $0 and prints
  // the sum of the form lines since the previous subtotal.
  const revenueLines: InvoicePdfData['lines'] = [];
  // A billable cost prints as one line (U-128, Q-P20w): its markup line adds
  // to the cost line, and the rate is amount / quantity.
  const billableRows = new Map<string, { row: InvoicePdfData['lines'][number]; qty: InstanceType<typeof Decimal> }>();
  const billableRate = (amount: InstanceType<typeof Decimal>, qty: InstanceType<typeof Decimal>) =>
    amount.dividedBy(qty).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
  let group = new Decimal(0);
  // Group items (item-groups-v1, re-review RS2): the header comes before its
  // members, so a pre-pass finds each group's amount (its members' sum), its
  // quantity, its rate (null unless amount / quantity ends within 4 places)
  // and whether it prints expanded.
  const groupFigures = new Map<number, { amount: InstanceType<typeof Decimal>; quantity: string; rate: string | null; expanded: boolean }>();
  for (const line of lines) {
    if (line.groupRole !== 'header' || line.groupKey === null) continue;
    const amount = lines.filter((m) => m.groupRole === 'member' && m.groupKey === line.groupKey)
      .reduce((s, m) => s.plus(new Decimal(m.credit || '0').minus(m.debit || '0')), new Decimal(0));
    const qty = new Decimal(line.groupQuantity || '1');
    const rate = amount.dividedBy(qty);
    groupFigures.set(line.groupKey, {
      amount, quantity: qty.toString(), rate: rate.decimalPlaces() <= 4 ? rate.toFixed(4) : null, expanded: line.groupPrintMembers !== false,
    });
  }
  let openGroupTotal: { key: number; row: InvoicePdfData['lines'][number] } | null = null;
  // An expanded group's total row prints after its last member.
  const flushGroupTotal = () => {
    if (!openGroupTotal) return;
    revenueLines.push(openGroupTotal.row);
    openGroupTotal = null;
  };
  for (const line of lines) {
    const posted = new Decimal(line.credit || '0').minus(line.debit || '0');
    if (line.lineRole === 'billable_markup' && line.billableSourceLineId) {
      const b = billableRows.get(line.billableSourceLineId);
      group = group.plus(posted);
      if (b) {
        const total = new Decimal(b.row.amount).plus(posted);
        b.row.amount = total.toFixed(4);
        b.row.unitPrice = billableRate(total, b.qty);
      }
      continue;
    }
    const isFormLine = line.quantity !== null || line.unitPriceSource !== null || posted.greaterThan(0);
    if (!isFormLine) continue;
    if (line.lineRole === 'billable_cost' && line.billableSourceLineId) {
      group = group.plus(posted);
      const qty = line.quantity && !new Decimal(line.quantity).isZero() ? new Decimal(line.quantity) : new Decimal(1);
      const account = await db.query.accounts.findFirst({
        where: and(eq(accounts.tenantId, tenantId), eq(accounts.id, line.accountId)),
      });
      const row: InvoicePdfData['lines'][number] = {
        description: line.description,
        quantity: qty.toString(),
        unitPrice: billableRate(posted, qty),
        amount: posted.toFixed(4),
        accountName: account?.name || 'Revenue',
        kind: 'line',
        discountPercent: null,
        serviceDate: line.serviceDate,
        itemName: await itemName(line.itemId),
        customValues: line.customValues ?? null,
      };
      billableRows.set(line.billableSourceLineId, { row, qty });
      revenueLines.push(row);
      continue;
    }
    // Group items (item-groups-v1; readers test group_role, re-review RS1/RS2).
    // A header is always printed, whatever its quantity, price source or
    // credit, and adds 0 to the running sum; every member adds its amount,
    // shown or hidden, so a later subtotal still covers the members.
    // Expanded (printMembers on): a header row with the description only, the
    // members, then a group total row printed like a subtotal. Collapsed: one
    // row with the group quantity, groupRate (blank when not exact) and
    // groupAmount; the members are not printed. hideZeroLines never drops a
    // header or a group total row.
    if (line.groupRole === 'header' && line.groupKey !== null) {
      // The group before this one closes first (back-to-back groups).
      flushGroupTotal();
      const g = groupFigures.get(line.groupKey)!;
      const base = {
        description: line.description, accountName: 'Group', discountPercent: null, serviceDate: line.serviceDate,
        itemName: await itemName(line.itemId), customValues: line.customValues ?? null,
      };
      if (g.expanded) {
        revenueLines.push({ ...base, quantity: null, unitPrice: null, amount: '0', kind: 'group_header' });
        openGroupTotal = { key: line.groupKey, row: { ...base, description: line.description ? `Total ${line.description}` : 'Group total',
          quantity: null, unitPrice: null, amount: g.amount.toFixed(4), kind: 'group_total', serviceDate: null, itemName: null, customValues: null } };
      } else {
        revenueLines.push({ ...base, quantity: g.quantity, unitPrice: g.rate, amount: g.amount.toFixed(4), kind: 'group' });
      }
      continue;
    }
    if (line.groupRole === 'member' && line.groupKey !== null) {
      group = group.plus(posted);
      if (!groupFigures.get(line.groupKey)?.expanded) continue;
      if (txn.hideZeroLines && posted.isZero()) continue;
      const account = await db.query.accounts.findFirst({
        where: and(eq(accounts.tenantId, tenantId), eq(accounts.id, line.accountId)),
      });
      revenueLines.push({
        description: line.description, quantity: line.quantity, unitPrice: line.unitPrice, amount: posted.toFixed(4),
        accountName: account?.name || 'Revenue', kind: line.discountPercent !== null ? 'discount_percent' : 'line',
        discountPercent: line.discountPercent, serviceDate: line.serviceDate, itemName: await itemName(line.itemId),
        customValues: line.customValues ?? null,
      });
      continue;
    }
    flushGroupTotal();
    const isSubtotal = line.unitPriceSource === 'none';
    const amount = isSubtotal ? group : posted;
    if (isSubtotal) group = new Decimal(0);
    else group = group.plus(posted);
    if (txn.hideZeroLines && amount.isZero()) continue;
    const account = await db.query.accounts.findFirst({
      where: and(eq(accounts.tenantId, tenantId), eq(accounts.id, line.accountId)),
    });
    revenueLines.push({
      description: line.description,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      amount: amount.toFixed(4),
      accountName: account?.name || (isSubtotal ? 'Subtotal' : 'Revenue'),
      kind: isSubtotal ? 'subtotal' : line.discountPercent !== null ? 'discount_percent' : 'line',
      discountPercent: line.discountPercent,
      serviceDate: isSubtotal ? null : line.serviceDate,
      itemName: isSubtotal ? null : await itemName(line.itemId),
      customValues: isSubtotal ? null : line.customValues ?? null,
    });
  }
  flushGroupTotal();
  // hideZeroLines covers a billable cost too (review nit 11), once its
  // markup is added: a cost that rounds to 0.00 with no markup prints nothing.
  if (txn.hideZeroLines) {
    const zero = new Set([...billableRows.values()].filter((b) => new Decimal(b.row.amount).isZero()).map((b) => b.row));
    if (zero.size > 0) revenueLines.splice(0, revenueLines.length, ...revenueLines.filter((r) => !zero.has(r)));
  }

  return {
    company: {
      businessName: company.businessName,
      addressLine1: company.addressLine1,
      city: company.city,
      state: company.state,
      zip: company.zip,
      phone: company.phone,
      email: company.email,
      logoUrl: company.logoUrl,
    },
    customer,
    invoice: {
      txnNumber: txn.txnNumber,
      txnDate: txn.txnDate,
      dueDate: txn.dueDate,
      paymentTerms: txn.paymentTerms,
      subtotal: txn.subtotal || '0',
      taxAmount: txn.taxAmount || '0',
      total: txn.total || '0',
      amountPaid: txn.amountPaid || '0',
      balanceDue: txn.balanceDue || txn.total || '0',
      // The printed message (U-123); invoices without one print the memo, as before.
      memo: txn.customerMessage || txn.memo,
      invoiceStatus: txn.invoiceStatus,
      poNumber: txn.poNumber,
    },
    lines: revenueLines,
    columns,
    accentColor: template?.accentColor || '#2563EB',
    footerText: invoiceTemplateService.resolveFooter(template, txn.txnType === 'cash_sale' ? 'cash_sale' : 'invoice'),
    showTerms: template?.showTerms ?? true,
    showPoNumber: template?.showPoNumber ?? false,
    documentType: txn.txnType === 'cash_sale' ? 'Sales Receipt' : 'Invoice',
    design: template?.design ?? null,
    formType,
    paymentMethod: txn.paymentMethod ?? null,
    referenceNumber: txn.referenceNumber ?? null,
    projectName: template?.design && txn.projectId
      ? (await db.select({ name: projects.name }).from(projects)
        .where(and(eq(projects.tenantId, tenantId), eq(projects.id, txn.projectId))))[0]?.name ?? null
      : null,
    designFields: template?.design
      ? await invoiceTemplateService.designFields(db, tenantId, txn.companyId, template.design)
      : new Map(),
    customerValues,
  };
}

// ─── Designed forms (U-340, form-layouts-v2) ───────────────────────

type PdfLine = InvoicePdfData['lines'][number];

const STANDARD_HEADER: Record<'invoice' | 'sales_receipt', FormHeaderKey[]> = {
  invoice: ['number', 'date', 'dueDate', 'terms', 'poNumber'],
  sales_receipt: ['number', 'date', 'paymentMethod', 'reference'],
};
const STANDARD_COLUMNS: FormColumnKey[] = ['item', 'description', 'serviceDate', 'quantity', 'rate', 'amount'];
const COLUMN_LABELS: Partial<Record<FormColumnKey, string>> = {
  item: 'Item', description: 'Description', serviceDate: 'Service Date', quantity: 'Qty', rate: 'Rate', amount: 'Amount',
};
const HEADER_LABELS: Partial<Record<FormHeaderKey, string>> = {
  date: 'Date', dueDate: 'Due Date', terms: 'Terms', poNumber: 'P.O. No.', paymentMethod: 'Payment Method', reference: 'Ref. No.',
  project: 'Project',
};

type DesignField = invoiceTemplateService.DesignField;
export type DesignedHeaderEntry =
  | { key: FormHeaderKey; label: string | null }
  | { key: 'custom'; field: DesignField; label: string | null };
export type DesignedColumn =
  | { key: FormColumnKey; label: string | null; widthTenthsMm: number | null }
  | { key: 'custom'; field: DesignField; label: string | null; widthTenthsMm: number | null };

/**
 * The header details a design prints, in order, with their labels. A custom
 * field prints when it is an active customer field (`fields`, by lower-case
 * id); others (archived, deleted, the wrong kind) are skipped quietly, the
 * same rule that counts them toward the limits.
 */
export function designedHeader(
  design: FormDesign, form: 'invoice' | 'sales_receipt', fields: ReadonlyMap<string, DesignField> = new Map(),
): DesignedHeaderEntry[] {
  type E = { key: FormHeaderKey | 'custom'; field?: DesignField; shown: boolean; label: string | null };
  const entries: E[] = design.headerFields
    ? design.headerFields.flatMap((h): E[] => {
      if (h.key) return headerFitsForm(h.key, form) ? [{ key: h.key, shown: h.shown !== false || headerRequired(h.key, form), label: h.label ?? null }] : [];
      const field = h.customFieldId ? fields.get(h.customFieldId.toLowerCase()) : undefined;
      return field && fieldFitsHeader(field) && !field.isArchived ? [{ key: 'custom', field, shown: h.shown !== false, label: h.label ?? null }] : [];
    })
    : STANDARD_HEADER[form].map((key) => ({ key, shown: true, label: null }));
  for (const key of STANDARD_HEADER[form]) {
    if (headerRequired(key, form) && !entries.some((e) => e.key === key)) entries.push({ key, shown: true, label: null });
  }
  const seen = new Set<string>();
  return entries
    .filter((e) => { const id = e.field ? `cf:${e.field.id}` : e.key; return e.shown && !seen.has(id) && !!seen.add(id); })
    .map((e) => (e.field ? { key: 'custom' as const, field: e.field, label: e.label } : { key: e.key as FormHeaderKey, label: e.label }));
}

/**
 * The columns a design prints, in order (money always; Description when Item
 * and Description are both off). A custom field prints when it is an active
 * line field shown on this form; others are skipped quietly.
 */
export function designedColumns(
  design: FormDesign, columns: InvoiceLayoutColumns, anyServiceDate: boolean,
  fields: ReadonlyMap<string, DesignField> = new Map(), form: 'invoice' | 'sales_receipt' = 'invoice',
): DesignedColumn[] {
  type E = { key: FormColumnKey | 'custom'; field?: DesignField; shown: boolean; label: string | null; width: number | null };
  const entries: E[] = design.columns
    ? design.columns.flatMap((c): E[] => {
      if (c.key) {
        return (STANDARD_COLUMNS as string[]).includes(c.key)
          ? [{ key: c.key, shown: c.shown !== false || !columnCanHide(c.key), label: c.label ?? null, width: c.widthTenthsMm ?? null }] : [];
      }
      const field = c.customFieldId ? fields.get(c.customFieldId.toLowerCase()) : undefined;
      return field && fieldFitsColumn(field, form) && !field.isArchived
        ? [{ key: 'custom', field, shown: c.shown !== false, label: c.label ?? null, width: c.widthTenthsMm ?? null }] : [];
    })
    : STANDARD_COLUMNS.map((key) => ({
      key, shown: key === 'amount' || columns[key as keyof InvoiceLayoutColumns] === true, label: null, width: null as number | null,
    }));
  if (!entries.some((e) => e.key === 'amount')) entries.push({ key: 'amount', shown: true, label: null, width: null });
  if (!entries.some((e) => (e.key === 'item' || e.key === 'description') && e.shown)) {
    const d = entries.find((e) => e.key === 'description');
    if (d) d.shown = true;
    else entries.unshift({ key: 'description', shown: true, label: null, width: null });
  }
  const seen = new Set<string>();
  return entries
    .filter((e) => {
      const id = e.field ? `cf:${e.field.id}` : e.key;
      return e.shown && (e.key !== 'serviceDate' || anyServiceDate) && !seen.has(id) && !!seen.add(id);
    })
    .map((e): DesignedColumn => (e.field
      ? { key: 'custom', field: e.field, label: e.label, widthTenthsMm: e.width ?? standardColumnWidth('custom', 'lines') }
      : {
        key: e.key as FormColumnKey, label: e.label,
        widthTenthsMm: e.key === 'description' ? null : (e.width ?? standardColumnWidth(e.key as FormColumnKey, 'lines')),
      }));
}

/** A custom field value as printed: yes/no fields as Yes or No; numbers, dates and text as stored (never as money). */
export function customValueText(field: DesignField, values: Record<string, string | boolean> | null | undefined): string {
  if (!values) return '';
  const v = values[field.id] ?? values[field.id.toLowerCase()];
  if (v === undefined || v === null) return '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return String(v);
}

function designedCell(key: FormColumnKey, l: PdfLine, showsItem: boolean, showsDescription: boolean): string {
  switch (key) {
    case 'serviceDate': return esc(l.serviceDate);
    case 'item': return esc(l.itemName || (showsDescription ? '' : l.description || l.accountName));
    case 'description': return esc(l.description || (showsItem && l.itemName ? '' : l.accountName));
    case 'quantity': return quantityCell(l);
    case 'rate': return rateCell(l);
    case 'amount': return amountCell(l);
    default: return '';
  }
}


/**
 * A line's quantity, rate and amount cells. A subtotal or a group total row
 * prints its amount only; a percent discount its percent as the rate; an
 * expanded group's header row its description only (item-groups-v1); a
 * collapsed group its quantity, rate (blank when not exact) and amount.
 */
function quantityCell(l: PdfLine): string {
  if (l.kind === 'subtotal' || l.kind === 'discount_percent' || l.kind === 'group_header' || l.kind === 'group_total') return '';
  return esc(l.quantity || '1');
}

function rateCell(l: PdfLine): string {
  if (l.kind === 'subtotal' || l.kind === 'group_header' || l.kind === 'group_total') return '';
  if (l.kind === 'group') return l.unitPrice === null ? '' : `$${fmt(l.unitPrice)}`;
  if (l.kind === 'discount_percent') return `${esc(new Decimal(l.discountPercent || '0').toString())}%`;
  return `$${fmt(l.unitPrice)}`;
}

function amountCell(l: PdfLine): string {
  return l.kind === 'group_header' ? '' : `$${fmt(l.amount)}`;
}

function fmt(val: string | null | undefined): string {
  return parseFloat(val || '0').toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function esc(text: string | null | undefined): string {
  if (!text) return '';
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderInvoiceHtml(data: InvoicePdfData): string {
  const { company: co, customer: cu, invoice: inv, lines, columns, footerText, showTerms, showPoNumber, documentType, design } = data;
  const accentColor = design?.accentColor || data.accentColor;

  // The line columns of the invoice's layout (U-130). Amount always prints.
  // With neither item nor description shown, the description column stays
  // so every line is named; a line with no description names its account.
  const cell = 'padding:8px;border-bottom:1px solid #e5e7eb';
  const showDescription = columns.description || !columns.item;
  let headers = [
    columns.serviceDate ? '<th style="width:80px">Service Date</th>' : '',
    columns.item ? '<th>Item</th>' : '',
    showDescription ? '<th>Description</th>' : '',
    columns.quantity ? '<th style="text-align:center;width:60px">Qty</th>' : '',
    columns.rate ? '<th style="text-align:right;width:90px">Rate</th>' : '',
    '<th style="text-align:right;width:90px">Amount</th>',
  ].join('');
  let lineRows = lines.map((l) => `
    <tr>
      ${columns.serviceDate ? `<td style="${cell}">${esc(l.serviceDate)}</td>` : ''}
      ${columns.item ? `<td style="${cell}">${esc(l.itemName || (showDescription ? '' : l.description || l.accountName))}</td>` : ''}
      ${showDescription ? `<td style="${cell}">${esc(l.description || (columns.item && l.itemName ? '' : l.accountName))}</td>` : ''}
      ${columns.quantity ? `<td style="${cell};text-align:center">${quantityCell(l)}</td>` : ''}
      ${columns.rate ? `<td style="${cell};text-align:right">${rateCell(l)}</td>` : ''}
      <td style="${cell};text-align:right">${amountCell(l)}</td>
    </tr>
  `).join('');

  // U-340: a designed form. Its columns, order, labels and hidden details;
  // amounts and totals always print.
  let title: string = documentType;
  let details = '';
  let fontFamily = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";
  let pageExtra = '';
  if (design) {
    title = design.title || documentType;
    const cols = designedColumns(design, columns, lines.some((l) => !!l.serviceDate), data.designFields, data.formType);
    const showsItem = cols.some((c) => c.key === 'item');
    const showsDescription = cols.some((c) => c.key === 'description');
    const align = (k: FormColumnKey | 'custom') => (k === 'quantity' ? 'center' : k === 'rate' || k === 'amount' ? 'right' : 'left');
    headers = cols.map((c) => `<th style="text-align:${align(c.key)}${c.widthTenthsMm ? `;width:${c.widthTenthsMm / 10}mm` : ''}">`
      + `${esc(c.label ?? (c.key === 'custom' ? c.field.name : COLUMN_LABELS[c.key] ?? c.key))}</th>`).join('');
    lineRows = lines.map((l) => `
    <tr>${cols.map((c) => `<td style="${cell};text-align:${align(c.key)}">${c.key === 'custom'
      ? esc(customValueText(c.field, l.customValues))
      : designedCell(c.key, l, showsItem, showsDescription)}</td>`).join('')}</tr>
  `).join('');
    const value = (k: FormHeaderKey): string | null => {
      switch (k) {
        case 'date': return inv.txnDate;
        case 'dueDate': return inv.dueDate;
        case 'terms': return inv.paymentTerms ? inv.paymentTerms.replace(/_/g, ' ').replace(/\b\w/g, (ch: string) => ch.toUpperCase()) : null;
        case 'poNumber': return inv.poNumber;
        case 'paymentMethod': return data.paymentMethod ? data.paymentMethod.replace(/_/g, ' ').replace(/\b\w/g, (ch: string) => ch.toUpperCase()) : null;
        case 'reference': return data.referenceNumber;
        case 'project': return data.projectName;
        default: return null;
      }
    };
    details = designedHeader(design, data.formType, data.designFields).map((e) => {
      if (e.key === 'custom') {
        const v = customValueText(e.field, data.customerValues);
        return v ? `<div class="detail">${esc(e.label ?? e.field.name)}: ${esc(v)}</div>` : '';
      }
      const { key, label } = e;
      if (key === 'number') {
        return inv.txnNumber ? `<div class="detail"><strong>${esc(label ?? `${title} #`)}${label ? ' ' : ''}${esc(inv.txnNumber)}</strong></div>` : '';
      }
      const v = value(key);
      return v ? `<div class="detail">${esc(label ?? HEADER_LABELS[key] ?? key)}: ${esc(v)}</div>` : '';
    }).join('\n    ');
    if (design.font === 'serif') fontFamily = "'IBM Plex Serif',Georgia,'Times New Roman',serif";
    else fontFamily = "'IBM Plex Sans','Segoe UI',Roboto,Helvetica,Arial,sans-serif";
    const nx = design.nudge?.xTenthsMm ?? 0;
    const ny = design.nudge?.yTenthsMm ?? 0;
    if (nx !== 0 || ny !== 0) pageExtra = `;transform:translate(${nx / 10}mm,${ny / 10}mm)`;
  }

  // Layout designed for #9 double-window envelope:
  // Upper window: ~0.5" from left, ~0.5" from top, 3.5"×1" — company return address
  // Lower window: ~0.5" from left, ~2.125" from top, 3.5"×1" — recipient address
  // Page margins: 0.5" all sides (set in generateInvoicePdf)

  // Accent color is tenant-customizable (Settings → Invoice Template). It's
  // stored hex-validated, but still goes through esc() so the CSS context
  // stays safe regardless — a hostile value like `red}body{...}` would
  // otherwise escape the rule.
  const accentSafe = esc(accentColor);
  const termsLabel = inv.paymentTerms ? inv.paymentTerms.replace(/_/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase()) : '';

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>
  body{font-family:${fontFamily};margin:0;padding:0;color:#111827;font-size:13px;line-height:1.4}
  .page{padding:0.5in${pageExtra}}

  /* Return address block — positioned for upper envelope window */
  .return-address{height:0.875in;width:3.5in;padding:0;font-size:11px;line-height:1.35}
  .return-address .company-name{font-weight:700;font-size:13px;color:${accentSafe}}

  /* Spacer between address blocks to align with lower window */
  .address-spacer{height:0.25in}

  /* Recipient address block — positioned for lower envelope window */
  .recipient-address{height:0.875in;width:3.5in;padding:0;font-size:12px;line-height:1.35}

  /* Invoice title and details — floated right at top */
  .invoice-header{float:right;text-align:right;margin-top:0}
  .invoice-header h2{font-size:26px;margin:0 0 6px;color:${accentSafe};text-transform:uppercase;letter-spacing:1px}
  .invoice-header .detail{font-size:12px;color:#374151;margin:2px 0}

  .clear{clear:both}

  /* Content below the address area */
  .content{margin-top:0.3in}

  table{width:100%;border-collapse:collapse;margin-bottom:16px}
  thead th{background:${accentSafe};color:white;padding:8px;text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:0.5px}
  tbody td{padding:7px 8px;border-bottom:1px solid #e5e7eb;font-size:12px}

  .totals{width:280px;margin-left:auto}
  .totals tr td{padding:3px 8px;font-size:12px}
  .totals .total{font-size:16px;font-weight:bold;border-top:2px solid ${accentSafe}}

  .footer{margin-top:30px;text-align:center;color:#6b7280;font-size:11px;border-top:1px solid #e5e7eb;padding-top:15px}
  .notes{margin-top:16px;padding:10px;background:#f9fafb;border-radius:6px;font-size:11px}

  .remit-stub{margin-top:24px;border-top:2px dashed #d1d5db;padding-top:16px}
  .remit-stub h3{font-size:11px;text-transform:uppercase;color:#6b7280;margin:0 0 8px;letter-spacing:0.5px}
  .remit-table{width:100%;font-size:12px}
  .remit-table td{padding:3px 0}

  @media print{body{padding:0}.page{padding:0.5in}}
</style></head>
<body>
<div class="page">
  <!-- Invoice title block — top right. Every user-controllable field is
       routed through esc() — the document is rendered by Puppeteer with
       --no-sandbox and network access, so stored XSS here would let a
       malicious invoice-data value exfiltrate the document during render. -->
  <div class="invoice-header">
    <h2>${esc(title)}</h2>
    ${design ? details : `${inv.txnNumber ? `<div class="detail"><strong>${esc(documentType)} #${esc(inv.txnNumber)}</strong></div>` : ''}
    <div class="detail">Date: ${esc(inv.txnDate)}</div>
    ${inv.dueDate ? `<div class="detail">Due Date: ${esc(inv.dueDate)}</div>` : ''}
    ${showTerms && inv.paymentTerms ? `<div class="detail">Terms: ${esc(termsLabel)}</div>` : ''}
    ${showPoNumber && inv.poNumber ? `<div class="detail">P.O. No.: ${esc(inv.poNumber)}</div>` : ''}`}
  </div>

  <!-- Return address — upper envelope window -->
  <div class="return-address">
    <div class="company-name">${esc(co.businessName)}</div>
    ${co.addressLine1 ? `<div>${esc(co.addressLine1)}</div>` : ''}
    ${co.city ? `<div>${esc([co.city, co.state, co.zip].filter(Boolean).join(', '))}</div>` : ''}
    ${co.phone ? `<div>${esc(co.phone)}</div>` : ''}
  </div>

  <div class="address-spacer"></div>

  <!-- Recipient address — lower envelope window -->
  <div class="recipient-address">
    <div><strong>${esc(cu.displayName)}</strong></div>
    ${cu.billingLine1 ? `<div>${esc(cu.billingLine1)}</div>` : ''}
    ${cu.billingCity ? `<div>${esc([cu.billingCity, cu.billingState, cu.billingZip].filter(Boolean).join(', '))}</div>` : ''}
  </div>

  <div class="clear"></div>

  <!-- Line items -->
  <div class="content">
    <table>
      <thead>
        <tr>${headers}</tr>
      </thead>
      <tbody>${lineRows}</tbody>
    </table>

    <table class="totals">
      <tr><td>Subtotal</td><td style="text-align:right">$${fmt(inv.subtotal)}</td></tr>
      ${parseFloat(inv.taxAmount) > 0 ? `<tr><td>Tax</td><td style="text-align:right">$${fmt(inv.taxAmount)}</td></tr>` : ''}
      <tr class="total"><td>Total Due</td><td style="text-align:right">$${fmt(inv.total)}</td></tr>
      ${parseFloat(inv.amountPaid) > 0 ? `<tr><td>Amount Paid</td><td style="text-align:right">($${fmt(inv.amountPaid)})</td></tr>` : ''}
      ${parseFloat(inv.amountPaid) > 0 ? `<tr style="font-weight:bold"><td>Balance Due</td><td style="text-align:right">$${fmt(inv.balanceDue)}</td></tr>` : ''}
    </table>

    ${inv.memo ? `<div class="notes"><strong>Notes:</strong> ${esc(inv.memo)}</div>` : ''}

    <!-- Payment remittance stub -->
    <div class="remit-stub">
      <h3>Please detach and return with payment</h3>
      <table class="remit-table">
        <tr>
          <td style="width:50%">
            <strong>${esc(co.businessName)}</strong><br>
            ${inv.txnNumber ? `${esc(design ? title : documentType)} #${esc(inv.txnNumber)}` : ''}
          </td>
          <td style="text-align:right">
            <strong>Amount Due: $${fmt(parseFloat(inv.amountPaid) > 0 ? inv.balanceDue : inv.total)}</strong><br>
            ${inv.dueDate ? `Due: ${esc(inv.dueDate)}` : ''}
          </td>
        </tr>
        <tr>
          <td>Customer: ${esc(cu.displayName)}</td>
          <td style="text-align:right">Amount Enclosed: _______________</td>
        </tr>
      </table>
    </div>

    <div class="footer">${esc(footerText)}</div>
  </div>
</div>
</body>
</html>`;
}

export async function generateInvoicePdf(tenantId: string, invoiceId: string): Promise<Buffer> {
  const data = await gatherInvoiceData(tenantId, invoiceId);
  const html = renderInvoiceHtml(data);
  return htmlToPdfBuffer(html, {
    format: 'Letter',
    margin: { top: '0.5in', bottom: '0.5in', left: '0.5in', right: '0.5in' },
  });
}

export async function getInvoiceHtml(tenantId: string, invoiceId: string): Promise<string> {
  const data = await gatherInvoiceData(tenantId, invoiceId);
  return renderInvoiceHtml(data);
}

// ─── Shared Puppeteer helper ──────────────────────────────────────
//
// Centralizes Chromium launch and `page.pdf()` so every PDF in the app
// goes through the same code path.
//
// IMPORTANT: errors are NOT caught here. The previous version had a
// `try/catch` that returned the raw HTML as a Buffer when Puppeteer
// failed — combined with `Content-Type: application/pdf` in the routes
// this produced files that PDF readers display as garbage. Silent data
// corruption is worse than a 500. If Chromium isn't reachable, let the
// error propagate to the global error handler so the user sees an
// actionable failure.

interface PdfOptions {
  format?: 'Letter' | 'A4';
  margin?: { top: string; bottom: string; left: string; right: string };
}

async function htmlToPdfBuffer(html: string, opts: PdfOptions = {}): Promise<Buffer> {
  const puppeteer = await import('puppeteer');
  const browser = await puppeteer.default.launch({
    headless: true,
    // --no-sandbox / --disable-setuid-sandbox are required when running
    // Chromium as root inside a container. The image installs Chromium
    // from apk; PUPPETEER_EXECUTABLE_PATH (set in the Dockerfile) tells
    // puppeteer where it lives. We also pass it explicitly so dev
    // environments without the env var still work.
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    executablePath: process.env['PUPPETEER_EXECUTABLE_PATH'] || undefined,
  });
  try {
    const page = await browser.newPage();
    // Defense-in-depth for stored XSS in user-supplied invoice data (memo,
    // billing address, txn number, etc.). Even though every interpolation in
    // the HTML generator routes through esc(), a future edit might miss one.
    // Disabling JS + blocking all non-data network requests means even a
    // successful injection cannot exfiltrate anything during rendering.
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      // Allow the inline HTML we injected (about:blank / data:) and refuse
      // everything else. Puppeteer issues file:// lookups for some fonts —
      // we aren't using remote fonts, so blanket-deny network protocols.
      if (url.startsWith('data:') || url.startsWith('about:') || url.startsWith('file:')) {
        req.continue();
      } else {
        req.abort();
      }
    });
    await page.setContent(html, { waitUntil: 'load' });
    const pdfBuffer = await page.pdf({
      format: opts.format || 'Letter',
      margin: opts.margin || { top: '0.5in', bottom: '0.5in', left: '0.5in', right: '0.5in' },
      printBackground: true,
    });
    return Buffer.from(pdfBuffer);
  } finally {
    // Ensure the browser is always closed even if pdf() throws, so we
    // don't leak Chromium processes inside the container.
    await browser.close();
  }
}
