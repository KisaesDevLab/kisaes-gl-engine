// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import { z } from 'zod';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { authenticate } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permission.js';
import { companyContext } from '../middleware/company.js';
import { describe } from '../middleware/describe.js';
import * as dashboardService from '../services/dashboard.service.js';
import * as budgetService from '../services/budget.service.js';
import * as flags from '../services/feature-flags.service.js';
import { closeHandledSuggestions } from '../services/client-suggestion-review.service.js';
import { dashboardTaxEstimatesRouter } from './dashboard-tax-estimates.routes.js';
import { db } from '../db/index.js';
import { portalQuestions, portalReceipts, documentRequests, clientCategorySuggestions } from '../db/schema/index.js';

export const dashboardRouter = Router();
dashboardRouter.use(authenticate);
dashboardRouter.use(requirePermission('dashboard', 'read'));
// Tax Estimator cards (Q52): own guard chain + audience, see dashboard-tax-estimates.routes.ts.
dashboardRouter.use('/tax-estimates', dashboardTaxEstimatesRouter);

// Build the budget-performance panel. Extracted into a helper so the
// single-request /summary endpoint can call the same code path as the
// legacy /budget-performance endpoint.
async function computeBudgetPerformance(tenantId: string) {
  const today = new Date();
  const todayStr = today.toISOString().split('T')[0]!;
  const budgetsList = await budgetService.list(tenantId);
  // Active budget = the one whose FISCAL WINDOW contains today (the old
  // `fiscalYear === calendar year` pick broke for non-January fiscal
  // years, where FY2026 spans two calendar years).
  const activeBudget = budgetsList.data.find((b) => {
    if (!b.isActive) return false;
    const fyStart = String((b as { fiscalYearStart?: string | null }).fiscalYearStart ?? `${b.fiscalYear}-01-01`).slice(0, 10);
    const fyEndYear = parseInt(fyStart.slice(0, 4), 10) + 1;
    const fyEnd = `${fyEndYear}${fyStart.slice(4)}`;
    return fyStart <= todayStr && todayStr < fyEnd;
  });
  if (!activeBudget) return null;

  const year = today.getUTCFullYear();
  const mtdStart = `${year}-${String(today.getUTCMonth() + 1).padStart(2, '0')}-01`;
  const mtdEnd = todayStr;
  const mtdData = await budgetService.buildBudgetVsActual(tenantId, activeBudget.id, mtdStart, mtdEnd);

  // Fiscal YTD — from the budget's own fiscal year start, not Jan 1.
  // buildBudgetVsActual prorates the budget to this window, so YTD
  // actuals compare against the elapsed months' budget instead of the
  // full-year number.
  const ytdStart = String((activeBudget as { fiscalYearStart?: string | null }).fiscalYearStart ?? `${activeBudget.fiscalYear}-01-01`).slice(0, 10);
  const ytdData = await budgetService.buildBudgetVsActual(tenantId, activeBudget.id, ytdStart, mtdEnd);

  return {
    budgetName: activeBudget.name,
    budgetId: activeBudget.id,
    mtd: {
      revenueBudget: mtdData.totalRevenueBudget,
      revenueActual: mtdData.totalRevenueActual,
      expenseBudget: mtdData.totalExpenseBudget,
      expenseActual: mtdData.totalExpenseActual,
      netBudget: mtdData.netIncomeBudget,
      netActual: mtdData.netIncomeActual,
    },
    ytd: {
      revenueBudget: ytdData.totalRevenueBudget,
      revenueActual: ytdData.totalRevenueActual,
      expenseBudget: ytdData.totalExpenseBudget,
      expenseActual: ytdData.totalExpenseActual,
      netBudget: ytdData.netIncomeBudget,
      netActual: ytdData.netIncomeActual,
    },
  };
}

// Fetch the banking-health panel. Inlined copy of the legacy endpoint's
// body so /summary can call it directly. Kept short — no caching semantics
// yet; Promise.allSettled at the call site handles per-panel failure.
async function computeBankingHealth(tenantId: string) {
  const { db } = await import('../db/index.js');
  const { plaidItems, plaidAccountMappings, plaidAccounts } = await import('../db/schema/index.js');
  const { eq, and, sql, inArray } = await import('drizzle-orm');

  const tenantMappings = await db.select({ plaidAccountId: plaidAccountMappings.plaidAccountId }).from(plaidAccountMappings)
    .where(eq(plaidAccountMappings.tenantId, tenantId));
  const mappedAccountIds = tenantMappings.map((m) => m.plaidAccountId);

  let items: any[] = [];
  if (mappedAccountIds.length > 0) {
    const accts = await db.select({ plaidItemId: plaidAccounts.plaidItemId }).from(plaidAccounts)
      .where(inArray(plaidAccounts.id, mappedAccountIds));
    const itemIds = [...new Set(accts.map((a) => a.plaidItemId))];
    if (itemIds.length > 0) {
      items = await db.select().from(plaidItems).where(and(inArray(plaidItems.id, itemIds), sql`removed_at IS NULL`));
    }
  }

  const needsAttention = items.filter((i) =>
    ['login_required', 'pending_disconnect', 'error'].includes(i.itemStatus || ''),
  );

  const pendingFeedCount = await db.execute(sql`
    SELECT COUNT(*) as count FROM bank_feed_items
    WHERE tenant_id = ${tenantId} AND status = 'pending'
  `);

  return {
    totalConnections: items.length,
    needsAttention: needsAttention.length,
    needsAttentionItems: needsAttention.map((i) => ({
      id: i.id, institutionName: i.institutionName, itemStatus: i.itemStatus, errorMessage: i.errorMessage,
    })),
    pendingFeedItems: parseInt((pendingFeedCount.rows[0] as any)?.count || '0'),
  };
}

// Portal-activity panel: client activity that's waiting on a human.
// Four signals — questions the client has answered or asked (status
// 'responded' means the ball is in the firm's court), reminder
// responses sitting unprocessed in the receipts inbox, document
// requests the client fulfilled that nobody has reviewed yet, and
// document requests past their due date. Each count is gated on its
// feature's flag so firms without the portal features get null and no
// banner.
// Exported for test coverage.
export async function computePortalActivity(tenantId: string) {
  const [portalOn, receiptsOn, docReqOn, categorizeOn] = await Promise.all([
    flags.isEnabled(tenantId, 'CLIENT_PORTAL_V1'),
    flags.isEnabled(tenantId, 'RECEIPT_PWA_V1'),
    flags.isEnabled(tenantId, 'RECURRING_DOC_REQUESTS_V1'),
    flags.isEnabled(tenantId, 'PORTAL_CATEGORIZE_V1'),
  ]);
  if (!portalOn && !receiptsOn && !docReqOn && !categorizeOn) return null;

  const countOf = async (q: Promise<Array<{ n: number }>>) => Number((await q)[0]?.n ?? 0);
  const [
    questionsAwaitingReply, receiptsToReview, docRequestsOverdue, docRequestsUnread,
    clientSuggestionsUnread,
  ] = await Promise.all([
    portalOn
      ? countOf(db.select({ n: sql<number>`COUNT(*)::int` }).from(portalQuestions)
          .where(and(eq(portalQuestions.tenantId, tenantId), eq(portalQuestions.status, 'responded'))))
      : 0,
    receiptsOn
      ? countOf(db.select({ n: sql<number>`COUNT(*)::int` }).from(portalReceipts)
          .where(and(
            eq(portalReceipts.tenantId, tenantId),
            // pending_ocr counts too: nothing reads an uploaded receipt on
            // its own, so a new upload stays in that state until staff
            // attach or dismiss it, and it was missing from this count.
            inArray(portalReceipts.status, ['pending_ocr', 'unmatched', 'ocr_failed']),
          )))
      : 0,
    docReqOn
      ? countOf(db.select({ n: sql<number>`COUNT(*)::int` }).from(documentRequests)
          .where(and(
            eq(documentRequests.tenantId, tenantId),
            eq(documentRequests.status, 'pending'),
            sql`${documentRequests.dueDate} IS NOT NULL AND ${documentRequests.dueDate} < NOW()`,
          )))
      : 0,
    docReqOn
      ? countOf(db.select({ n: sql<number>`COUNT(*)::int` }).from(documentRequests)
          .where(and(
            eq(documentRequests.tenantId, tenantId),
            eq(documentRequests.status, 'submitted'),
            sql`${documentRequests.reviewedAt} IS NULL`,
          )))
      : 0,
    // Same predicate as idx_ccs_tenant_unread: a client answered and no
    // staff member has looked yet. Nothing has posted.
    // Answers whose row was already handled another way close first, so
    // they never count (client-suggestion-review.closeHandledSuggestions).
    categorizeOn
      ? countOf(closeHandledSuggestions(tenantId).catch(() => 0).then(() => db.select({ n: sql<number>`COUNT(*)::int` }).from(clientCategorySuggestions)
          .where(and(
            eq(clientCategorySuggestions.tenantId, tenantId),
            eq(clientCategorySuggestions.status, 'pending'),
            sql`${clientCategorySuggestions.reviewedAt} IS NULL`,
          ))))
      : 0,
  ]);
  return {
    questionsAwaitingReply, receiptsToReview, docRequestsOverdue, docRequestsUnread,
    clientSuggestionsUnread,
  };
}

// Bundled dashboard endpoint. Previously the DashboardPage fired nine
// separate useQuery calls on mount — nine independent HTTP round-trips,
// nine DB connections, nine middleware chains. On a fresh load over a
// slow LAN link that's an observable delay, and it also makes the client
// error banner noisier (each query can independently fail).
//
// /summary runs all nine panels in parallel server-side with
// Promise.allSettled so a single panel's failure doesn't collapse the
// ?months= for the revenue/expense trend, clamped to [1, 36]: the trend
// builder runs one aggregate query per month bucket, so an arbitrary
// client-supplied value must not translate into unbounded query fan-out.
function readTrendMonths(req: { query: Record<string, unknown> }): number {
  const parsed = parseInt(req.query['months'] as string) || 6;
  return Math.min(Math.max(parsed, 1), 36);
}

// ─── dashboard-exact-v1: query options and OpenAPI documentation ────
//
// `exact=1` / `exact=true`: money as decimal strings with four places
// (anything else keeps the historical JSON numbers, as register-exact-v1).
// `asOf=YYYY-MM-DD`: the day the panels treat as today; default the
// database's CURRENT_DATE. `dueWithinDays` (payables, 1..90, default 7).
const isoDate = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'not a calendar date');
const exactParam = z.enum(['1', 'true']).optional().describe('money as decimal strings (dashboard-exact-v1)');
const asOfParam = isoDate.optional().describe("YYYY-MM-DD used as today; default the database's CURRENT_DATE. The desktop client sends the company's local date.");
const dueWithinDaysParam = z.coerce.number().int().min(1).max(90).optional()
  .describe('payables: dueThisWeekCount/Amount cover bills due today through today + N days; default 7');
const monthsParam = z.string().optional().describe('trend months, clamped to 1..36, default 6');

const dashboardQuery = z.object({ exact: z.string().optional(), asOf: asOfParam });
const payablesQuery = dashboardQuery.extend({ dueWithinDays: dueWithinDaysParam });

interface DashboardQuery { exact: boolean; asOf?: string; dueWithinDays?: number }

function readDashboardQuery(req: { query: Record<string, unknown> }, payables = false): DashboardQuery {
  const q = (payables ? payablesQuery : dashboardQuery).parse(req.query) as { exact?: string; asOf?: string; dueWithinDays?: number };
  return { exact: q.exact === '1' || q.exact === 'true', asOf: q.asOf, dueWithinDays: q.dueWithinDays };
}

const docQuery = z.object({ exact: exactParam, asOf: asOfParam });
const dashMoney = z.union([z.number(), z.string()])
  .describe('JSON number by default; a decimal string with four decimals when exact=1');
const plDoc = z.object({ revenue: dashMoney, expenses: dashMoney, netIncome: dashMoney });
const snapshotDoc = z.object({ mtd: plDoc, ytd: plDoc });
const trendDoc = z.array(z.object({
  month: z.string().describe("label, e.g. 'Oct 26'"),
  startDate: z.string().describe('YYYY-MM-DD first day of the month'),
  endDate: z.string().describe('YYYY-MM-DD last day of the month'),
  revenue: dashMoney,
  expenses: dashMoney,
}));
const cashEntryDoc = z.object({ id: z.string().uuid(), name: z.string(), accountNumber: z.string().nullable(), balance: dashMoney });
const cashDoc = z.object({ bankAccounts: z.array(cashEntryDoc), creditCards: z.array(cashEntryDoc), totalBank: dashMoney, totalCC: dashMoney });
const overdueRule = 'An invoice is overdue when it is posted, not paid or void, its open amount (balance_due, else total) is above zero, and its due date (txn_date when it has none) is before today.';
const receivablesDoc = z.object({
  totalOutstanding: dashMoney,
  overdueCount: z.number().int(),
  overdueAmount: dashMoney,
  invoiceCount: z.number().int(),
});
const payablesDoc = z.object({
  totalOwed: dashMoney,
  billCount: z.number().int(),
  overdueCount: z.number().int(),
  overdueAmount: dashMoney,
  dueThisWeekCount: z.number().int().describe('bills due today through today + dueWithinDays'),
  dueThisWeekAmount: dashMoney,
  dueWithinDays: z.number().int(),
  creditCount: z.number().int(),
  creditAmount: dashMoney,
  apBalance: dashMoney,
});
const actionItemsDoc = z.object({
  pendingFeedCount: z.number().int(),
  overdueInvoiceCount: z.number().int().describe('same rule as /receivables overdueCount'),
  staleReconciliations: z.array(z.object({ accountName: z.string(), lastReconciled: z.unknown() })),
  pendingDepositCount: z.number().int(),
  pendingDepositAmount: dashMoney,
  printQueueCount: z.number().int(),
  printQueueAmount: dashMoney,
});

// whole response — the client still sees the successful panels and gets
// explicit null for the failing ones. The shape matches the individual
// endpoints one-to-one so the UI code only changed its fetching layer.
// The work queue: four counts of things waiting on a person, each the same
// number the screen it links to would show. Deliberately counts rather than
// lists — the dashboard is the "what needs me today" surface and the screens
// themselves are where the work happens.
//
// Each count is gated on the feature that owns it, so a firm without the
// portal or the review queue gets null for that one rather than a card
// linking somewhere they cannot go.
export async function computeWorkQueue(tenantId: string) {
  const { bankFeedItems, transactions, journalLines, accounts, aiJobs } =
    await import('../db/schema/index.js');
  const [reviewOn, portalOn, docReqOn] = await Promise.all([
    flags.isEnabled(tenantId, 'UNCATEGORIZED_REVIEW_V1'),
    flags.isEnabled(tenantId, 'CLIENT_PORTAL_V1'),
    flags.isEnabled(tenantId, 'RECURRING_DOC_REQUESTS_V1'),
  ]);

  const countOf = async (q: Promise<Array<{ n: number }>>) => Number((await q)[0]?.n ?? 0);

  // Same two halves the Uncategorized screen shows: bank lines nobody has
  // dealt with (status 'pending', as GET /unposted asks for) and amounts
  // already parked in suspense.
  const notPosted = countOf(
    db.select({ n: sql<number>`COUNT(*)::int` }).from(bankFeedItems)
      .where(and(eq(bankFeedItems.tenantId, tenantId), eq(bankFeedItems.status, 'pending'))),
  );
  const inSuspense = countOf(
    db.select({ n: sql<number>`COUNT(DISTINCT ${transactions.id})::int` })
      .from(transactions)
      .innerJoin(journalLines, and(
        eq(journalLines.transactionId, transactions.id),
        eq(journalLines.tenantId, transactions.tenantId),
      ))
      .innerJoin(accounts, and(
        eq(accounts.id, journalLines.accountId),
        eq(accounts.systemTag, 'suspense'),
      ))
      .where(and(eq(transactions.tenantId, tenantId), sql`${transactions.status} NOT IN ('void', 'deleted')`)),
  );

  // "Unresolved" — the Questions tab's own default filter, so the card and
  // the screen agree on what is outstanding.
  const openQuestions = portalOn
    ? countOf(db.select({ n: sql<number>`COUNT(*)::int` }).from(portalQuestions)
        .where(and(eq(portalQuestions.tenantId, tenantId), sql`${portalQuestions.status} <> 'resolved'`)))
    : Promise.resolve(null as number | null);

  // Asked for and not yet sent in. A submitted-but-unreviewed request is
  // staff work, counted by the portal-activity panel instead.
  const openRequests = docReqOn
    ? countOf(db.select({ n: sql<number>`COUNT(*)::int` }).from(documentRequests)
        .where(and(eq(documentRequests.tenantId, tenantId), eq(documentRequests.status, 'pending'))))
    : Promise.resolve(null as number | null);

  // Mirrors the statement-imports disposition CASE: parsed and finished, not
  // yet imported, i.e. waiting for a human to accept the read.
  const statementsPendingReview = countOf(
    db.select({ n: sql<number>`COUNT(*)::int` }).from(aiJobs)
      .where(and(
        eq(aiJobs.tenantId, tenantId),
        eq(aiJobs.jobType, 'ocr_statement'),
        eq(aiJobs.status, 'complete'),
        sql`${aiJobs.importedAt} IS NULL`,
      )),
  );

  const [np, sus, q, dr, st] = await Promise.all([
    notPosted, inSuspense, openQuestions, openRequests, statementsPendingReview,
  ]);
  return {
    // null = the feature that owns this count is off for the tenant; the
    // card is hidden rather than showing a zero that means "not applicable".
    uncategorized: reviewOn ? { notPosted: np, inSuspense: sus, total: np + sus } : null,
    openQuestions: q,
    openRequests: dr,
    statementsPendingReview: st,
  };
}

dashboardRouter.get('/summary', describe({
  summary: 'Every dashboard panel in one request',
  description: 'Panels as the single routes return them, plus `asOf` (the date used as today, shared by every panel) and `errors` (labels of failed panels, whose value is null). exact, asOf and dueWithinDays apply to the snapshot, trend, cashPosition, receivables, payables and actionItems panels (dashboard-exact-v1).',
  query: docQuery.extend({ months: monthsParam, dueWithinDays: dueWithinDaysParam }),
}), async (req, res) => {
  const months = readTrendMonths(req);
  const q = readDashboardQuery(req, true);
  // One "today" for every panel, so a request that straddles midnight
  // cannot mix two dates.
  const asOf = await dashboardService.resolveToday(q.asOf);
  const opts = { exact: q.exact, asOf };
  const [
    snapshot, trend, cashPosition, receivables, payables,
    actionItems, budgetPerformance, bankingHealth, portalActivity, workQueue,
  ] = await Promise.allSettled([
    dashboardService.getFinancialSnapshot(req.tenantId, opts),
    dashboardService.getRevExpTrend(req.tenantId, months, opts),
    dashboardService.getCashPosition(req.tenantId, opts),
    dashboardService.getReceivablesSummary(req.tenantId, opts),
    dashboardService.getPayablesSummary(req.tenantId, { ...opts, dueWithinDays: q.dueWithinDays }),
    dashboardService.getActionItems(req.tenantId, undefined, opts),
    computeBudgetPerformance(req.tenantId),
    computeBankingHealth(req.tenantId),
    computePortalActivity(req.tenantId),
    computeWorkQueue(req.tenantId),
  ]);

  const unwrap = <T>(r: PromiseSettledResult<T>) => r.status === 'fulfilled' ? r.value : null;
  const errored = (r: PromiseSettledResult<unknown>, label: string) =>
    r.status === 'rejected' ? label : null;

  // Client-side error banner reads `errors` to label which panel(s) broke.
  // Matches the labels the old multi-query dashboard used so the UI copy
  // didn't have to change.
  const errors = [
    errored(snapshot, 'Financial snapshot'),
    errored(trend, 'Revenue/expense trend'),
    errored(cashPosition, 'Cash position'),
    errored(receivables, 'Receivables'),
    errored(payables, 'Payables'),
    errored(actionItems, 'Action items'),
    errored(budgetPerformance, 'Budget performance'),
    errored(bankingHealth, 'Banking health'),
    errored(portalActivity, 'Portal activity'),
    errored(workQueue, 'Work queue'),
  ].filter((x): x is string => x !== null);

  // Log server-side failures so an operator looking at the logs sees the
  // underlying cause — the API response only carries the labels.
  for (const panel of [snapshot, trend, cashPosition, receivables, payables, actionItems, budgetPerformance, bankingHealth, portalActivity, workQueue]) {
    if (panel.status === 'rejected') {
      console.warn('[dashboard/summary] panel failed:', panel.reason);
    }
  }

  res.json({
    asOf,
    snapshot: unwrap(snapshot),
    trend: unwrap(trend) ? { data: unwrap(trend) } : null,
    cashPosition: unwrap(cashPosition),
    receivables: unwrap(receivables),
    payables: unwrap(payables),
    actionItems: unwrap(actionItems),
    budgetPerformance: unwrap(budgetPerformance),
    bankingHealth: unwrap(bankingHealth),
    portalActivity: unwrap(portalActivity),
    workQueue: unwrap(workQueue),
    errors,
  });
});

dashboardRouter.get('/snapshot', describe({
  summary: 'Month-to-date and fiscal year-to-date revenue, expenses and net income',
  query: docQuery,
  response: snapshotDoc,
}), async (req, res) => {
  const q = readDashboardQuery(req);
  const data = await dashboardService.getFinancialSnapshot(req.tenantId, q);
  res.json(data);
});

dashboardRouter.get('/trend', describe({
  summary: 'Revenue and expenses per calendar month, oldest first',
  description: 'Months end at the month of asOf (default the database date).',
  query: docQuery.extend({ months: monthsParam }),
  response: z.object({ data: trendDoc }),
}), async (req, res) => {
  const q = readDashboardQuery(req);
  const data = await dashboardService.getRevExpTrend(req.tenantId, readTrendMonths(req), q);
  res.json({ data });
});

dashboardRouter.get('/cash-position', describe({
  summary: 'Stored balances of active bank, cash and credit card accounts',
  description: 'totalCC sums the absolute card balances. asOf is accepted and has no effect (stored balances).',
  query: docQuery,
  response: cashDoc,
}), async (req, res) => {
  const q = readDashboardQuery(req);
  const data = await dashboardService.getCashPosition(req.tenantId, q);
  res.json(data);
});

// U-77 (account-balances-v1): books balance next to the latest bank file's
// ending balance, per bank and card account of the active company.
dashboardRouter.get('/account-balances', companyContext, describe({
  summary: 'Books balance and latest bank-file balance per bank and card account (account-balances-v1)',
  description: 'Response: an array [{accountId, name, accountNumber, kind (bank | card), booksBalance, bankFileBalance, '
    + 'bankFileDate, booksBalanceAtFileDate}] for the active bank, cash and credit card accounts of the company. bankFileBalance '
    + 'is the ending balance of the latest bank file imported into the account (the latest file ending date, then the latest '
    + 'import; undone imports and files without a balance are skipped); bankFileDate its date; booksBalanceAtFileDate the books '
    + 'on that date (posted entries dated on or before it). All three are null when no file with a balance was imported. '
    + 'Register sign: a bank account shows what it holds, a card what is owed (positive = owed). Decimal strings, at least 2 '
    + 'places; never floating point.',
  response: z.array(z.object({
    accountId: z.string().uuid(), name: z.string(), accountNumber: z.string().nullable(), kind: z.enum(['bank', 'card']),
    booksBalance: z.string(), bankFileBalance: z.string().nullable(), bankFileDate: z.string().nullable(),
    booksBalanceAtFileDate: z.string().nullable(),
  })),
}), async (req, res) => {
  res.json(await dashboardService.getAccountBalances(req.tenantId, req.companyId));
});

dashboardRouter.get('/receivables', describe({
  summary: 'Open and overdue invoices',
  description: overdueRule,
  query: docQuery,
  response: receivablesDoc,
}), async (req, res) => {
  const q = readDashboardQuery(req);
  const data = await dashboardService.getReceivablesSummary(req.tenantId, q);
  res.json(data);
});

dashboardRouter.get('/payables', describe({
  summary: 'Open, overdue and soon-due bills, vendor credits and the A/P balance',
  description: 'Overdue: due date before today. Due soon (dueThisWeekCount/Amount): due today through today + dueWithinDays. Bills without a due date count in neither.',
  query: docQuery.extend({ dueWithinDays: dueWithinDaysParam }),
  response: payablesDoc,
}), async (req, res) => {
  const q = readDashboardQuery(req, true);
  const data = await dashboardService.getPayablesSummary(req.tenantId, q);
  res.json(data);
});

dashboardRouter.get('/action-items', describe({
  summary: 'Counts of things waiting on a person',
  description: `overdueInvoiceCount uses the /receivables rule. ${overdueRule} A bank account is stale when it has no complete reconciliation with a statement date in the 30 days before today.`,
  query: docQuery,
  response: actionItemsDoc,
}), async (req, res) => {
  const q = readDashboardQuery(req);
  const data = await dashboardService.getActionItems(req.tenantId, undefined, q);
  res.json(data);
});

dashboardRouter.get('/budget-performance', async (req, res) => {
  // Same code path as /summary — fiscal-window budget selection,
  // fiscal YTD window, prorated budget comparison.
  res.json(await computeBudgetPerformance(req.tenantId));
});

dashboardRouter.get('/banking-health', async (req, res) => {
  const { db } = await import('../db/index.js');
  const { plaidItems, plaidAccountMappings, plaidAccounts, bankFeedItems } = await import('../db/schema/index.js');
  const { eq, and, sql, inArray } = await import('drizzle-orm');

  // Find items connected to this tenant via mappings
  const tenantMappings = await db.select({ plaidAccountId: plaidAccountMappings.plaidAccountId }).from(plaidAccountMappings)
    .where(eq(plaidAccountMappings.tenantId, req.tenantId));
  const mappedAccountIds = tenantMappings.map((m) => m.plaidAccountId);

  let items: any[] = [];
  if (mappedAccountIds.length > 0) {
    const accts = await db.select({ plaidItemId: plaidAccounts.plaidItemId }).from(plaidAccounts)
      .where(inArray(plaidAccounts.id, mappedAccountIds));
    const itemIds = [...new Set(accts.map((a) => a.plaidItemId))];
    if (itemIds.length > 0) {
      items = await db.select().from(plaidItems).where(and(inArray(plaidItems.id, itemIds), sql`removed_at IS NULL`));
    }
  }

  const needsAttention = items.filter((i) =>
    ['login_required', 'pending_disconnect', 'error'].includes(i.itemStatus || ''),
  );

  const pendingFeedCount = await db.execute(sql`
    SELECT COUNT(*) as count FROM bank_feed_items
    WHERE tenant_id = ${req.tenantId} AND status = 'pending'
  `);

  res.json({
    totalConnections: items.length,
    needsAttention: needsAttention.length,
    needsAttentionItems: needsAttention.map((i) => ({
      id: i.id, institutionName: i.institutionName, itemStatus: i.itemStatus, errorMessage: i.errorMessage,
    })),
    pendingFeedItems: parseInt((pendingFeedCount.rows[0] as any)?.count || '0'),
  });
});
