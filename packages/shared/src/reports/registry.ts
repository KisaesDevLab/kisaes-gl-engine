// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Report Packs — shared report registry.
//
// A "report pack" is a bulk multi-report combined PDF. The registry below
// is the SINGLE source of truth for which reports a pack can include, their
// temporal shape (date-range vs. as-of vs. current-state), page orientation,
// and which per-report options are configurable. The API render map and the
// pack builder UI both consume it.
//
// This module is intentionally additive: it does NOT drive the existing
// ReportsPage / App routing. It exists solely for the pack feature.

import { z } from 'zod';
import { TXN_TYPE_LABELS } from '../utils/transaction-display.js';

/**
 * How a report's date parameters are shaped:
 *   - date-range     start_date + end_date (P&L, Cash Flow, GL, ...)
 *   - as-of          a single as_of_date (Balance Sheet, AR/AP aging)
 *   - current-state  no date params at all (e.g. live balances)
 */
export type ReportTemporalMode = 'date-range' | 'as-of' | 'current-state';

/** Which per-report toggles a pack item can carry. */
export interface ReportOptionSpec {
  basis?: boolean;
  compare?: boolean;
  tagFilter?: boolean;
  groupBy?: boolean;
  showPct?: boolean;
  // tb-leadsheets: merge each row attachment PDF (stamped) into the
  // pack after the leadsheet pages.
  includeAttachments?: boolean;
  // bank-reconciliations: offer "Include statement after each
  // reconciliation" (on by default; stored as omitStatements when off).
  statements?: boolean;
  // transaction-report: type / account / include-voided filters.
  txnFilters?: boolean;
  // tax-estimate: pick the taxpayer (and optionally a scenario) the section
  // prints. Choices = taxpayers linked to the pack's company (firm-scoped).
  taxpayer?: boolean;
  // financial-statements: pick a saved financial-statements report (its
  // layout, style and settings); rendered live for the pack's period.
  financialStatements?: boolean;
  // memorized-report: pick a saved report (report_definitions) of the pack's
  // company, and whether it keeps its own dates (report-packs-memorized-v1).
  memorized?: boolean;
  // Comparison modes this report supports (mirrors the standalone report's
  // Compare selector). Present only when `compare` is true.
  compareModes?: ReportCompareMode[];
}

// Compare modes shared by the standalone reports and report-pack items.
export type ReportCompareMode = 'previous_period' | 'previous_year' | 'multi_period';

export interface ReportDef {
  /** Stable slug — equals the API endpoint segment (e.g. 'profit-loss'). */
  id: string;
  label: string;
  group: string;
  /** API endpoint slug under /reports (equals `id` for the v1 curated set). */
  endpoint: string;
  temporal: ReportTemporalMode;
  orientation: 'portrait' | 'landscape';
  options: ReportOptionSpec;
  /**
   * 'document' = the section is a finished PDF (reconciliations, statement
   * files, the Transaction Report) rather than a table the pack renders.
   * Such sections ignore the pack's default basis and tag. Omitted = table.
   */
  kind?: 'table' | 'document';
}

/**
 * The curated v1 report set. Every entry is a report that
 * `extractDataAndColumns` renders natively (financial statements, GL,
 * aging summaries, expense-by-category). `id === endpoint`.
 */
export const REPORT_CATALOG: ReportDef[] = [
  {
    id: 'profit-loss',
    label: 'Profit & Loss',
    group: 'Financial',
    endpoint: 'profit-loss',
    temporal: 'date-range',
    orientation: 'portrait',
    options: { basis: true, compare: true, compareModes: ['previous_period', 'previous_year', 'multi_period'], tagFilter: true, groupBy: true, showPct: true },
  },
  {
    id: 'balance-sheet',
    label: 'Balance Sheet',
    group: 'Financial',
    endpoint: 'balance-sheet',
    temporal: 'as-of',
    orientation: 'portrait',
    options: { basis: true, compare: true, compareModes: ['previous_period', 'previous_year'], tagFilter: true, groupBy: true },
  },
  {
    id: 'cash-flow',
    label: 'Cash Flow Statement',
    group: 'Financial',
    endpoint: 'cash-flow',
    temporal: 'date-range',
    orientation: 'portrait',
    options: { tagFilter: true },
  },
  {
    id: 'trial-balance',
    label: 'Trial Balance',
    group: 'Financial',
    endpoint: 'trial-balance',
    temporal: 'date-range',
    orientation: 'portrait',
    options: { tagFilter: true },
  },
  {
    id: 'general-ledger',
    label: 'General Ledger',
    group: 'Detail',
    endpoint: 'general-ledger',
    temporal: 'date-range',
    orientation: 'landscape',
    options: { tagFilter: true },
  },
  {
    id: 'ar-aging-summary',
    label: 'A/R Aging Summary',
    group: 'Receivables',
    endpoint: 'ar-aging-summary',
    temporal: 'as-of',
    orientation: 'portrait',
    options: { tagFilter: true },
  },
  {
    id: 'ap-aging-summary',
    label: 'A/P Aging Summary',
    group: 'Payables',
    endpoint: 'ap-aging-summary',
    temporal: 'as-of',
    orientation: 'portrait',
    options: { tagFilter: true },
  },
  {
    id: 'expense-by-category',
    label: 'Expenses by Category',
    group: 'Expenses',
    endpoint: 'expense-by-category',
    temporal: 'date-range',
    orientation: 'portrait',
    options: { tagFilter: true },
  },
  // project-reports-v1 (U-341): Project Profitability on the pack's basis;
  // Unbilled Costs as of the pack's end date.
  {
    id: 'project-profitability',
    label: 'Project Profitability',
    group: 'Projects',
    endpoint: 'project-profitability',
    temporal: 'date-range',
    orientation: 'landscape',
    options: { basis: true },
  },
  {
    id: 'unbilled-costs',
    label: 'Unbilled Costs',
    group: 'Projects',
    endpoint: 'unbilled-costs',
    temporal: 'as-of',
    orientation: 'landscape',
    options: {},
  },
  {
    id: 'transaction-list',
    label: 'Transaction List',
    group: 'Detail',
    endpoint: 'transaction-list',
    temporal: 'date-range',
    orientation: 'landscape',
    options: { tagFilter: true },
  },
  // ── Source documents. Rendered by the API's document renderers
  // (report-pack-documents.ts), not the table path. Date-range: the pack
  // range picks completed reconciliations by statement date, statements by
  // period end, and transactions by date.
  { id: 'bank-reconciliations', label: 'Bank Reconciliations', group: 'Banking & Source Documents', endpoint: 'bank-reconciliations', temporal: 'date-range', orientation: 'portrait', kind: 'document', options: { statements: true } },
  { id: 'bank-statements', label: 'Bank Statements', group: 'Banking & Source Documents', endpoint: 'bank-statements', temporal: 'date-range', orientation: 'portrait', kind: 'document', options: {} },
  { id: 'transaction-report', label: 'Transaction Report', group: 'Banking & Source Documents', endpoint: 'transaction-report', temporal: 'date-range', orientation: 'portrait', kind: 'document', options: { txnFilters: true, includeAttachments: true } },
  // ── Trial Balance module family (TB Phase 12). Firm-side: the
  // /reports routes 404 client-type users; the pack builder shows them
  // to staff only. Temporal 'as-of': the tax year is the fiscal year
  // containing the as-of date.
  { id: 'tb-workpaper', label: 'TB Workpaper (5-column)', group: 'Trial Balance', endpoint: 'tb-workpaper', temporal: 'as-of', orientation: 'landscape', options: { basis: true } },
  { id: 'tb-grouped', label: 'Grouped Trial Balance', group: 'Trial Balance', endpoint: 'tb-grouped', temporal: 'as-of', orientation: 'landscape', options: { basis: true } },
  { id: 'tb-leadsheets', label: 'Leadsheets', group: 'Trial Balance', endpoint: 'tb-leadsheets', temporal: 'as-of', orientation: 'landscape', options: { basis: true, includeAttachments: true } },
  { id: 'tb-return-order', label: 'Tax Return Order', group: 'Trial Balance', endpoint: 'tb-return-order', temporal: 'as-of', orientation: 'portrait', options: { basis: true } },
  { id: 'tb-tax-basis-pl', label: 'Tax-Basis P&L', group: 'Trial Balance', endpoint: 'tb-tax-basis-pl', temporal: 'as-of', orientation: 'portrait', options: { basis: true } },
  { id: 'tb-flux', label: 'Flux Analysis', group: 'Trial Balance', endpoint: 'tb-flux', temporal: 'as-of', orientation: 'portrait', options: { basis: true } },
  { id: 'tb-aje-listing', label: 'AJE Listing', group: 'Trial Balance', endpoint: 'tb-aje-listing', temporal: 'as-of', orientation: 'portrait', options: {} },
  { id: 'tb-bookkeeper-letter', label: 'Bookkeeper Letter (AJEs)', group: 'Trial Balance', endpoint: 'tb-bookkeeper-letter', temporal: 'as-of', orientation: 'portrait', options: {} },
  { id: 'tb-rje-listing', label: 'Tax RJE Listing', group: 'Trial Balance', endpoint: 'tb-rje-listing', temporal: 'as-of', orientation: 'portrait', options: {} },
  { id: 'tb-code-summary', label: 'Tax Code Summary', group: 'Trial Balance', endpoint: 'tb-code-summary', temporal: 'as-of', orientation: 'portrait', options: { basis: true } },
  { id: 'tb-m1', label: 'Schedule M-1 Preview', group: 'Trial Balance', endpoint: 'tb-m1', temporal: 'as-of', orientation: 'portrait', options: { basis: true } },
  { id: 'tb-m2', label: 'Schedule M-2 Rollforward', group: 'Trial Balance', endpoint: 'tb-m2', temporal: 'as-of', orientation: 'portrait', options: { basis: true } },
  { id: 'tb-workpaper-index', label: 'Workpaper Index', group: 'Trial Balance', endpoint: 'tb-workpaper-index', temporal: 'as-of', orientation: 'portrait', options: {} },
  { id: 'tb-diagnostics', label: 'TB Diagnostics', group: 'Trial Balance', endpoint: 'tb-diagnostics', temporal: 'as-of', orientation: 'portrait', options: { basis: true } },
  // ── Tax Estimator (TAX_ESTIMATOR_V1, MODULE.md D15). Firm staff only;
  // the section is the same PDF as the taxpayer screen's Print / Download.
  // As-of: the tax year is the as-of date's calendar year; a month-end
  // as-of date sets "actuals through" to that month (else the last
  // closed month). Generating it freezes a snapshot (reason report_pack).
  { id: 'tax-estimate', label: 'Tax Estimate', group: 'Tax', endpoint: 'tax-estimate', temporal: 'as-of', orientation: 'portrait', kind: 'document', options: { taxpayer: true } },
  // Financial Statements (FINANCIAL_STATEMENTS_V1): the report-ready statements
  // built in the Financial Statements builder, rendered live from the books.
  { id: 'financial-statements', label: 'Financial Statements', group: 'Financial Statements', endpoint: 'financial-statements', temporal: 'date-range', orientation: 'portrait', kind: 'document', options: { financialStatements: true } },
  // Memorized reports (report-packs-memorized-v1, ClientLedger U-336): a saved
  // report of the pack's company (`definitionId`, a report_definitions row).
  // ClientLedger draws every kind; the Online renderer draws builder reports
  // without period or compare columns and standard reports of the curated
  // table set above, with the pack's period, and records any other as skipped
  // ("Made in ClientLedger only").
  { id: 'memorized-report', label: 'Memorized Report', group: 'Memorized Reports', endpoint: 'memorized-report', temporal: 'date-range', orientation: 'portrait', kind: 'document', options: { memorized: true } },
];

/** The pack section that names a saved report (report-packs-memorized-v1). */
export const MEMORIZED_REPORT_ID = 'memorized-report';

/** Report ids that need the Financial Statements flags (TRIAL_BALANCE_V1 + FINANCIAL_STATEMENTS_V1). */
export const FINANCIAL_STATEMENT_REPORT_IDS: readonly string[] = ['financial-statements'];

/** Report ids that answer to the Tax Estimator gates (flag + resource + firm staff). */
export const TAX_ESTIMATOR_REPORT_IDS: readonly string[] = ['tax-estimate'];

/** Fast lookup by report id. */
export function getReportDef(id: string): ReportDef | undefined {
  return REPORT_CATALOG.find((r) => r.id === id);
}

export type PeriodPreset =
  | 'this-month'
  | 'last-month'
  | 'qtd'
  | 'last-quarter'
  | 'ytd'
  | 'last-year'
  | 'custom';

/** Warn (soft) at this many reports; hard-cap at PACK_MAX_COUNT. */
export const PACK_WARN_COUNT = 15;
export const PACK_MAX_COUNT = 30;

/** Local-date ISO string (YYYY-MM-DD) built from a Date's local fields. */
function isoLocal(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Resolve a relative period preset to a concrete {start, end} ISO date pair.
 *
 * Pure and testable — `today` is injectable. `custom` returns empty strings;
 * the caller is expected to supply explicit dates in that case.
 */
export function resolvePreset(
  preset: PeriodPreset,
  today: Date = new Date(),
): { start: string; end: string } {
  const y = today.getFullYear();
  const m = today.getMonth(); // 0-based

  switch (preset) {
    case 'this-month': {
      const start = new Date(y, m, 1);
      const end = new Date(y, m + 1, 0);
      return { start: isoLocal(start), end: isoLocal(end) };
    }
    case 'last-month': {
      const start = new Date(y, m - 1, 1);
      const end = new Date(y, m, 0);
      return { start: isoLocal(start), end: isoLocal(end) };
    }
    case 'qtd': {
      const qStartMonth = Math.floor(m / 3) * 3;
      const start = new Date(y, qStartMonth, 1);
      return { start: isoLocal(start), end: isoLocal(today) };
    }
    case 'last-quarter': {
      const currentQStartMonth = Math.floor(m / 3) * 3;
      const start = new Date(y, currentQStartMonth - 3, 1);
      const end = new Date(y, currentQStartMonth, 0);
      return { start: isoLocal(start), end: isoLocal(end) };
    }
    case 'ytd': {
      const start = new Date(y, 0, 1);
      return { start: isoLocal(start), end: isoLocal(today) };
    }
    case 'last-year': {
      const start = new Date(y - 1, 0, 1);
      const end = new Date(y - 1, 11, 31);
      return { start: isoLocal(start), end: isoLocal(end) };
    }
    case 'custom':
    default:
      return { start: '', end: '' };
  }
}

/**
 * Map a resolved {start,end} range (+ optional as-of override) to the query
 * params a given report endpoint expects, based on its temporal mode.
 */
export function resolveReportDates(
  def: ReportDef,
  range: { start: string; end: string },
  asOfOverride?: string,
): Record<string, string> {
  switch (def.temporal) {
    case 'date-range':
      return { start_date: range.start, end_date: range.end };
    case 'as-of':
      return { as_of_date: asOfOverride ?? range.end };
    case 'current-state':
    default:
      return {};
  }
}

/**
 * Zod schema for a pack item's `options_json`. Strict so unknown keys are
 * rejected rather than silently persisted.
 */
export const reportPackItemOptionsSchema = z
  .object({
    basis: z.enum(['accrual', 'cash']).optional(),
    // Legacy packs stored `compare: true` (= previous period); new packs store
    // the mode, mirroring the standalone report's Compare selector.
    compare: z.union([z.boolean(), z.enum(['previous_period', 'previous_year', 'multi_period'])]).optional(),
    tagId: z.string().uuid().nullable().optional(),
    groupBy: z.enum(['detail_type']).nullable().optional(),
    showPct: z.boolean().optional(),
    includeAttachments: z.boolean().optional(),
    // bank-reconciliations: leave the linked statement files out.
    omitStatements: z.boolean().optional(),
    // transaction-report filters.
    txnType: z.string().refine((v) => v in TXN_TYPE_LABELS, 'Unknown transaction type').optional(),
    accountId: z.string().uuid().optional(),
    includeVoid: z.boolean().optional(),
    // tax-estimate: the taxpayer the section prints (required to render) and
    // an optional scenario (default = the year's base scenario).
    taxpayerId: z.string().uuid().optional(),
    scenarioId: z.string().uuid().optional(),
    // financial-statements: the saved report to render live, and whether to
    // keep its own period (default: follow the pack's period).
    fsReportId: z.string().uuid().optional(),
    fsOwnPeriod: z.boolean().optional(),
    // memorized-report (report-packs-memorized-v1): the saved report
    // (report_definitions id, same company; required on that section and
    // refused on any other), and whether it keeps its own dates (default:
    // follow the pack's period).
    definitionId: z.string().uuid().optional(),
    ownPeriod: z.boolean().optional(),
  })
  .strict();

export type ReportPackItemOptions = z.infer<typeof reportPackItemOptionsSchema>;
