// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import * as projectsSvc from './projects.service.js';
import { exemptionWarnings } from './tax-exemptions.service.js';
import { eq, and, inArray } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
const Decimal = DecimalLib.default || DecimalLib;
import type { CreateInvoiceInput, RecordPaymentInput } from '@kis-books/shared';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import {
  transactions, accounts, companies, contacts, items, tags, transactionTags, journalLines,
} from '../db/schema/index.js';
import type { DocumentSendMethod } from '../db/schema/document-send-events.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import * as ledger from './ledger.service.js';
import * as costing from './inventory-costing.service.js';
import * as salesTaxSvc from './sales-tax.service.js';
import { addCalendarDays, isCalendarDate } from '../utils/calendar-date.js';
import * as documentNumbers from './document-number.service.js';
import * as formsPrint from './forms-print.service.js';
import { claimIdempotency, recordIdempotentEntity } from './idempotency.service.js';
import { resolveBillTerms, type ResolvedBillTerms } from './bill.service.js';
import { computeInvoice, type InvoiceComputeResult, type SalesItemType } from '../utils/invoice-compute.js';
import { loadPricingLevel } from './price-levels.service.js';
import { getBalances } from './contacts.service.js';
import { env } from '../config/env.js';
import { deriveHeaderTags } from './tags/derive-header-tags.js';
import { listSendHistory, recordSendEvent } from './document-send.service.js';
import * as billing from './billable-costs.service.js';
import * as invoiceTemplates from './invoice-template.service.js';
import * as historicalEdit from './imports/historical-edit.js';
import { activeLinksForInvoice, assertMarkupAccount, lockSourceTransactions, releaseBilledCosts } from './billable-links.js';
import { billableFigures, parseMarkupPercent, type BillableFigures } from '../utils/invoice-compute.js';

// Calendar arithmetic (U-86, review S3): the old `new Date(d).setDate(+n)`
// worked in local time, so in a US time zone a term window crossing the
// March DST change came out a day early. Kept for older callers; invoices
// resolve their terms with resolveInvoiceTerms (U-125).
export function computeDueDate(txnDate: string, terms: string | undefined): string | undefined {
  if (!terms) return undefined;
  if (terms === 'due_on_receipt') return txnDate;
  // Invoice dates are not schema-checked as YYYY-MM-DD; use the calendar
  // day they start with (a date-time keeps its date, as before).
  const day = txnDate.slice(0, 10);
  if (!isCalendarDate(day)) return undefined;
  switch (terms) {
    case 'net_15': return addCalendarDays(day, 15);
    case 'net_30': return addCalendarDays(day, 30);
    case 'net_60': return addCalendarDays(day, 60);
    case 'net_90': return addCalendarDays(day, 90);
    default: return undefined;
  }
}

// Invoice numbers (U-111): the company's counter (document-number.service
// claims it with one UPDATE ... RETURNING on the request's company row; it
// used to advance every company of the tenant). A typed number leaves the
// counter alone and is checked for duplicates among the company's invoices:
// 409 DOCUMENT_NUMBER_IN_USE, or a warning with warnOnly. There is no DB
// unique index on txn_number (numbers are informational by design).

async function getSystemAccount(executor: DbOrTx, tenantId: string, systemTag: string): Promise<string> {
  const [account] = await executor.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.systemTag, systemTag)))
    .limit(1);
  if (!account) throw AppError.internal(`System account '${systemTag}' not found. Seed COA first.`);
  return account.id;
}

/**
 * The request's company row (U-122, U-124): its default sales tax rate and
 * payment terms. Without a company (MCP, older callers) the tenant's first
 * company, as before.
 */
export async function loadSalesCompany(executor: DbOrTx, tenantId: string, companyId?: string | null) {
  if (companyId) {
    const [row] = await executor.select().from(companies)
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId))).limit(1);
    if (row) return row;
  }
  const [first] = await executor.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  return first ?? null;
}

/** The request company's default sales tax rate (fraction string, "0" when unset). */
export async function getDefaultTaxRate(executor: DbOrTx, tenantId: string, companyId?: string | null): Promise<string> {
  return (await loadSalesCompany(executor, tenantId, companyId))?.defaultSalesTaxRate || '0';
}

function scopeError(message: string): AppError {
  return AppError.badRequest(message, 'VALIDATION_ERROR');
}

/** The invoice's customer: this tenant's, and of the company (or of none). */
async function loadCustomer(executor: DbOrTx, tenantId: string, contactId: string, companyId?: string | null) {
  const [row] = await executor.select().from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId))).limit(1);
  if (!row || ledger.inOtherCompany(row, companyId)) throw scopeError('Customer not found');
  return row;
}

/** Header tags must be this tenant's and of the company (or of none). */
async function assertTagsInScope(executor: DbOrTx, tenantId: string, companyId: string | null | undefined, tagIds: string[] | undefined) {
  const ids = [...new Set(tagIds ?? [])];
  if (ids.length === 0) return;
  const rows = await executor.select({ id: tags.id, companyId: tags.companyId }).from(tags)
    .where(and(eq(tags.tenantId, tenantId), inArray(tags.id, ids)));
  if (rows.length !== ids.length || rows.some((r) => ledger.inOtherCompany(r, companyId))) {
    throw scopeError('One or more tags do not belong to this company');
  }
}

type InvoiceLineInput = CreateInvoiceInput['lines'][number];

interface ResolvedInvoiceLine {
  accountId: string;
  itemId: string | null;
  /** U-161: the unit quantity and unitPrice are in (null = the base unit). */
  unitId?: string | null;
  itemType: SalesItemType | null;
  description?: string;
  quantity?: string;
  unitPrice?: string;
  discountPercent?: string;
  isTaxable: boolean;
  taxRate?: string;
  /** U-147: the request's code, the item's code, and the code resolved for the document's sales tax. */
  taxCodeId?: string | null;
  itemTaxCodeId?: string | null;
  taxCode?: salesTaxSvc.DocTaxCode | null;
  tagId?: string | null;
  serviceDate: string | null;
  /** Custom line values as sent (custom-fields-v1); the ledger checks them. */
  customValues?: Record<string, string | boolean | null> | null;
  /** projects-v1: the line's project as sent; the ledger stamps the header project (400 PROJECT_MISMATCH when it differs). */
  projectId?: string | null;
  /** Group items (item-groups-v1): the line's group as sent; the header's quantity and print choice. */
  group?: { key: number; role: 'header' | 'member' } | null;
  groupQuantity?: string;
  printMembers?: boolean;
  item: { id: string; type: SalesItemType; unitPrice: string | null; discountPercent: string | null } | null;
  /** A billable cost line (U-128): the cost it bills, filled in by resolveBillableLines. */
  bill: {
    sourceLineId: string;
    markupPercent?: string;
    source?: billing.BillableSource;
    figures?: BillableFigures;
    markupAccountId?: string | null;
    existingLinkId?: string | null;
  } | null;
}

function billableError(message: string, code: string, details?: Record<string, unknown>): AppError {
  return AppError.badRequest(message, code, details);
}

/**
 * Lines with their item defaults (U-123): an item of the company supplies
 * the income account when accountId is omitted and the taxable flag when
 * isTaxable is omitted. Without an item an omitted flag is false (as the
 * schema default was). The item's kind, price and discount percent go to
 * the pricing step (U-129).
 */
async function resolveInvoiceLines(
  executor: DbOrTx, tenantId: string, companyId: string | null | undefined, lines: readonly InvoiceLineInput[],
): Promise<ResolvedInvoiceLine[]> {
  const ids = [...new Set(lines.filter((l) => !l.billableSourceLineId).map((l) => l.itemId).filter((v): v is string => !!v))];
  const rows = ids.length === 0 ? [] : await executor.select().from(items)
    .where(and(eq(items.tenantId, tenantId), inArray(items.id, ids)));
  if (rows.length !== ids.length || rows.some((r) => ledger.inOtherCompany(r, companyId))) {
    throw scopeError('One or more line items do not belong to this company');
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  const seen = new Set<string>();
  return lines.map((l, i) => {
    // A billable cost (U-128): item, quantity and price come from the cost;
    // the income account is the owner's pick, required (Q-P20p).
    if (l.billableSourceLineId) {
      if (l.itemId || l.quantity !== undefined || l.unitPrice !== undefined || l.discountPercent !== undefined) {
        throw billableError(`lines[${i}]: a billable cost's item, quantity and price come from the cost; don't send them`,
          'BILLABLE_FIELDS_READONLY', { line: i });
      }
      if (!l.accountId) {
        throw billableError(`lines[${i}] needs the income account the cost is billed to (accountId)`, 'BILLABLE_INCOME_ACCOUNT_REQUIRED', { line: i });
      }
      if (seen.has(l.billableSourceLineId)) {
        throw billableError('The same cost appears twice on this invoice', 'BILLABLE_DUPLICATE_LINE', { sourceLineId: l.billableSourceLineId });
      }
      seen.add(l.billableSourceLineId);
      parseMarkupPercent(l.markupPercent, `lines[${i}].markupPercent`);
      return {
        accountId: l.accountId, itemId: null, itemType: null, description: l.description,
        isTaxable: l.isTaxable ?? true, taxRate: l.taxRate, taxCodeId: l.taxCodeId ?? null, tagId: l.tagId, serviceDate: l.serviceDate ?? null,
        customValues: l.customValues, projectId: l.projectId, item: null, bill: { sourceLineId: l.billableSourceLineId, markupPercent: l.markupPercent },
      };
    }
    const item = l.itemId ? byId.get(l.itemId) : undefined;
    const accountId = l.accountId ?? item?.incomeAccountId;
    if (!accountId) throw scopeError(`lines[${i}] needs an accountId or an itemId`);
    const itemType = (item?.itemType ?? null) as SalesItemType | null;
    // U-161: a line in a unit sends its price in that unit (GET /items unitPrices gives the default).
    if (l.unitId && (l.unitPrice === undefined || l.unitPrice === null)) {
      throw AppError.badRequest(`lines[${i}]: a line with unitId needs unitPrice (the price per unit; GET /items unitPrices has the default)`, 'VALIDATION_ERROR', { lineIndex: i, field: 'unitPrice' });
    }
    return {
      accountId,
      itemId: item?.id ?? null,
      unitId: l.unitId ?? null,
      itemType,
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      discountPercent: l.discountPercent,
      // A subtotal line is never taxed (U-129), nor a group header (U-339).
      isTaxable: itemType === 'subtotal' || itemType === 'group' ? false : l.isTaxable ?? (item ? item.isTaxable !== false : false),
      taxRate: l.taxRate,
      taxCodeId: l.taxCodeId ?? null,
      itemTaxCodeId: item?.taxCodeId ?? null,
      tagId: l.tagId,
      serviceDate: l.serviceDate ?? null,
      customValues: l.customValues,
      projectId: l.projectId,
      group: l.group ?? null,
      groupQuantity: l.groupQuantity,
      printMembers: l.printMembers,
      item: item ? { id: item.id, type: itemType!, unitPrice: item.unitPrice, discountPercent: item.discountPercent } : null,
      bill: null,
    };
  });
}

interface BillingContext {
  /** The invoice being edited (or previewed as an edit); null on POST. */
  invoiceId: string | null;
  /** Take the source row locks in this transaction (POST / PUT). */
  lockTx?: Tx;
  /** Sources of the invoice's current links, locked with the requested ones. */
  alsoLockTxnIds?: string[];
  /** Preview: report costs another invoice holds per line instead of refusing. */
  preview?: boolean;
  /**
   * projects-v1 (Q-P47ab): the invoice's project as it will be saved (an edit's
   * kept project included). A cost with a project other than this one is 400
   * PROJECT_MISMATCH; a cost with no project bills on any invoice of the customer.
   */
  projectId?: string | null;
}

/**
 * The billable lines' costs (U-128 rule 1, rules 5-7): loaded (and locked,
 * in id order, on POST / PUT) and checked; the figures come from the
 * locked cost line, never from the request or a preview. The markup
 * account: the link's when this invoice already bills the cost (kept on
 * every edit), else the company's (400 MARKUP_ACCOUNT_REQUIRED when a
 * markup has none).
 */
async function resolveBillableLines(
  executor: DbOrTx, tenantId: string, companyId: string | null | undefined, customerId: string,
  company: { billableMarkupAccountId: string | null } | null, lines: ResolvedInvoiceLine[], ctx: BillingContext,
) {
  const ids = lines.flatMap((l) => (l.bill ? [l.bill.sourceLineId] : []));
  if (ids.length === 0) {
    if (ctx.lockTx && ctx.alsoLockTxnIds?.length) await lockSourceTransactions(ctx.lockTx, tenantId, ctx.alsoLockTxnIds);
    return new Map<string, { invoiceId: string | null; invoiceNumber: string | null }>();
  }
  const sources = await billing.loadBillableSources(executor, tenantId, ids, { lockTx: ctx.lockTx, alsoLockTxnIds: ctx.alsoLockTxnIds });
  const { alreadyBilled } = billing.checkBillableSources(sources, ids, {
    contactId: customerId, invoiceId: ctx.invoiceId, companyId, reportBilled: ctx.preview,
  });
  let settingChecked = false;
  for (const [i, l] of lines.entries()) {
    if (!l.bill) continue;
    const s = sources.get(l.bill.sourceLineId)!;
    const costProject = (s.line as { projectId?: string | null }).projectId ?? null;
    if (costProject && costProject !== (ctx.projectId ?? null)) {
      throw projectsSvc.projectMismatch({ line: i, sourceLineId: l.bill.sourceLineId, projectId: costProject, invoiceProjectId: ctx.projectId ?? null, reason: 'billed_cost' });
    }
    const cost = new Decimal(s.line.debit || '0').minus(s.line.credit || '0');
    const figures = billableFigures(cost.toFixed(4), s.line.quantity, l.bill.markupPercent, `lines[${i}]`);
    const ours = s.link && ctx.invoiceId !== null && s.link.invoiceId === ctx.invoiceId ? s.link : null;
    const markupAccountId = ours?.markupAccountId ?? company?.billableMarkupAccountId ?? null;
    const hasMarkup = !new Decimal(figures.markupAmount).isZero();
    if (hasMarkup && !markupAccountId) {
      throw billableError('Set the account markups post to (company settings) before billing a cost with a markup.',
        'MARKUP_ACCOUNT_REQUIRED', { line: i });
    }
    // A new markup posts to the company setting: checked again now, since the
    // account may have been deactivated, merged or retyped since it was saved
    // (review S-4). A kept link keeps its stored account.
    if (hasMarkup && !ours?.markupAccountId && !settingChecked) {
      await assertMarkupAccount(executor, tenantId, companyId, markupAccountId!);
      settingChecked = true;
    }
    l.bill = { ...l.bill, source: s, figures, markupAccountId, existingLinkId: ours?.id ?? null };
    if (l.description === undefined) l.description = s.line.description ?? undefined;
    if (!l.serviceDate) l.serviceDate = s.txn.txnDate;
  }
  return alreadyBilled;
}

const money4 = (v: string) => new Decimal(v).toFixed(4);
/** A signed amount as a journal side: positive credits, negative debits (or the reverse). */
function side(amount: string, positive: 'debit' | 'credit'): { debit: string; credit: string } {
  const d = new Decimal(amount);
  const abs = d.abs().toFixed(4);
  const other = positive === 'debit' ? 'credit' : 'debit';
  return d.isNegative() ? { [positive]: '0', [other]: abs } as { debit: string; credit: string }
    : { [positive]: abs, [other]: '0' } as { debit: string; credit: string };
}

/**
 * The invoice's journal lines from the computed figures (U-122): each line
 * credits its income account (a negative line debits it), A/R is debited
 * the total, Sales Tax Payable credited the tax. Line tax amounts are the
 * document tax's allocation, so they sum to the tax line exactly.
 */
async function buildInvoiceJournal(
  executor: DbOrTx, tenantId: string, lines: ResolvedInvoiceLine[], computed: InvoiceComputeResult,
  opts: { headAccountId?: string; reverse?: boolean } = {},
) {
  const arAccountId = opts.headAccountId ?? await getSystemAccount(executor, tenantId, 'accounts_receivable');
  const journal: ledger.PostTransactionInput['lines'] = [
    { accountId: arAccountId, ...side(computed.total, 'debit') },
    ...lines.flatMap((l, i): ledger.PostTransactionInput['lines'] => {
      const c = computed.lines[i]!;
      // A billable cost (U-128 rule 6): the cost line credits the line's own
      // income account for the cost and carries the line's tax; the markup
      // line (when not 0) credits the markup account, tax 0. One visible
      // line (Q-P20w): GET /invoices/:id billableCosts joins them again.
      if (l.bill?.figures && l.bill.source) {
        const f = l.bill.figures;
        const src = l.bill.source.line;
        const common = {
          description: l.description, isTaxable: c.isTaxable, taxRate: c.taxRate, taxCodeId: l.taxCode?.id ?? null, tagId: l.tagId,
          serviceDate: l.serviceDate, unitPriceSource: 'billable_cost', billableSourceLineId: l.bill.sourceLineId,
          customValues: l.customValues,
          projectId: l.projectId,
        };
        const costLine = {
          accountId: l.accountId, ...side(f.costAmount, 'credit'), ...common,
          itemId: src.itemId, quantity: src.quantity ?? undefined, unitPrice: src.unitPrice ?? undefined,
          taxAmount: money4(c.taxAmount), lineRole: 'billable_cost',
        };
        if (new Decimal(f.markupAmount).isZero()) return [costLine];
        return [costLine, {
          accountId: l.bill.markupAccountId!, ...side(f.markupAmount, 'credit'), ...common,
          taxAmount: '0', lineRole: 'billable_markup',
        }];
      }
      return [{
        accountId: l.accountId,
        // A subtotal line's amount is shown only; it posts $0 (U-129), as a group header (U-339).
        ...side(c.itemType === 'subtotal' || c.unitPriceSource === 'group' ? '0' : c.amount, 'credit'),
        description: l.description,
        itemId: l.itemId,
        ...(l.unitId ? { unitId: l.unitId } : {}),
        // The figures the pricing step used (U-129): a discount line keeps
        // its percent, a subtotal line posts $0 with no quantity or price.
        quantity: c.quantity ?? undefined,
        unitPrice: c.unitPrice ?? undefined,
        discountPercent: c.discountPercent,
        unitPriceSource: c.unitPriceSource,
        isTaxable: c.isTaxable,
        taxRate: c.taxRate,
        taxCodeId: l.taxCode?.id ?? null,
        taxAmount: money4(c.taxAmount),
        // ADR 0XX — invoice revenue lines carry the user-selected tag.
        // AR and sales-tax lines remain untagged (internal postings).
        tagId: l.tagId,
        serviceDate: l.serviceDate,
        customValues: l.customValues,
        projectId: l.projectId,
        // Group items (U-339): the group on every line of it; the header's quantity and print snapshot.
        ...(l.group ? { group: l.group } : {}),
        ...(l.group?.role === 'header' ? { groupQuantity: c.groupQuantity ?? '1', ...(l.printMembers !== undefined ? { printMembers: l.printMembers } : {}) } : {}),
      }];
    }),
  ];
  if (!new Decimal(computed.taxTotal).isZero()) {
    const taxAccountId = await getSystemAccount(executor, tenantId, 'sales_tax_payable');
    journal.push({ accountId: taxAccountId, ...side(computed.taxTotal, 'credit'), description: 'Sales Tax' });
  }
  // U-138 / U-143: a credit memo posts the mirror image (Dr income, Dr tax,
  // Cr A/R); a sales receipt debits its deposit account instead of A/R.
  if (opts.reverse) return journal.map((l) => ({ ...l, debit: l.credit, credit: l.debit }));
  return journal;
}

/**
 * Invoice terms (U-125, invoice-terms-v1): the invoice's paymentTerms, else
 * the client's default, else the company's; codes from PAYMENT_TERMS
 * (net 10/15/30/45/60/90, due on receipt, discount terms, custom with
 * termsDays). An explicit dueDate wins and is stored as overridden. A code
 * not in the table (free text from before it) is kept, with no computed
 * date. A txnDate that is not a calendar date computes no date (as before).
 */
export function resolveInvoiceTerms(
  req: { txnDate: string; paymentTerms?: string; termsDays?: number; dueDate?: string },
  client: { defaultPaymentTerms?: string | null; defaultTermsDays?: number | null } | null,
  company: { defaultPaymentTerms?: string | null } | null,
): Omit<ResolvedBillTerms, 'source'> & { source: 'input' | 'client' | 'company' | 'none' } {
  const defaults = client?.defaultPaymentTerms
    ? { defaultPaymentTerms: client.defaultPaymentTerms, defaultTermsDays: client.defaultTermsDays ?? null }
    : { defaultPaymentTerms: company?.defaultPaymentTerms ?? null, defaultTermsDays: null };
  const day = req.txnDate.slice(0, 10);
  if (!isCalendarDate(day)) {
    const code = req.paymentTerms || defaults.defaultPaymentTerms || null;
    return {
      paymentTerms: code, termsDays: req.termsDays ?? null, discountPercent: null, discountDays: null,
      dueDate: req.dueDate || null, discountDate: null, dueDateOverridden: !!req.dueDate, discountDateOverridden: false,
      source: req.paymentTerms ? 'input' : code ? (client?.defaultPaymentTerms ? 'client' : 'company') : 'none',
    };
  }
  const t = resolveBillTerms({ txnDate: day, paymentTerms: req.paymentTerms, termsDays: req.termsDays, dueDate: req.dueDate }, defaults);
  return {
    ...t,
    source: t.source === 'vendor' ? (client?.defaultPaymentTerms ? 'client' : 'company') : t.source,
  };
}

function termsColumns(t: Omit<ResolvedBillTerms, 'source'>) {
  return {
    paymentTerms: t.paymentTerms || null,
    termsDays: t.termsDays ?? null,
    discountPercent: t.discountPercent,
    discountDays: t.discountDays,
    discountDate: t.discountDate,
    dueDateOverridden: t.dueDateOverridden,
    discountDateOverridden: t.discountDateOverridden,
  };
}

/**
 * Header tags (U-123): `tagIds` sent replaces the invoice's own tags; with
 * TAGS_SPLIT_LEVEL_V2 the tags derived from the lines stay in the set (as
 * PUT /checks). `keep` (an edit that omits tagIds): header-only tags read
 * before the ledger rebuilt the set from the new lines.
 */
async function writeHeaderTags(
  tx: Tx, tenantId: string, txnId: string, companyId: string | null,
  tagIds: string[] | undefined, keep: string[],
) {
  if (tagIds === undefined && keep.length === 0) return;
  const set = new Set<string>(tagIds ?? keep);
  if (env.TAGS_SPLIT_LEVEL_V2) {
    const lines = await tx.select({ tagId: journalLines.tagId }).from(journalLines)
      .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, txnId), eq(journalLines.isVoidReversal, false)));
    for (const id of deriveHeaderTags(lines)) set.add(id);
  }
  await tx.delete(transactionTags)
    .where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.transactionId, txnId)));
  if (set.size > 0) {
    await tx.insert(transactionTags).values([...set].map((tagId) => ({ transactionId: txnId, tagId, tenantId, companyId })));
  }
}

/** Header-only tags of an invoice (not derived from its lines), read before an edit. */
async function headerOnlyTags(tx: Tx, tenantId: string, txnId: string): Promise<string[]> {
  if (!env.TAGS_SPLIT_LEVEL_V2) return [];
  const rows = await tx.select({ tagId: transactionTags.tagId }).from(transactionTags)
    .where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.transactionId, txnId)));
  const lines = await tx.select({ tagId: journalLines.tagId }).from(journalLines)
    .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, txnId), eq(journalLines.isVoidReversal, false)));
  const fromLines = new Set(deriveHeaderTags(lines));
  return rows.map((r) => r.tagId).filter((id) => !fromLines.has(id));
}

/**
 * The invoice's figures from its request (U-122, U-123, U-129): the lines
 * resolved against their items, priced with the client's level, and
 * computed by utils/invoice-compute.ts. POST /invoices/preview stops here;
 * POST and PUT post what this returns.
 */
async function computeInvoiceFigures(
  executor: DbOrTx, tenantId: string, input: CreateInvoiceInput, companyId: string | null | undefined,
  billingCtx: BillingContext = { invoiceId: null },
) {
  const company = await loadSalesCompany(executor, tenantId, companyId);
  const customer = await loadCustomer(executor, tenantId, input.contactId, companyId);
  const lines = await resolveInvoiceLines(executor, tenantId, companyId, input.lines);
  await assertTagsInScope(executor, tenantId, companyId, input.tagIds);
  const alreadyBilled = await resolveBillableLines(executor, tenantId, companyId, customer.id, company, lines, billingCtx);
  const priceLevel = await loadPricingLevel(executor, tenantId, customer.priceLevelId, companyId);
  const existing = billingCtx.invoiceId ? await existingSalesTax(executor, tenantId, billingCtx.invoiceId) : null;
  const tax = await applyDocumentTax(executor, tenantId, companyId, company, customer, input, lines, existing);
  // A billable line is a fixed amount: never priced by a level (S10).
  const computed = computeInvoice(lines.map((l) => ({ ...l, billable: l.bill?.figures ?? null })), {
    defaultTaxRate: tax.noTax ? '0' : company?.defaultSalesTaxRate || '0', priceLevel, salesTax: tax.unit,
  });
  return { company, customer, lines, priceLevel, computed, alreadyBilled, tax };
}

/** Everything the invoice posts from its request. */
async function prepareInvoice(
  tx: Tx, tenantId: string, input: CreateInvoiceInput, companyId: string | null | undefined, billingCtx: BillingContext,
) {
  const { company, customer, lines, computed, tax } = await computeInvoiceFigures(tx, tenantId, input, companyId, billingCtx);
  const journal = await buildInvoiceJournal(tx, tenantId, lines, computed);
  const claims: billing.BillableClaim[] = lines.flatMap((l) => (l.bill?.figures && l.bill.source ? [{
    sourceLineId: l.bill.sourceLineId,
    sourceTransactionId: l.bill.source.txn.id,
    figures: l.bill.figures,
    markupAccountId: l.bill.markupAccountId ?? null,
    existingLinkId: l.bill.existingLinkId ?? null,
  }] : []));
  return { company, customer, computed, journal, claims, tax };
}

/**
 * projects-v1: the project an invoice edit keeps: the one sent, else the
 * stored one, dropped when the customer changes. PUT and its preview.
 */
function editProjectId(
  input: { projectId?: string | null; contactId?: string | null },
  existing: { projectId?: string | null; contactId?: string | null },
): string | null {
  if (input.projectId !== undefined) return input.projectId;
  return (input.contactId || null) !== (existing.contactId || null) ? null : existing.projectId ?? null;
}

/** A billable line's preview fields (U-128): its figures, and an error when another invoice holds the cost. */
function billablePreview(
  bill: NonNullable<ResolvedInvoiceLine['bill']>,
  alreadyBilled: Map<string, { invoiceId: string | null; invoiceNumber: string | null }>,
) {
  const f = bill.figures!;
  const held = alreadyBilled.get(bill.sourceLineId);
  return {
    billableSourceLineId: bill.sourceLineId,
    costAmount: f.costAmount,
    markupPercent: f.markupPercent,
    markupAmount: f.markupAmount,
    displayRate: f.displayRate,
    error: held ? { code: 'BILLABLE_ALREADY_BILLED', invoiceId: held.invoiceId, invoiceNumber: held.invoiceNumber } : null,
  };
}

/**
 * POST /invoices/preview (U-129, invoice-pricing-v1): what POST (or PUT,
 * with invoiceId) would post for this body, computed by the same code, with
 * nothing written: no number claimed, no audit row, no idempotency key.
 * contactBalanceAfter is the client's open balance (U-38) with this
 * invoice's total; with invoiceId, that invoice's posted total is taken out
 * first. dueDate as the terms resolve it (U-125; with invoiceId the
 * invoice's own terms when the body sends none).
 */
export async function previewInvoice(
  tenantId: string, input: CreateInvoiceInput & { invoiceId?: string }, companyId?: string,
) {
  let existing: typeof transactions.$inferSelect | undefined;
  if (input.invoiceId) {
    [existing] = await db.select().from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, input.invoiceId))).limit(1);
    if (!existing || existing.status === 'deleted' || ledger.inOtherCompany(existing, companyId)) {
      throw AppError.notFound('Transaction not found');
    }
    if (existing.txnType !== 'invoice') throw AppError.badRequest('Not an invoice');
  }
  const scope = companyId ?? existing?.companyId ?? undefined;
  // The layout it would print with (U-130): checked as POST / PUT check it.
  await invoiceTemplates.assertInvoiceLayout(db, tenantId, input.layoutId, existing ? existing.companyId : scope, existing?.layoutId);
  // Billable costs (U-128 S3): checked without a lock or a claim; a cost
  // another invoice holds is reported on its line (error), not refused.
  const { company, customer, lines, priceLevel, computed, alreadyBilled, tax } = await computeInvoiceFigures(db, tenantId, input, scope, {
    invoiceId: existing?.id ?? null, preview: true,
    // projects-v1: the project POST / PUT would save, so a cost of it previews as it saves (U-35a).
    projectId: existing ? editProjectId(input, existing) : input.projectId ?? null,
  });
  const paymentTerms = input.paymentTerms ?? existing?.paymentTerms ?? undefined;
  const termsDays = input.termsDays ?? (input.paymentTerms === undefined ? existing?.termsDays ?? undefined : undefined);
  const terms = resolveInvoiceTerms({ txnDate: input.txnDate, paymentTerms, termsDays, dueDate: input.dueDate }, customer, company);

  const balances = await getBalances(tenantId, [customer.id], scope);
  let before = new Decimal(balances.get(customer.id)?.openBalance ?? '0');
  // The edited invoice's posted A/R leaves the balance (a void one has none).
  if (existing && existing.status === 'posted' && existing.contactId === customer.id) {
    before = before.minus(existing.total || '0');
  }
  const rate = new Decimal(company?.defaultSalesTaxRate || '0').toFixed(6);
  return {
    lines: computed.lines.map((c, i) => ({
      itemId: lines[i]!.itemId,
      itemType: c.itemType,
      quantity: c.quantity,
      unitPrice: c.unitPrice,
      unitPriceSource: c.unitPriceSource,
      discountPercent: c.discountPercent,
      amount: c.amount,
      isTaxable: c.isTaxable,
      taxRate: c.taxRate,
      taxAmount: c.taxAmount,
      // U-147: present on the sales tax path only (legacy-path previews are unchanged).
      ...(lines[i]!.taxCode ? { taxCode: lines[i]!.taxCode } : {}),
      ...groupPreview(lines[i]!, c),
      ...(lines[i]!.bill?.figures ? billablePreview(lines[i]!.bill!, alreadyBilled) : {}),
    })),
    subtotal: computed.subtotal,
    taxableBase: computed.taxableBase,
    // The layout the invoice would print with (U-130): sent, else the edited
    // invoice's, else (new) the client's default layout; null = the company default.
    layoutId: input.layoutId !== undefined ? input.layoutId
      : existing ? existing.layoutId ?? null
      : await invoiceTemplates.clientDefaultLayoutId(db, tenantId, customer, scope),
    taxRate: rate,
    taxTotal: computed.taxTotal,
    total: computed.total,
    taxGroups: computed.taxGroups,
    salesTax: await previewSalesTax(db, tenantId, scope, tax, computed),
    problems: tax.problems,
    // U-151: exemption certificate warnings for a non-taxable client; U-158: NEGATIVE_STOCK the post would warn.
    warnings: [...await exemptionWarnings(db, tenantId, scope ?? customer.companyId ?? null, customer, input.txnDate),
      ...await costing.previewInventoryWarnings(db, tenantId, scope ?? existing?.companyId, {
        txnType: 'invoice', txnDate: input.txnDate, editingId: existing?.id ?? null, lines: input.lines,
      })],
    paymentTerms: terms.paymentTerms ?? null,
    dueDate: terms.dueDate ?? null,
    priceLevel: priceLevel ? { id: priceLevel.id, name: priceLevel.name, percent: priceLevel.percent } : null,
    contactBalanceBefore: before.toFixed(2),
    contactBalanceAfter: before.plus(computed.total).toFixed(2),
  };
}

export async function createInvoice(tenantId: string, input: CreateInvoiceInput, userId?: string, companyId?: string) {
  return (await createInvoiceWithWarnings(tenantId, input, userId, companyId)).invoice;
}

/**
 * Creates an invoice (U-122..U-125). The figures are computed to the cent
 * (sales-cents-v1); the request's company supplies the default tax rate and
 * terms; the number is claimed (or a typed one checked) and the invoice
 * posted in one database transaction, so a refused post takes no number.
 * The idempotency key is claimed first, so a replay takes no counter lock.
 * Response: the posted row plus its warnings (U-111).
 */
export async function createInvoiceWithWarnings(
  tenantId: string, input: CreateInvoiceInput, userId?: string, companyId?: string,
  /** The caller's transaction (U-264, review S3): the invoice posts in it, as createBill's outerTx. Default: its own. */
  outerTx?: Tx,
) {
  if (input.releaseBillableSourceLineIds?.length) {
    throw AppError.badRequest('releaseBillableSourceLineIds is for editing an invoice', 'VALIDATION_ERROR');
  }
  const inTx = <T>(fn: (tx: Tx) => Promise<T>) => (outerTx ? fn(outerTx) : db.transaction(fn));
  return await billing.mapBillableDbErrors(() => inTx(async (tx) => {
    await claimIdempotency(tx);
    // Billable costs (U-128): their sources are locked (id order) and
    // checked before anything posts; claimed in this transaction below.
    const { company, customer, computed, journal, claims, tax } = await prepareInvoice(tx, tenantId, input, companyId, {
      invoiceId: null, lockTx: tx, projectId: input.projectId ?? null,
    });
    const terms = resolveInvoiceTerms(input, customer, company);
    await invoiceTemplates.assertInvoiceLayout(tx, tenantId, input.layoutId, companyId);
    // A typed number skips the counter, so a one-off custom number doesn't
    // advance the sequence; otherwise the next free number is claimed.
    const { txnNumber, warnings } = await documentNumbers.numberForNew(tenantId, 'invoice', input.txnNumber, {
      companyId, warnOnly: input.warnOnly === true, executor: tx,
    });
    const invoice = await ledger.postTransaction(tenantId, {
      txnType: 'invoice',
      txnNumber,
      printLater: input.printLater === true,
      txnDate: input.txnDate,
      dueDate: terms.dueDate ?? undefined,
      contactId: input.contactId,
      memo: input.memo,
      internalNotes: input.internalNotes,
      paymentTerms: terms.paymentTerms ?? undefined,
      termsDays: terms.termsDays ?? undefined,
      discountPercent: terms.discountPercent,
      discountDays: terms.discountDays,
      discountDate: terms.discountDate,
      dueDateOverridden: terms.dueDateOverridden,
      discountDateOverridden: terms.discountDateOverridden,
      subtotal: money4(computed.subtotal),
      taxAmount: money4(computed.taxTotal),
      total: money4(computed.total),
      balanceDue: money4(computed.total),
      amountPaid: '0',
      status: 'posted',
      invoiceStatus: 'draft',
      salesTaxId: tax.salesTaxId, salesTaxRates: tax.unit?.members ?? null,
      projectId: input.projectId ?? null, // projects-v1: stamped on every line by the ledger
      lines: journal,
    }, userId, companyId, tx);
    const header = {
      poNumber: input.poNumber || null,
      customerMessage: input.customerMessage || null,
      hideZeroLines: input.hideZeroLines === true,
      // U-130: sent, else the client's default layout (null = the company default).
      layoutId: input.layoutId !== undefined ? input.layoutId
        : await invoiceTemplates.clientDefaultLayoutId(tx, tenantId, customer, invoice.companyId),
    };
    await tx.update(transactions).set(header)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, invoice.id)));
    await writeHeaderTags(tx, tenantId, invoice.id, invoice.companyId, input.tagIds, []);
    if (claims.length > 0) {
      const claimed = await billing.writeClaims(tx, tenantId, invoice.companyId, invoice.id, claims, userId);
      await auditLog(tenantId, 'update', 'invoice', invoice.id, null, { billableClaimed: claimed }, userId, tx);
    }
    return { invoice: { ...invoice, ...header }, warnings };
  }));
}

/**
 * Fails closed for a client that doesn't know items (U-129, review B-1): when
 * the stored invoice has discount or subtotal lines and the PUT sends no
 * itemId on any line, the edit would silently drop them (and raise the
 * total), so it is 409 INVOICE_LINES_MISSING and nothing changes. A client
 * that sends its item lines back (itemId) may remove a discount as usual;
 * pricingLinesComplete: true (invoice-pricing-lines-v1) skips the check: the
 * client says the lines sent are all it keeps.
 */
async function assertPricingLinesSent(
  tx: Tx, tenantId: string, invoiceId: string, lines: CreateInvoiceInput['lines'],
) {
  if (lines.some((l) => !!l.itemId)) return;
  const stored = await tx.select({ itemType: items.itemType }).from(journalLines)
    .innerJoin(items, and(eq(items.tenantId, journalLines.tenantId), eq(items.id, journalLines.itemId)))
    .where(and(
      eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, invoiceId),
      eq(journalLines.isVoidReversal, false), inArray(items.itemType, ['discount', 'subtotal']),
    ))
    .limit(1);
  if (stored.length > 0) {
    throw AppError.conflict(
      'This invoice has discount or subtotal lines this change leaves out. Reload the invoice and send its lines with their itemId.',
      'INVOICE_LINES_MISSING',
    );
  }
}

/**
 * The edit of an invoice a history import posted (imports-historical-edit-v1):
 * the request must send the invoice back as GET /invoices/:id reads it (date,
 * client, terms, due date, sales tax, header tags and the form lines: every
 * line but A/R, Sales Tax Payable and derived lines; historical-edit.ts).
 * Then memo, number, internal notes, P.O. number, message, hide-zero-lines,
 * layout and print-later are written, nothing else: its lines, tax rows,
 * totals, terms and payments stay as imported. Else 409
 * IMPORT_HISTORICAL_LOCKED {changed}.
 */
async function historicalInvoiceEdit(
  tx: Tx, tenantId: string, existing: typeof transactions.$inferSelect, input: CreateInvoiceInput, userId: string | undefined,
  scope: string | undefined,
): Promise<documentNumbers.DocumentNumberWarning[]> {
  const lineEdit = await historicalEdit.formLines(tx, tenantId, existing.id, 'invoice', input.lines.map((l) => ({
    accountId: l.accountId, itemId: l.itemId, quantity: l.quantity, unitPrice: l.unitPrice, description: l.description,
    tagId: l.tagId, taxCodeId: l.taxCodeId, isTaxable: l.isTaxable, serviceDate: l.serviceDate, unitId: l.unitId, taxRate: l.taxRate,
    customValues: l.customValues, projectId: l.projectId,
    extras: { discountPercent: l.discountPercent, billableSourceLineId: l.billableSourceLineId, markupPercent: l.markupPercent },
  })));
  const changes = [
    ...historicalEdit.headerChanges([
      ['txnDate', input.txnDate, existing.txnDate],
      ['contactId', input.contactId, existing.contactId],
      // projects-v1: an imported invoice's project is locked like its amounts (Q-P47p); left out is unchanged.
      ['projectId', input.projectId, existing.projectId ?? null, 'exact'],
      ['dueDate', input.dueDate, existing.dueDate],
      ['paymentTerms', input.paymentTerms, existing.paymentTerms],
      ['termsDays', input.termsDays, existing.termsDays, 'dec'],
      ['salesTaxId', input.salesTaxId, await historicalEdit.effectiveSalesTaxId(tx, tenantId, existing)],
      ['useCurrentRates', input.useCurrentRates === true ? true : undefined, false, 'exact'],
      ['releaseBillableSourceLineIds', input.releaseBillableSourceLineIds?.length ? 'sent' : undefined, null],
    ]),
    ...lineEdit.changes,
  ];
  await historicalEdit.assertHeaderOnly(tx, tenantId, existing.id, changes);
  const newNumber = input.txnNumber?.trim();
  let warnings: documentNumbers.DocumentNumberWarning[] = [];
  if (newNumber && newNumber !== existing.txnNumber) {
    warnings = await documentNumbers.checkDuplicate(tenantId, 'invoice', newNumber, {
      companyId: scope, excludeId: existing.id, warnOnly: input.warnOnly === true, executor: tx,
    });
  }
  await historicalEdit.applyHeaderEdit(tx, tenantId, existing, {
    // As a full edit: a memo left out clears it; the other fields left out keep theirs.
    memo: input.memo || null,
    ...(newNumber ? { txnNumber: newNumber } : {}),
    ...(input.internalNotes !== undefined ? { internalNotes: input.internalNotes || null } : {}),
    ...(input.poNumber !== undefined ? { poNumber: input.poNumber || null } : {}),
    ...(input.customerMessage !== undefined ? { customerMessage: input.customerMessage || null } : {}),
    ...(input.hideZeroLines !== undefined ? { hideZeroLines: input.hideZeroLines } : {}),
    ...(input.layoutId !== undefined ? { layoutId: input.layoutId } : {}),
  }, userId, { lineTags: lineEdit.lineTags });
  // Tags are reporting only: header tags sent are written (left out: kept), as a full edit.
  if (input.tagIds !== undefined) {
    await historicalEdit.assertTagsHere(tx, tenantId, input.tagIds);
    await writeSalesDocumentTags(tx, tenantId, existing.id, existing.companyId, input.tagIds);
  }
  if (input.printLater !== undefined) await formsPrint.setPrintLater(tx, tenantId, existing.id, input.printLater, scope);
  return warnings;
}

export async function updateInvoice(tenantId: string, invoiceId: string, input: CreateInvoiceInput, userId?: string, companyId?: string) {
  return (await updateInvoiceWithWarnings(tenantId, invoiceId, input, userId, companyId)).invoice;
}

/**
 * Edits an invoice in one database transaction (U-124, invoice-edit-v1):
 * the row is locked FOR UPDATE and `expectedUpdatedAt` checked (409 STALE);
 * a void or paid invoice is refused (400); the figures are recomputed to the
 * cent. Terms (U-125): an omitted paymentTerms keeps the invoice's; the due
 * date is recomputed when the date or the terms change (unless dueDate is
 * sent), else kept. Fields this edit omits (poNumber, customerMessage,
 * hideZeroLines, internalNotes, tagIds, printLater) keep their values.
 */
export async function updateInvoiceWithWarnings(
  tenantId: string, invoiceId: string, input: CreateInvoiceInput, userId?: string, companyId?: string,
) {
  const warnings = await billing.mapBillableDbErrors(() => db.transaction(async (tx) => {
    await claimIdempotency(tx);
    const [existing] = await tx.select().from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, invoiceId)))
      .for('update')
      .limit(1);
    if (!existing || existing.status === 'deleted' || ledger.inOtherCompany(existing, companyId)) {
      throw AppError.notFound('Transaction not found');
    }
    if (existing.txnType !== 'invoice') throw AppError.badRequest('Not an invoice');
    if (existing.status === 'void') throw AppError.badRequest('Cannot edit a void invoice');
    // A history import's invoice (imports-historical-edit-v1): header only,
    // also when paid (its lines and total stay, so its payments stay right).
    if (historicalEdit.isHistorical(existing)) {
      ledger.assertNotStale(existing, input.expectedUpdatedAt, 'This invoice');
      const hScope = companyId ?? existing.companyId ?? undefined;
      await invoiceTemplates.assertInvoiceLayout(tx, tenantId, input.layoutId, existing.companyId, existing.layoutId);
      return historicalInvoiceEdit(tx, tenantId, existing, input, userId, hScope);
    }
    if (existing.invoiceStatus === 'paid') throw AppError.badRequest('Cannot edit a paid invoice');
    ledger.assertNotStale(existing, input.expectedUpdatedAt, 'This invoice');
    // The client can't move while a payment, credit or finance-charge
    // assessment points at the invoice (U-145, U-146 B1); checked first,
    // under this row lock (ledger.updateTransaction checks it again).
    await ledger.assertInvoiceClientChangeAllowed(tx, tenantId, existing, input.contactId);

    const scope = companyId ?? existing.companyId ?? undefined;
    await invoiceTemplates.assertInvoiceLayout(tx, tenantId, input.layoutId, existing.companyId, existing.layoutId);

    // Billable costs (U-128 rules 2-3, S2): every cost the invoice bills is
    // re-sent (kept) or named in releaseBillableSourceLineIds (released);
    // a PUT that just leaves one out (an older client) is 409
    // BILLABLE_LINES_MISSING and nothing is unbilled.
    const links = await activeLinksForInvoice(tx, tenantId, invoiceId);
    const sent = new Set(input.lines.flatMap((l) => (l.billableSourceLineId ? [l.billableSourceLineId] : [])));
    const release = new Set(input.releaseBillableSourceLineIds ?? []);
    const both = [...release].filter((id) => sent.has(id));
    if (both.length > 0) {
      throw AppError.badRequest('A cost can’t be both on the invoice and released from it', 'VALIDATION_ERROR', { sourceLineIds: both });
    }
    const missing = links.filter((l) => !sent.has(l.sourceLineId) && !release.has(l.sourceLineId)).map((l) => l.sourceLineId);
    if (missing.length > 0) {
      throw AppError.conflict(
        'This invoice bills costs this change leaves out. Send them again, or release them (releaseBillableSourceLineIds).',
        'BILLABLE_LINES_MISSING', { sourceLineIds: missing },
      );
    }
    if (input.pricingLinesComplete !== true) await assertPricingLinesSent(tx, tenantId, invoiceId, input.lines);
    const { company, customer, computed, journal, claims, tax } = await prepareInvoice(tx, tenantId, input, scope, {
      invoiceId, lockTx: tx, alsoLockTxnIds: links.map((l) => l.sourceTransactionId),
      projectId: editProjectId(input, existing),
    });
    // The total can't drop below what was paid (U-128 S6).
    const paid = new Decimal(existing.amountPaid || '0');
    if (paid.greaterThan(0) && new Decimal(computed.total).lessThan(paid)) {
      throw AppError.conflict('The invoice total would be less than what the customer already paid.',
        'INVOICE_TOTAL_BELOW_PAID', { total: computed.total, amountPaid: paid.toFixed(2) });
    }

    // Terms: the invoice's own when the edit sends none.
    const paymentTerms = input.paymentTerms ?? existing.paymentTerms ?? undefined;
    const termsDays = input.termsDays ?? (input.paymentTerms === undefined ? existing.termsDays ?? undefined : undefined);
    const changed = input.txnDate !== existing.txnDate
      || (paymentTerms ?? null) !== (existing.paymentTerms ?? null)
      || (termsDays ?? null) !== (existing.termsDays ?? null);
    const terms: Omit<ResolvedBillTerms, 'source'> = input.dueDate || changed
      ? resolveInvoiceTerms({ txnDate: input.txnDate, paymentTerms, termsDays, dueDate: input.dueDate }, customer, company)
      : {
        paymentTerms: existing.paymentTerms, termsDays: existing.termsDays,
        discountPercent: existing.discountPercent, discountDays: existing.discountDays,
        dueDate: existing.dueDate, discountDate: existing.discountDate,
        dueDateOverridden: existing.dueDateOverridden, discountDateOverridden: existing.discountDateOverridden,
      };

    // Allow editing the invoice number on an unpaid invoice. Only re-check
    // uniqueness when it actually changed, excluding this invoice itself.
    const newNumber = input.txnNumber?.trim();
    let warnings: documentNumbers.DocumentNumberWarning[] = [];
    if (newNumber && newNumber !== existing.txnNumber) {
      warnings = await documentNumbers.checkDuplicate(tenantId, 'invoice', newNumber, {
        companyId: scope, excludeId: invoiceId, warnOnly: input.warnOnly === true, executor: tx,
      });
    }

    const keepTags = input.tagIds === undefined ? await headerOnlyTags(tx, tenantId, invoiceId) : [];
    const balanceDue = new Decimal(computed.total).minus(existing.amountPaid || '0');
    await ledger.updateTransaction(tenantId, invoiceId, {
      txnType: 'invoice',
      ...(newNumber ? { txnNumber: newNumber } : {}),
      txnDate: input.txnDate,
      dueDate: terms.dueDate ?? undefined,
      contactId: input.contactId,
      memo: input.memo,
      internalNotes: input.internalNotes,
      paymentTerms: terms.paymentTerms ?? undefined,
      subtotal: money4(computed.subtotal),
      taxAmount: money4(computed.taxTotal),
      total: money4(computed.total),
      balanceDue: balanceDue.toFixed(4),
      salesTaxId: tax.salesTaxId, salesTaxRates: tax.unit?.members ?? null,
      customValuesComplete: input.customValuesComplete,
      projectsComplete: input.projectsComplete,
      projectId: input.projectId, // projects-v1: undefined keeps the stored project (ledger keep rule)
      groupLinesComplete: input.groupLinesComplete,
      lines: journal,
    }, userId, companyId, tx);

    // The invoice's own columns (the ledger edit doesn't write them), in the
    // same transaction, last, so the committed updatedAt is the final one.
    await tx.update(transactions).set({
      ...termsColumns(terms),
      ...(input.internalNotes !== undefined ? { internalNotes: input.internalNotes || null } : {}),
      ...(input.poNumber !== undefined ? { poNumber: input.poNumber || null } : {}),
      ...(input.customerMessage !== undefined ? { customerMessage: input.customerMessage || null } : {}),
      ...(input.hideZeroLines !== undefined ? { hideZeroLines: input.hideZeroLines } : {}),
      ...(input.layoutId !== undefined ? { layoutId: input.layoutId } : {}),
      // An edit down to exactly what was paid leaves nothing due: paid, not
      // partial at 0.00 (U-146 N2; the total can't go below paid).
      ...(paid.greaterThan(0) && !balanceDue.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).greaterThan(0)
        ? { invoiceStatus: 'paid', paidAt: existing.paidAt ?? new Date() } : {}),
      updatedAt: new Date(),
    }).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, invoiceId)));
    await writeHeaderTags(tx, tenantId, invoiceId, existing.companyId, input.tagIds, keepTags);
    // The ledger edit and the print-later mark commit together (U-113).
    if (input.printLater !== undefined) {
      await formsPrint.setPrintLater(tx, tenantId, invoiceId, input.printLater, scope);
    }
    // Released costs go back to unbilled; new ones are claimed; kept ones
    // keep their link and markup account (U-128 rules 2-3).
    const released = await releaseBilledCosts(tx, tenantId, invoiceId, 'removed', userId,
      links.filter((l) => release.has(l.sourceLineId)).map((l) => l.sourceLineId));
    const claimed = await billing.writeClaims(tx, tenantId, existing.companyId, invoiceId, claims, userId);
    if (claimed.length > 0 || released.length > 0) {
      await auditLog(tenantId, 'update', 'invoice', invoiceId, null, {
        billableClaimed: claimed, billableReleased: released.map((r) => r.sourceLineId),
      }, userId, tx);
    }
    return warnings;
  }));
  return { invoice: await getInvoice(tenantId, invoiceId, companyId), warnings };
}

/**
 * An invoice as GET /invoices/:id returns it: the transaction with its lines
 * (serviceDate included), its header tagIds and its sendHistory (U-126,
 * oldest first). A transaction of another company is 404 (rows without a
 * company pass); one that is not an invoice is 400.
 */
export async function getInvoice(tenantId: string, invoiceId: string, companyId?: string) {
  const txn = await ledger.getTransaction(tenantId, invoiceId);
  if (ledger.inOtherCompany(txn, companyId)) throw AppError.notFound('Transaction not found');
  if (txn.txnType !== 'invoice') throw AppError.badRequest('Not an invoice');
  const [tagRows, sendHistory] = await Promise.all([
    db.select({ tagId: transactionTags.tagId }).from(transactionTags)
      .where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.transactionId, invoiceId))),
    listSendHistory(db, tenantId, invoiceId),
  ]);
  // One entry per billed cost (U-128): the form shows one row with these figures.
  const billableCosts = await billing.billableCostsForInvoice(db, tenantId, invoiceId, txn.lines);
  // Each line's account systemTag (review N-1): an editor tells the
  // engine's own A/R ('accounts_receivable') and Sales Tax
  // ('sales_tax_payable') lines from the form lines without paging the
  // chart of accounts.
  const accountIds = [...new Set(txn.lines.map((l) => l.accountId))];
  const tagged = accountIds.length === 0 ? [] : await db.select({ id: accounts.id, systemTag: accounts.systemTag }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), inArray(accounts.id, accountIds)));
  const tagOf = new Map(tagged.map((a) => [a.id, a.systemTag ?? null]));
  const codes = await salesTaxSvc.codesById(db, tenantId, txn.lines.map((l) => l.taxCodeId));
  const lines = txn.lines.map((l) => ({ ...l, accountSystemTag: tagOf.get(l.accountId) ?? null, taxCode: l.taxCodeId ? codes.get(l.taxCodeId) ?? null : null }));
  const salesTax = await salesTaxSvc.documentSalesTax(db, tenantId, txn);
  // The posted sale tax rows (imports-historical-edit-v1): with taxAmount, what the books hold.
  const salesTaxRows = await salesTaxSvc.documentSalesTaxRows(db, tenantId, invoiceId);
  return { ...txn, lines, tagIds: tagRows.map((r) => r.tagId), sendHistory, billableCosts, salesTax, salesTaxRows };
}

/**
 * POST /invoices/:id/sent (U-126): records that the invoice was sent
 * (printed, emailed, or saved as a PDF and sent by other means). A void or
 * deleted invoice is 400 INVOICE_VOID.
 */
export async function recordInvoiceSent(
  tenantId: string, invoiceId: string,
  input: { method: DocumentSendMethod; recipients?: string[]; sentAt?: string },
  userId?: string, companyId?: string,
) {
  await db.transaction(async (tx) => {
    await claimIdempotency(tx);
    const [row] = await tx.select().from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, invoiceId)))
      .for('update').limit(1);
    if (!row || row.status === 'deleted' || ledger.inOtherCompany(row, companyId)) throw AppError.notFound('Transaction not found');
    if (row.txnType !== 'invoice') throw AppError.badRequest('Not an invoice');
    if (row.status === 'void') throw AppError.badRequest('A void invoice can’t be sent', 'INVOICE_VOID');
    await recordIdempotentEntity(tx, 'transaction', invoiceId);
    await recordSendEvent(tx, tenantId, row, {
      method: input.method, recipients: input.recipients, sentAt: input.sentAt ? new Date(input.sentAt) : undefined,
    }, userId);
  });
  return getInvoice(tenantId, invoiceId, companyId);
}

export async function markAsSent(tenantId: string, invoiceId: string, userId?: string, companyId?: string) {
  const txn = await getInvoice(tenantId, invoiceId, companyId);
  if (txn.invoiceStatus !== 'draft') throw AppError.badRequest('Only draft invoices can be marked as sent');

  // sent_at too (U-126), so the unsent list (sent=false) leaves it out.
  await db.update(transactions).set({
    invoiceStatus: 'sent',
    ...(txn.sentAt ? {} : { sentAt: new Date() }),
    updatedAt: new Date(),
  }).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, invoiceId)));
  await auditLog(tenantId, 'update', 'invoice', invoiceId,
    { invoiceStatus: 'draft' }, { invoiceStatus: 'sent', via: 'mark_sent' }, userId);
}

export async function generateShareLink(tenantId: string, invoiceId: string, userId?: string, baseUrl?: string, companyId?: string): Promise<string> {
  const txn = await getInvoice(tenantId, invoiceId, companyId);

  const { generatePublicToken } = await import('./public-invoice.service.js');
  const token = await generatePublicToken(tenantId, invoiceId);

  // Auto-mark draft as sent when generating a share link
  if (txn.invoiceStatus === 'draft') {
    await db.update(transactions).set({
      invoiceStatus: 'sent',
      sentAt: new Date(),
      updatedAt: new Date(),
    }).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, invoiceId)));
  }

  // Audit share-link generation: it grants anonymous read + pay access to
  // the invoice, so we want a trail for who issued it and when.
  await auditLog(tenantId, 'create', 'invoice_share_link', invoiceId, null,
    { via: 'generate_share_link', previousStatus: txn.invoiceStatus }, userId);

  // Prefer the request-derived origin (issue #32): the merchant sees a
  // link matching the URL they're on, so mDNS / IP-port fallback users
  // get a link they can follow in their own clients. Falls back to
  // CORS_ORIGIN's first entry when called outside a request context
  // (e.g. scheduled jobs).
  const { firstConfiguredOrigin } = await import('../utils/base-url.js');
  const origin = baseUrl || firstConfiguredOrigin();
  return `${origin}/pay/${token}`;
}

export async function sendInvoice(tenantId: string, invoiceId: string, userId?: string, companyId?: string) {
  const txn = await getInvoice(tenantId, invoiceId, companyId);
  if (txn.status === 'void') throw AppError.badRequest('A void invoice can’t be sent', 'INVOICE_VOID');

  // Only a draft becomes "sent". A partly paid or paid invoice keeps its
  // status: setting it back to "sent" would show a paid invoice as unpaid.
  const invoiceStatus = txn.invoiceStatus === 'draft' ? 'sent' : txn.invoiceStatus;
  await db.update(transactions).set({
    invoiceStatus,
    sentAt: new Date(),
    updatedAt: new Date(),
  }).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, invoiceId)));
  await auditLog(tenantId, 'update', 'invoice', invoiceId,
    { invoiceStatus: txn.invoiceStatus }, { invoiceStatus, via: 'send_invoice' }, userId);
}

/**
 * Records a payment against one invoice (the invoice page's Record Payment).
 * U-132 (Q-P21g / Q-P21t): through the Receive Payment path, so it writes a
 * payment_applications row (a void or bounce reopens the invoice) and checks
 * exactly, with no tolerance. The amount is stored in whole cents (half away
 * from zero); the invoice takes min(amount, its cent balance) and anything
 * above stays an A/R credit on the client. One database transaction.
 */
export async function recordPayment(tenantId: string, invoiceId: string, input: RecordPaymentInput, userId?: string, companyId?: string) {
  const invoice = await getInvoice(tenantId, invoiceId, companyId);
  if (invoice.status === 'void') throw AppError.badRequest('Cannot pay a void invoice');
  if (!invoice.contactId) throw AppError.badRequest('This invoice has no customer.');
  const { receivePayment } = await import('./payment.service.js');
  const { round2, centBalance } = await import('./payment-compute.js');
  let amount;
  try { amount = round2(input.amount); } catch { throw AppError.badRequest('amount must be a decimal amount', 'VALIDATION_ERROR'); }
  if (!amount.greaterThan(0)) throw AppError.badRequest('Enter the amount received.', 'AMOUNT_REQUIRED');
  const payable = invoice.invoiceStatus === 'paid' ? new Decimal(0) : Decimal.max(centBalance(invoice.balanceDue ?? '0'), 0);
  const applied = Decimal.min(amount, payable);
  return receivePayment(tenantId, {
    customerId: invoice.contactId,
    date: input.txnDate,
    amount: amount.toFixed(2),
    depositTo: input.depositToAccountId,
    paymentMethod: input.paymentMethod,
    refNo: input.refNo,
    memo: input.memo || `Payment for invoice ${invoice.txnNumber || invoice.id}`,
    applications: applied.greaterThan(0) ? [{ invoiceId, amount: applied.toFixed(2) }] : [],
  }, userId, companyId, { allowUnapplied: true, appliedToInvoiceId: invoiceId });
}

/**
 * Voids an invoice (U-124): row lock, `expectedUpdatedAt` (409 STALE), the
 * closing date (closingPassword through the request's lock context), and
 * 409 INVOICE_HAS_PAYMENTS while a live payment or credit is applied. Of
 * another company: 404; not an invoice: 400.
 */
export async function voidInvoice(
  tenantId: string, invoiceId: string, reason: string, userId?: string,
  opts: { expectedUpdatedAt?: string; companyId?: string } = {},
) {
  return ledger.voidTransaction(tenantId, invoiceId, reason, userId, { ...opts, expectType: 'invoice' });
}

/**
 * A preview line's group fields (item-groups-v1): present only on a line in a
 * group; the header adds groupQuantity, printMembers (as sent, else the
 * item's default when posted: null here), groupAmount and groupRate.
 */
function groupPreview(l: ResolvedInvoiceLine, c: InvoiceComputeResult['lines'][number]) {
  if (!l.group) return {};
  if (l.group.role !== 'header') return { group: l.group };
  return {
    group: l.group, groupQuantity: c.groupQuantity ?? '1', printMembers: l.printMembers ?? null,
    groupAmount: c.groupAmount ?? '0.00', groupRate: c.groupRate ?? null,
  };
}

/**
 * A stored line's group fields for a copy (item-groups-v1, review B3): the
 * key and role on every line of a group, the header's quantity and print
 * snapshot. A line of GET's shape (ledger withGroupView).
 */
export function groupFieldsOf(line: { group?: { key: number; role: 'header' | 'member' } | null; groupQuantity?: string | null; printMembers?: boolean | null }) {
  if (!line.group) return {};
  if (line.group.role !== 'header') return { group: line.group };
  return { group: line.group, groupQuantity: line.groupQuantity ?? '1', printMembers: line.printMembers ?? true };
}

/**
 * A copy of a billed cost's lines is a plain line with no claim (U-128 S4):
 * the client would be billed again for the same cost, so the copy carries
 * this warning.
 */
export function billableCopyWarnings(lines: ReadonlyArray<{ billableSourceLineId?: string | null }>) {
  const ids = [...new Set(lines.flatMap((l) => (l.billableSourceLineId ? [l.billableSourceLineId] : [])))];
  return ids.length === 0 ? [] : [{
    code: 'BILLABLE_COPIED_AS_PLAIN',
    message: 'Billable costs were copied as ordinary lines; the costs stay billed on the original invoice.',
    sourceLineIds: ids,
  }];
}

export async function duplicateInvoice(tenantId: string, invoiceId: string, userId?: string, companyId?: string) {
  return (await duplicateInvoiceWithWarnings(tenantId, invoiceId, userId, companyId)).invoice;
}

/**
 * The terms and due date of an invoice copy dated `txnDate`. A due date the
 * original had typed over its terms (or one with no terms code behind it)
 * keeps its distance in days from the invoice date; otherwise the original's
 * terms are applied to the copy's date, as createInvoice applies them.
 */
function copyTerms(
  original: { txnDate: string | null; dueDate: string | null; paymentTerms: string | null; termsDays: number | null; dueDateOverridden?: boolean | null },
  txnDate: string,
) {
  const from = original.txnDate ? String(original.txnDate).slice(0, 10) : '';
  const due = original.dueDate ? String(original.dueDate).slice(0, 10) : '';
  let typedDue: string | undefined;
  if (due && isCalendarDate(from) && isCalendarDate(due) && isCalendarDate(txnDate)
    && (original.dueDateOverridden === true || !original.paymentTerms)) {
    const gap = Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
    typedDue = addCalendarDays(txnDate, Math.max(0, gap));
  }
  return resolveInvoiceTerms({
    txnDate,
    paymentTerms: original.paymentTerms || undefined,
    termsDays: original.termsDays ?? undefined,
    dueDate: typedDue,
  }, null, null);
}

/**
 * A copy of an invoice: a draft with the full balance due, the next invoice
 * number (claimed in the same database transaction as the post, so a refused
 * copy takes no number) and a due date from the original's terms counted
 * from the copy's date. `opts.txnDate` (YYYY-MM-DD) dates the copy; default
 * today (UTC).
 */
export async function duplicateInvoiceWithWarnings(
  tenantId: string, invoiceId: string, userId?: string, companyId?: string, opts: { txnDate?: string } = {},
) {
  const original = await getInvoice(tenantId, invoiceId, companyId);
  const warnings = billableCopyWarnings(original.lines);
  const txnDate = opts.txnDate ?? new Date().toISOString().split('T')[0]!;
  const terms = copyTerms(original, txnDate);
  const numberScope = companyId ?? original.companyId ?? undefined;

  const lines = original.lines.map((line) => ({
    accountId: line.accountId,
    debit: line.debit,
    credit: line.credit,
    description: line.description || undefined,
    itemId: line.itemId || undefined,
    quantity: line.quantity || undefined,
    unitPrice: line.unitPrice || undefined,
    unitId: (line as { unitId?: string | null }).unitId || undefined,
    isTaxable: line.isTaxable ?? false,
    taxRate: line.taxRate || undefined,
    taxCodeId: line.taxCodeId ?? null,
    taxAmount: line.taxAmount || undefined,
    serviceDate: line.serviceDate || undefined,
    discountPercent: line.discountPercent ?? null,
    // The line's tag comes along, as on the generic transaction copy.
    tagId: line.tagId ?? null,
    // A billed cost's copy is a plain line: no lineRole, no billableSourceLineId (U-128 S4).
    unitPriceSource: line.unitPriceSource === 'billable_cost' ? 'input' : line.unitPriceSource ?? null,
    // Group items (U-339): key, role and the header's quantity and print snapshot survive the copy.
    ...groupFieldsOf(line),
    // projects-v1 (RS3): the line's custom values come along; the header project is stamped on every line.
    customValues: (line as { customValues?: Record<string, string | boolean> | null }).customValues ?? null,
  }));

  const invoice = await db.transaction(async (tx) => {
    const { txnNumber } = await documentNumbers.numberForNew(tenantId, 'invoice', undefined, {
      companyId: numberScope, executor: tx,
    });
    return ledger.postTransaction(tenantId, {
    txnType: 'invoice',
    txnNumber,
    txnDate,
    dueDate: terms.dueDate ?? undefined,
    contactId: original.contactId || undefined,
    memo: original.memo || undefined,
    paymentTerms: terms.paymentTerms ?? undefined,
    termsDays: terms.termsDays ?? undefined,
    discountPercent: terms.discountPercent,
    discountDays: terms.discountDays,
    discountDate: terms.discountDate,
    dueDateOverridden: terms.dueDateOverridden,
    discountDateOverridden: terms.discountDateOverridden,
    subtotal: original.subtotal || undefined,
    taxAmount: original.taxAmount || undefined,
    total: original.total || undefined,
    balanceDue: original.total || undefined,
    amountPaid: '0',
    invoiceStatus: 'draft',
    // The copy keeps the original's sales tax (U-147): rows by its items.
    salesTaxId: original.salesTaxId ?? null,
    // projects-v1 (RS3): the copy keeps the project; an inactive one posts with a warning (Q-P47af).
    projectId: original.projectId ?? null,
    lines,
    }, userId, companyId, tx, { copy: true });
  });
  // The copy prints with the original's layout (U-130), unless it is archived.
  const copyLayoutId = await invoiceTemplates.clientDefaultLayoutId(db, tenantId, { defaultInvoiceLayoutId: original.layoutId }, invoice.companyId);
  if (copyLayoutId) {
    await db.update(transactions).set({ layoutId: copyLayoutId })
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, invoice.id)));
    return { invoice: { ...invoice, layoutId: copyLayoutId }, warnings };
  }
  return { invoice, warnings };
}

// ─── Sales documents sharing the invoice compute (U-138, U-143) ─────

export interface SalesDocumentInput {
  contactId?: string | null;
  lines: CreateInvoiceInput['lines'];
  tagIds?: string[];
}

/**
 * The figures of a credit memo or sales receipt (U-138, U-143): the same
 * line resolution (items, accounts, taxable flags), price level and
 * computeInvoice as an invoice, so a preview equals the post. Billable-cost
 * fields are refused (400 VALIDATION_ERROR). `legacyTaxableDefault`: an
 * omitted isTaxable on a line without an item is taxable (the old cash-sale
 * rule) instead of not.
 */
export async function computeSalesDocument(
  executor: DbOrTx, tenantId: string, input: SalesDocumentInput, companyId: string | null | undefined,
  opts: { legacyTaxableDefault?: boolean; existingId?: string | null } = {},
) {
  input.lines.forEach((l, i) => {
    if (l.billableSourceLineId || l.markupPercent !== undefined) {
      throw AppError.badRequest(`lines[${i}]: billable costs go on invoices only`, 'VALIDATION_ERROR', { line: i });
    }
  });
  const company = await loadSalesCompany(executor, tenantId, companyId);
  const customer = input.contactId ? await loadCustomer(executor, tenantId, input.contactId, companyId) : null;
  const lines = await resolveInvoiceLines(executor, tenantId, companyId, input.lines);
  if (opts.legacyTaxableDefault) {
    lines.forEach((l, i) => { if (input.lines[i]!.isTaxable === undefined && !l.itemId) l.isTaxable = true; });
  }
  await assertTagsInScope(executor, tenantId, companyId, input.tagIds);
  const priceLevel = customer ? await loadPricingLevel(executor, tenantId, customer.priceLevelId, companyId) : null;
  const existing = opts.existingId ? await existingSalesTax(executor, tenantId, opts.existingId) : null;
  const tax = await applyDocumentTax(executor, tenantId, companyId, company, customer, input, lines, existing);
  const computed = computeInvoice(lines.map((l) => ({ ...l, billable: null })), {
    defaultTaxRate: tax.noTax ? '0' : company?.defaultSalesTaxRate || '0', priceLevel, salesTax: tax.unit,
  });
  return { company, customer, lines, priceLevel, computed, tax };
}

/** The journal of a sales document: `reverse` for a credit memo (Dr income / tax, Cr A/R), `headAccountId` for a receipt. */
export async function salesDocumentJournal(
  executor: DbOrTx, tenantId: string, doc: Awaited<ReturnType<typeof computeSalesDocument>>,
  opts: { headAccountId?: string; reverse?: boolean },
) {
  return buildInvoiceJournal(executor, tenantId, doc.lines, doc.computed, opts);
}

/** The preview lines of a sales document, in POST /invoices/preview's shape. */
export function salesDocumentPreviewLines(doc: Awaited<ReturnType<typeof computeSalesDocument>>) {
  return doc.computed.lines.map((c, i) => ({
    itemId: doc.lines[i]!.itemId,
    itemType: c.itemType,
    quantity: c.quantity,
    unitPrice: c.unitPrice,
    unitPriceSource: c.unitPriceSource,
    discountPercent: c.discountPercent,
    amount: c.amount,
    isTaxable: c.isTaxable,
    taxRate: c.taxRate,
    taxAmount: c.taxAmount,
    ...(doc.lines[i]!.taxCode ? { taxCode: doc.lines[i]!.taxCode } : {}),
    ...groupPreview(doc.lines[i]!, c),
  }));
}

/** Header tags of a sales document (as an invoice writes them). */
export async function writeSalesDocumentTags(tx: Tx, tenantId: string, txnId: string, companyId: string | null, tagIds: string[] | undefined) {
  const keep = tagIds === undefined ? await headerOnlyTags(tx, tenantId, txnId) : [];
  await writeHeaderTags(tx, tenantId, txnId, companyId, tagIds, keep);
}

// ─── Sales tax (U-147, sales-tax-setup-v1) ─────────────────────────

/** The edited document's id and sales tax (its saved rates are kept, Q-P23i). */
async function existingSalesTax(executor: DbOrTx, tenantId: string, id: string) {
  const [row] = await executor.select({ id: transactions.id, salesTaxId: transactions.salesTaxId }).from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, id))).limit(1);
  return row ?? null;
}

/**
 * Resolves the document's sales tax and line codes (sales-tax.service
 * resolveDocumentTax) and, on the sales tax path, sets each line's taxable
 * flag from its code.
 */
async function applyDocumentTax(
  executor: DbOrTx, tenantId: string, companyId: string | null | undefined,
  company: Awaited<ReturnType<typeof loadSalesCompany>>, customer: { defaultSalesTaxId?: string | null; taxCodeId?: string | null } | null,
  input: { salesTaxId?: string | null; useCurrentRates?: boolean; lines: ReadonlyArray<{ taxRate?: unknown; taxCodeId?: string | null }> },
  lines: ResolvedInvoiceLine[], existing: { id: string; salesTaxId: string | null } | null,
) {
  const tax = await salesTaxSvc.resolveDocumentTax(executor, tenantId, companyId, company, customer, {
    salesTaxId: input.salesTaxId, useCurrentRates: input.useCurrentRates,
    lines: lines.map((l, i) => ({
      taxRate: input.lines[i]?.taxRate, taxCodeId: input.lines[i]?.taxCodeId ?? null, isTaxable: l.isTaxable,
      itemTaxCodeId: l.itemTaxCodeId ?? null, isSubtotal: l.itemType === 'subtotal' || l.itemType === 'group',
    })),
  }, existing);
  if (tax.codes) lines.forEach((l, i) => { l.taxCode = tax.codes![i]; l.isTaxable = tax.codes![i]!.taxable; });
  return tax;
}

/** The preview's salesTax: the computed members with their names (null on the legacy path). */
export async function previewSalesTax(
  executor: DbOrTx, tenantId: string, companyId: string | null | undefined,
  tax: salesTaxSvc.DocTaxResolution, computed: { salesTaxMembers?: Array<{ itemId: string; rate: string; tax: string }> }, sign = 1,
) {
  if (!tax.unit) return null;
  const co = await salesTaxSvc.rowCompanyId(executor, tenantId, companyId);
  const unit = co ? await salesTaxSvc.loadUnit(executor, tenantId, co, tax.unit.id) : null;
  const names = new Map((unit?.members ?? []).map((m) => [m.itemId, m.name]));
  return salesTaxSvc.computedSalesTax(tax.unit, names, computed.salesTaxMembers, sign);
}