// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Billable costs (U-128, billable-costs-v1): the costs a client can be
 * billed for (GET /billable-costs), and the claim an invoice makes on them.
 *
 * A cost is a journal line marked billable to a customer (U-50: a check,
 * expense, card charge or bill line, is_billable with contact_id). An
 * invoice line with billableSourceLineId bills it: the line's figures come
 * from the cost (utils/invoice-compute.ts billableFigures), the cost line
 * goes to 'billed' and a billable_cost_links row records which invoice holds
 * it. Rules (the U-128 design, owner answers Q-P20w..z, Q-P20p):
 *   - the cost credits the invoice line's own income account (accountId,
 *     required); the markup credits the company markup account, stored on
 *     the link and kept on every edit;
 *   - a cost is billed whole, once, to its own customer, from a posted
 *     source of the request's company;
 *   - a cost dated in a closed period needs no closing password (nothing of
 *     the source changes); every claim and release is audited on the source.
 */

import { and, eq, inArray, sql } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import { billableCostLinks, contacts, journalLines, transactions } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditBilledState, lockSourceTransactions, type BillableLink } from './billable-links.js';
import type { BillableFigures } from '../utils/invoice-compute.js';

const Decimal = DecimalLib.default || DecimalLib;

/** A row of another company than the request's (company-null rows are in every company). */
function inOtherCompany(row: { companyId: string | null }, companyId: string | null | undefined): boolean {
  return !!companyId && !!row.companyId && row.companyId !== companyId;
}

// ─── GET /billable-costs ────────────────────────────────────────────

export interface BillableCostListFilters {
  contactId?: string;
  projectId?: string;
  limit?: number;
  offset?: number;
}

/**
 * The company's unbilled costs: lines billable to a customer, not billed,
 * on a posted source (not a void reversal), of the request's company (or
 * of none). Sorted by source date, then line id. totalCount and
 * totalAmount (the sum of costAmount) are over every page. projectId
 * (projects-v1, Q-P47ab): a project's costs plus its customer's costs with no
 * project; 'none' only costs with no project. Each item carries its projectId.
 */
export async function listBillableCosts(tenantId: string, filters: BillableCostListFilters, companyId?: string) {
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
  const offset = Math.max(filters.offset ?? 0, 0);
  const where = sql`jl.tenant_id = ${tenantId}
    AND jl.billed_status = 'unbilled' AND jl.is_billable = true AND jl.is_void_reversal = false
    AND t.status = 'posted'
    ${companyId ? sql`AND (t.company_id = ${companyId} OR t.company_id IS NULL)` : sql``}
    ${filters.contactId ? sql`AND jl.contact_id = ${filters.contactId}` : sql``}
    ${filters.projectId === 'none' ? sql`AND jl.project_id IS NULL`
      : filters.projectId ? sql`AND (jl.project_id = ${filters.projectId} OR (jl.project_id IS NULL AND jl.contact_id =
        (SELECT p.customer_id FROM projects p WHERE p.tenant_id = ${tenantId} AND p.id = ${filters.projectId})))` : sql``}`;
  const totals = await db.execute(sql`
    SELECT count(*)::int AS n, coalesce(sum(round(jl.debit - jl.credit, 2)), 0)::text AS amount
    FROM journal_lines jl JOIN transactions t ON t.tenant_id = jl.tenant_id AND t.id = jl.transaction_id
    WHERE ${where}`);
  const rows = await db.execute(sql`
    SELECT jl.id AS source_line_id, jl.transaction_id, t.txn_type, t.txn_number, t.txn_date::text AS txn_date,
      v.display_name AS vendor_name, jl.description, jl.account_id, jl.item_id, jl.quantity::text AS quantity,
      jl.unit_price::text AS unit_price, (jl.debit - jl.credit)::text AS source_amount,
      jl.contact_id, jl.project_id, i.income_account_id
    FROM journal_lines jl
    JOIN transactions t ON t.tenant_id = jl.tenant_id AND t.id = jl.transaction_id
    LEFT JOIN contacts v ON v.tenant_id = t.tenant_id AND v.id = t.contact_id
    LEFT JOIN items i ON i.tenant_id = jl.tenant_id AND i.id = jl.item_id
    WHERE ${where}
    ORDER BY t.txn_date, jl.transaction_id, jl.line_order, jl.id
    LIMIT ${limit} OFFSET ${offset}`);
  let defaultMarkupPercent: string | null = null;
  if (filters.contactId) {
    const [c] = await db.select({ p: contacts.defaultMarkupPercent, companyId: contacts.companyId }).from(contacts)
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, filters.contactId))).limit(1);
    if (c && !inOtherCompany(c, companyId)) defaultMarkupPercent = c.p ?? null;
  }
  const total = (totals.rows[0] ?? { n: 0, amount: '0' }) as { n: number; amount: string };
  return {
    items: (rows.rows as Array<Record<string, string | null>>).map((r) => {
      const source = new Decimal(r['source_amount'] ?? '0');
      return {
        sourceLineId: r['source_line_id']!,
        sourceTransactionId: r['transaction_id']!,
        sourceTxnType: r['txn_type']!,
        sourceNumber: r['txn_number'] ?? null,
        sourceDate: r['txn_date']!,
        contactId: r['contact_id'] ?? null,
        projectId: r['project_id'] ?? null,
        vendorName: r['vendor_name'] ?? null,
        description: r['description'] ?? null,
        expenseAccountId: r['account_id']!,
        itemId: r['item_id'] ?? null,
        quantity: r['quantity'] ?? null,
        unitCost: r['unit_price'] ?? null,
        sourceAmount: source.toFixed(4),
        costAmount: source.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
        suggestedIncomeAccountId: r['income_account_id'] ?? null,
        suggestedIncomeAccountSource: r['income_account_id'] ? 'item' as const : null,
      };
    }),
    totalCount: Number(total.n),
    totalAmount: new Decimal(total.amount).toFixed(2),
    defaultMarkupPercent,
    limit,
    offset,
  };
}

// ─── Unbilled Costs report (U-341, project-reports-v1) ──────────────

export interface UnbilledCostRow {
  sourceLineId: string;
  sourceTransactionId: string;
  sourceTxnType: string;
  sourceNumber: string | null;
  sourceDate: string;
  vendorName: string | null;
  description: string | null;
  expenseAccountId: string;
  /** round2(debit - credit), half away from zero: what an invoice would bill before markup. */
  costAmountExact: string;
}
export interface UnbilledCostProject { projectId: string | null; projectName: string | null; rows: UnbilledCostRow[]; totalExact: string }
export interface UnbilledCostCustomer { customerId: string | null; customerName: string | null; projects: UnbilledCostProject[]; totalExact: string }

/**
 * Unbilled Costs as of a date (U-341, Q-P47ac, review S12): the costs marked
 * billable to a customer, on a posted source dated on or before `asOf`, that
 * no posted invoice dated on or before `asOf` bills. It reads today's links,
 * so a cost billed and later released counts as unbilled at earlier dates too.
 * Customer, then project subtotals ("No project" last); hidden accounts
 * (U-33) are left out. Without `asOf` (today) the costs are those GET
 * /billable-costs lists.
 */
export async function buildUnbilledCosts(
  tenantId: string, asOf: string, companyId: string | null | undefined, hidden: readonly string[] = [],
) {
  const visible = hidden.length > 0
    ? sql`AND jl.account_id NOT IN (${sql.join(hidden.map((id) => sql`${id}::uuid`), sql`, `)})`
    : sql``;
  const rows = await db.execute(sql`
    SELECT jl.id::text AS source_line_id, jl.transaction_id::text AS transaction_id, t.txn_type, t.txn_number,
      t.txn_date::text AS txn_date, v.display_name AS vendor_name, jl.description, jl.account_id::text AS account_id,
      (jl.debit - jl.credit)::text AS source_amount,
      jl.contact_id::text AS contact_id, cu.display_name AS customer_name,
      jl.project_id::text AS project_id, p.name AS project_name
    FROM journal_lines jl
    JOIN transactions t ON t.tenant_id = jl.tenant_id AND t.id = jl.transaction_id
    LEFT JOIN contacts v ON v.tenant_id = t.tenant_id AND v.id = t.contact_id
    LEFT JOIN contacts cu ON cu.tenant_id = jl.tenant_id AND cu.id = jl.contact_id
    LEFT JOIN projects p ON p.tenant_id = jl.tenant_id AND p.id = jl.project_id
    WHERE jl.tenant_id = ${tenantId}
      AND jl.is_billable = true AND jl.billed_status IS NOT NULL AND jl.is_void_reversal = false
      AND t.status = 'posted' AND t.txn_date <= ${asOf}
      ${companyId ? sql`AND (t.company_id = ${companyId} OR t.company_id IS NULL)` : sql``}
      ${visible}
      AND NOT EXISTS (
        SELECT 1 FROM billable_cost_links l
        JOIN transactions inv ON inv.tenant_id = l.tenant_id AND inv.id = l.invoice_id
        WHERE l.tenant_id = ${tenantId} AND l.source_line_id = jl.id AND l.released_at IS NULL
          AND inv.status = 'posted' AND inv.txn_date <= ${asOf})
    ORDER BY t.txn_date, jl.transaction_id, jl.line_order, jl.id`);

  const customers = new Map<string, UnbilledCostCustomer & { byProject: Map<string, UnbilledCostProject> }>();
  let grand = new Decimal(0);
  for (const r of rows.rows as Array<Record<string, string | null>>) {
    const cost = new Decimal(r['source_amount'] ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const ck = r['contact_id'] ?? '';
    let c = customers.get(ck);
    if (!c) {
      c = { customerId: r['contact_id'] ?? null, customerName: r['customer_name'] ?? null, projects: [], totalExact: '0', byProject: new Map() };
      customers.set(ck, c);
    }
    const pk = r['project_id'] ?? '';
    let p = c.byProject.get(pk);
    if (!p) {
      p = { projectId: r['project_id'] ?? null, projectName: r['project_name'] ?? null, rows: [], totalExact: '0' };
      c.byProject.set(pk, p);
    }
    p.rows.push({
      sourceLineId: r['source_line_id']!, sourceTransactionId: r['transaction_id']!, sourceTxnType: r['txn_type']!,
      sourceNumber: r['txn_number'] ?? null, sourceDate: r['txn_date']!, vendorName: r['vendor_name'] ?? null,
      description: r['description'] ?? null, expenseAccountId: r['account_id']!, costAmountExact: cost.toFixed(2),
    });
    p.totalExact = new Decimal(p.totalExact).plus(cost).toFixed(2);
    c.totalExact = new Decimal(c.totalExact).plus(cost).toFixed(2);
    grand = grand.plus(cost);
  }
  const lc = (s: string | null) => (s ?? '').toLowerCase();
  const out: UnbilledCostCustomer[] = [...customers.values()]
    .sort((a, b) => (a.customerId === null ? 1 : 0) - (b.customerId === null ? 1 : 0) || lc(a.customerName).localeCompare(lc(b.customerName)))
    .map(({ byProject, ...c }) => ({
      ...c,
      projects: [...byProject.values()].sort((a, b) => (a.projectId === null ? 1 : 0) - (b.projectId === null ? 1 : 0)
        || lc(a.projectName).localeCompare(lc(b.projectName))),
    }));
  return { title: 'Unbilled Costs', asOfDate: asOf, customers: out, totalExact: grand.toFixed(2) };
}

// ─── Claim ──────────────────────────────────────────────────────────

export interface BillableSource {
  line: typeof journalLines.$inferSelect;
  txn: { id: string; txnType: string; txnNumber: string | null; txnDate: string; status: string; companyId: string | null };
  /** The active link holding the cost, if any, with its invoice's number and company. */
  link: (BillableLink & { invoiceNumber: string | null; invoiceCompanyId: string | null }) | null;
}

/**
 * The cost lines `ids` with their source and active link. With `lockTx`,
 * the source transactions are locked first (id order, review B2) — plus
 * `alsoLockTxnIds` (the sources of the invoice's current links) — and the
 * lines re-read under the lock.
 */
export async function loadBillableSources(
  executor: DbOrTx, tenantId: string, ids: readonly string[],
  opts: { lockTx?: Tx; alsoLockTxnIds?: readonly string[] } = {},
): Promise<Map<string, BillableSource>> {
  const unique = [...new Set(ids)];
  if (opts.lockTx) {
    const pre = unique.length === 0 ? [] : await executor.select({ txnId: journalLines.transactionId }).from(journalLines)
      .where(and(eq(journalLines.tenantId, tenantId), inArray(journalLines.id, unique)));
    await lockSourceTransactions(opts.lockTx, tenantId, [...pre.map((p) => p.txnId), ...(opts.alsoLockTxnIds ?? [])]);
  }
  const out = new Map<string, BillableSource>();
  if (unique.length === 0) return out;
  const lines = await executor.select().from(journalLines)
    .where(and(eq(journalLines.tenantId, tenantId), inArray(journalLines.id, unique)));
  const txnIds = [...new Set(lines.map((l) => l.transactionId))];
  const txns = txnIds.length === 0 ? [] : await executor.select({
    id: transactions.id, txnType: transactions.txnType, txnNumber: transactions.txnNumber, txnDate: transactions.txnDate,
    status: transactions.status, companyId: transactions.companyId,
  }).from(transactions).where(and(eq(transactions.tenantId, tenantId), inArray(transactions.id, txnIds)));
  const links = await executor.select({
    link: billableCostLinks, invoiceNumber: transactions.txnNumber, invoiceCompanyId: transactions.companyId,
  }).from(billableCostLinks)
    .leftJoin(transactions, and(eq(transactions.tenantId, billableCostLinks.tenantId), eq(transactions.id, billableCostLinks.invoiceId)))
    .where(and(
      eq(billableCostLinks.tenantId, tenantId),
      inArray(billableCostLinks.sourceLineId, unique),
      sql`${billableCostLinks.releasedAt} IS NULL`,
    ));
  const txnById = new Map(txns.map((t) => [t.id, t]));
  const linkByLine = new Map(links.map((l) => [l.link.sourceLineId, l]));
  for (const line of lines) {
    const txn = txnById.get(line.transactionId);
    if (!txn) continue;
    const l = linkByLine.get(line.id);
    out.set(line.id, {
      line,
      txn: { ...txn, status: txn.status ?? 'posted' },
      link: l ? { ...l.link, invoiceNumber: l.invoiceNumber ?? null, invoiceCompanyId: l.invoiceCompanyId ?? null } : null,
    });
  }
  return out;
}

export interface BillableCheckResult {
  /** Costs another invoice holds (preview reports them per line; POST / PUT refuse). */
  alreadyBilled: Map<string, { invoiceId: string | null; invoiceNumber: string | null }>;
}

/**
 * Checks the cost lines an invoice request bills (rule 1, rule 8):
 *   409 BILLABLE_COST_UNAVAILABLE  missing (or a stale id), not billable, a
 *       void reversal, on a source not posted, or of another company;
 *   409 BILLABLE_ALREADY_BILLED     held by another invoice (or 'billed' with
 *       no link); details.conflicts[{sourceLineId, invoiceId, invoiceNumber}]
 *       name the invoice only when it is of the request's company;
 *   400 BILLABLE_CONTACT_MISMATCH   the cost's customer is not the invoice's.
 * Every conflicting cost is listed in one response (S12). With
 * `reportBilled` (preview), already-billed costs are returned, not thrown.
 */
export function checkBillableSources(
  sources: Map<string, BillableSource>, ids: readonly string[],
  ctx: { contactId: string; invoiceId: string | null; companyId: string | null | undefined; reportBilled?: boolean },
): BillableCheckResult {
  const unavailable: Array<{ sourceLineId: string }> = [];
  const billed: Array<{ sourceLineId: string; invoiceId?: string; invoiceNumber?: string | null }> = [];
  const mismatch: Array<{ sourceLineId: string }> = [];
  const alreadyBilled = new Map<string, { invoiceId: string | null; invoiceNumber: string | null }>();
  for (const id of ids) {
    const s = sources.get(id);
    if (!s || s.line.isVoidReversal || !s.line.isBillable || !s.line.billedStatus
      || s.txn.status !== 'posted' || inOtherCompany(s.txn, ctx.companyId)) {
      unavailable.push({ sourceLineId: id });
      continue;
    }
    const ours = s.link !== null && ctx.invoiceId !== null && s.link.invoiceId === ctx.invoiceId;
    if (s.line.billedStatus === 'billed' && !ours) {
      // Name the invoice only when the request may see it (rule 8).
      const visible = s.link && !inOtherCompany({ companyId: s.link.invoiceCompanyId }, ctx.companyId);
      billed.push(visible
        ? { sourceLineId: id, invoiceId: s.link!.invoiceId, invoiceNumber: s.link!.invoiceNumber }
        : { sourceLineId: id });
      alreadyBilled.set(id, { invoiceId: visible ? s.link!.invoiceId : null, invoiceNumber: visible ? s.link!.invoiceNumber : null });
      continue;
    }
    if ((s.line.contactId ?? null) !== ctx.contactId) mismatch.push({ sourceLineId: id });
  }
  if (unavailable.length > 0) {
    throw AppError.conflict('One or more costs are no longer available to bill (changed, voided or removed). Reload the costs and try again.',
      'BILLABLE_COST_UNAVAILABLE', { conflicts: unavailable });
  }
  if (billed.length > 0 && !ctx.reportBilled) {
    const first = billed.find((b) => b.invoiceNumber);
    throw AppError.conflict(first
      ? `One or more costs are already on invoice ${first.invoiceNumber}. Reload the costs and try again.`
      : 'One or more costs are already on another invoice. Reload the costs and try again.',
    'BILLABLE_ALREADY_BILLED', { conflicts: billed });
  }
  if (mismatch.length > 0) {
    throw AppError.badRequest('One or more costs are billable to another customer than this invoice’s.',
      'BILLABLE_CONTACT_MISMATCH', { conflicts: mismatch });
  }
  return { alreadyBilled };
}

export interface BillableClaim {
  sourceLineId: string;
  sourceTransactionId: string;
  figures: BillableFigures;
  markupAccountId: string | null;
  /** The active link of this invoice already holding the cost (an edit keeps it). */
  existingLinkId: string | null;
}

/**
 * Writes an invoice's claims, under the source locks its caller took:
 * a new cost goes to 'billed' and gets a link (and a source audit row); a
 * kept one keeps its link, with the markup recomputed. Returns the source
 * line ids newly claimed.
 */
export async function writeClaims(
  tx: Tx, tenantId: string, companyId: string | null, invoiceId: string, claims: readonly BillableClaim[], userId?: string,
): Promise<string[]> {
  const claimed: string[] = [];
  for (const c of claims) {
    const values = {
      costAmount: c.figures.costAmount,
      markupPercent: c.figures.markupPercent,
      markupAmount: c.figures.markupAmount,
      markupAccountId: c.markupAccountId,
    };
    if (c.existingLinkId) {
      await tx.update(billableCostLinks).set(values)
        .where(and(eq(billableCostLinks.tenantId, tenantId), eq(billableCostLinks.id, c.existingLinkId)));
      continue;
    }
    const [line] = await tx.update(journalLines).set({ billedStatus: 'billed' })
      .where(and(
        eq(journalLines.tenantId, tenantId),
        eq(journalLines.id, c.sourceLineId),
        eq(journalLines.billedStatus, 'unbilled'),
      ))
      .returning({ id: journalLines.id });
    if (!line) {
      throw AppError.conflict('A cost is no longer available to bill. Reload the costs and try again.',
        'BILLABLE_COST_UNAVAILABLE', { conflicts: [{ sourceLineId: c.sourceLineId }] });
    }
    await tx.insert(billableCostLinks).values({
      tenantId, companyId, sourceTransactionId: c.sourceTransactionId, sourceLineId: c.sourceLineId, invoiceId,
      ...values, createdBy: userId ?? null,
    });
    await auditBilledState(tx, tenantId, c.sourceTransactionId, c.sourceLineId, 'unbilled', 'billed', invoiceId, userId);
    claimed.push(c.sourceLineId);
  }
  return claimed;
}

/**
 * Maps the database backstops of a claim (review B2): the partial unique
 * index (a second active link for one cost) to 409 BILLABLE_ALREADY_BILLED,
 * a deadlock to 409 RETRY. The transaction is already rolled back.
 */
export async function mapBillableDbErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const err = e as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
    const code = err?.code ?? err?.cause?.code;
    const constraint = err?.constraint ?? err?.cause?.constraint;
    if (code === '23505' && constraint === 'uq_bcl_active_source') {
      throw AppError.conflict('One or more costs are already on another invoice. Reload the costs and try again.',
        'BILLABLE_ALREADY_BILLED', { conflicts: [] });
    }
    if (code === '40P01') {
      throw AppError.conflict('Someone else was changing the same records. Try again.', 'RETRY');
    }
    throw e;
  }
}

/**
 * GET /invoices/:id billableCosts: one entry per cost the invoice bills
 * (its cost and markup journal lines grouped by billableSourceLineId), with
 * the link's figures. A void invoice's costs are released; its last links
 * still describe its lines.
 */
export async function billableCostsForInvoice(
  executor: DbOrTx, tenantId: string, invoiceId: string,
  lines: ReadonlyArray<{ id: string; accountId: string; credit: string | null; debit: string | null; lineRole: string | null; billableSourceLineId: string | null; quantity?: string | null }>,
) {
  const byLine = new Map<string, { cost?: (typeof lines)[number]; markup?: (typeof lines)[number] }>();
  for (const l of lines) {
    if (!l.billableSourceLineId) continue;
    const e = byLine.get(l.billableSourceLineId) ?? {};
    if (l.lineRole === 'billable_markup') e.markup = l; else e.cost = l;
    byLine.set(l.billableSourceLineId, e);
  }
  if (byLine.size === 0) return [];
  const ids = [...byLine.keys()];
  const rows = await executor.select({
    link: billableCostLinks, sourceTxnType: transactions.txnType, sourceNumber: transactions.txnNumber,
  }).from(billableCostLinks)
    .leftJoin(transactions, and(eq(transactions.tenantId, billableCostLinks.tenantId), eq(transactions.id, billableCostLinks.sourceTransactionId)))
    .where(and(
      eq(billableCostLinks.tenantId, tenantId),
      eq(billableCostLinks.invoiceId, invoiceId),
      inArray(billableCostLinks.sourceLineId, ids),
    ))
    .orderBy(sql`${billableCostLinks.createdAt} DESC`, billableCostLinks.id);
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latest.has(r.link.sourceLineId)) latest.set(r.link.sourceLineId, r);
  const money = (l?: (typeof lines)[number]) => new Decimal(l?.credit || '0').minus(l?.debit || '0');
  return ids.map((id) => {
    const e = byLine.get(id)!;
    const r = latest.get(id);
    const amount = money(e.cost).plus(money(e.markup));
    // The invoice's own cost line quantity, as the PDF prints it (review S-6):
    // a later edit of the source line's quantity doesn't move it.
    const sq = e.cost?.quantity;
    const q = sq && !new Decimal(sq).isZero() ? new Decimal(sq) : new Decimal(1);
    return {
      sourceLineId: id,
      sourceTransactionId: r?.link.sourceTransactionId ?? null,
      sourceTxnType: r?.sourceTxnType ?? null,
      sourceNumber: r?.sourceNumber ?? null,
      costAmount: money(e.cost).toFixed(2),
      markupPercent: r ? new Decimal(r.link.markupPercent).toFixed(4) : '0.0000',
      markupAmount: money(e.markup).toFixed(2),
      amount: amount.toFixed(2),
      quantity: q.toString(),
      displayRate: amount.dividedBy(q).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
      incomeAccountId: e.cost?.accountId ?? null,
      markupAccountId: e.markup?.accountId ?? r?.link.markupAccountId ?? null,
      costLineId: e.cost?.id ?? null,
      markupLineId: e.markup?.id ?? null,
      billed: r ? r.link.releasedAt === null : false,
    };
  });
}
