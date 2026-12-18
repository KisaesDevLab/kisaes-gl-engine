// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Report Packs — memorized-report sections (report-packs-memorized-v1,
// ClientLedger U-336).
//
// A `memorized-report` item names a saved report (report_definitions) of the
// pack's company. ClientLedger makes its packs itself and draws every kind.
// This renderer (MyBooks Online, generic and limited) draws:
//   - builder reports without period or compare columns, with the pack's
//     period (or as-of date), through the Report Builder run; and
//   - standard reports whose key names one of the curated table reports below
//     and whose saved options are only basis, dates, collapsed or header, with
//     the pack's period (and the saved basis), through the same table path as
//     a plain pack section.
// Any other memorized report (its own period, period or compare columns, a
// standard report outside the set) is recorded as a skipped section with
// "Made in ClientLedger only" (PackSectionSkipped), whatever the pack's
// onError: it is not an error.

import { and, eq } from 'drizzle-orm';
import {
  formatIsoUS,
  getReportDef,
  resolveReportDates,
  type ReportPackItemOptions,
} from '@kis-books/shared';
import { db } from '../db/index.js';
import { companies, reportDefinitions } from '../db/schema/index.js';
import { REPORT_PACK_RENDERERS, renderReportSectionHtml } from './report-pack-render.js';
import { buildReportPackSectionHtml, escapeHtml } from './report-export.service.js';
import { getEffectivePermissionsForUser } from './permission.service.js';
import { runReport, type RunResult } from './report-builder/run.js';

/** What a skipped section says. */
export const CLIENT_ONLY_MESSAGE = 'Made in ClientLedger only';

/** A section that is skipped by design (not a failure): recorded, never aborts the run. */
export class PackSectionSkipped extends Error {
  constructor(message: string, readonly label: string) {
    super(message);
    this.name = 'PackSectionSkipped';
  }
}

/** Standard memorized reports this renderer draws: the curated table reports of the pack catalog. */
export const ONLINE_STANDARD_REPORT_IDS: readonly string[] = [
  'profit-loss', 'balance-sheet', 'cash-flow', 'trial-balance', 'general-ledger',
  'ar-aging-summary', 'ap-aging-summary', 'expense-by-category', 'transaction-list',
];

/**
 * Saved options of a standard report this renderer can honour: `basis` is
 * applied; `dates` is replaced by the pack's period (ownPeriod is
 * ClientLedger only); `collapsed` and `header` only change the screen. Any
 * other option with a value (filters, columns, extras, tag split, budget …)
 * changes the figures, so such a report is ClientLedger only rather than
 * drawn without it.
 */
const STANDARD_OPTIONS_HONOURED = new Set(['basis', 'dates', 'collapsed', 'header']);

/** null, false, '', [], {}, 'total' (a single-column report), or an object of such. */
function neutral(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === '' || v === 'total') return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.values(v as Record<string, unknown>).every(neutral);
  return false;
}

export type MemorizedPlan =
  | { action: 'missing' }
  | { action: 'standard'; reportId: string; basis?: 'accrual' | 'cash' }
  | { action: 'builder'; mode: 'range' | 'asOf' }
  | { action: 'client-only' };

/** The saved report as this module reads it. */
export interface MemorizedDefinition {
  name: string;
  kind: string;
  definitionJson: Record<string, unknown>;
}

/**
 * Pure: how this renderer handles a memorized-report item. `def` is the live
 * saved report of the pack's company, or null when it was deleted.
 */
export function planMemorizedSection(def: MemorizedDefinition | null, options: ReportPackItemOptions): MemorizedPlan {
  if (!def) return { action: 'missing' };
  if (options.ownPeriod) return { action: 'client-only' };
  const json = def.definitionJson ?? {};
  if (def.kind === 'standard') {
    const key = typeof json['reportKey'] === 'string' ? json['reportKey'] : '';
    const slug = key.replace(/_/g, '-');
    if (!ONLINE_STANDARD_REPORT_IDS.includes(slug)) return { action: 'client-only' };
    const saved = (json['options'] ?? {}) as Record<string, unknown>;
    if (Object.entries(saved).some(([k, v]) => !STANDARD_OPTIONS_HONOURED.has(k) && !neutral(v))) return { action: 'client-only' };
    const basis = saved['basis'] === 'cash' || saved['basis'] === 'accrual' ? saved['basis'] : undefined;
    return basis ? { action: 'standard', reportId: slug, basis } : { action: 'standard', reportId: slug };
  }
  if (def.kind === 'builder') {
    const columns = (json['columns'] ?? {}) as { periods?: unknown; compare?: unknown[] };
    const dates = (json['dates'] ?? {}) as { mode?: unknown };
    if (columns.periods !== undefined || (Array.isArray(columns.compare) && columns.compare.length > 0)) return { action: 'client-only' };
    if (dates.mode !== 'range' && dates.mode !== 'asOf') return { action: 'client-only' };
    return { action: 'builder', mode: dates.mode };
  }
  return { action: 'client-only' };
}

/** Starts of the fiscal years from the one before `from`'s through `to`'s (Report Builder fiscalYearStarts). */
export function fiscalYearStartsFor(from: string, to: string, fyMonth: number): string[] {
  const m = Math.min(Math.max(Math.trunc(fyMonth) || 1, 1), 12);
  const startYear = (d: string): number => {
    const y = Number(d.slice(0, 4));
    const mo = Number(d.slice(5, 7));
    return mo >= m ? y : y - 1;
  };
  const out: string[] = [];
  for (let y = startYear(from) - 1; y <= startYear(to); y++) out.push(`${y}-${String(m).padStart(2, '0')}-01`);
  return out;
}

const SKIP_ROW_KINDS = new Set(['more', 'page_break']);
const BOLD_ROW_KINDS = new Set(['header', 'subtotal', 'total', 'formula']);

/** The columns a summary run fills: detail-field columns are null on every row unless detail rows are shown. */
export function filledColumns(result: Pick<RunResult, 'columns' | 'rows'>): number[] {
  const rows = result.rows.filter((r) => !SKIP_ROW_KINDS.has(r.kind));
  return result.columns.map((_, i) => i).filter((i) => rows.some((r) => r.cells[i] !== null && r.cells[i] !== undefined && r.cells[i] !== ''));
}

/** A Report Builder run as an HTML table: captions indented by level, cells as the engine's exact strings; empty columns left out. */
export function builderTableHtml(result: Pick<RunResult, 'columns' | 'rows' | 'meta'>): string {
  const shown = filledColumns(result);
  const head = `<tr><th></th>${shown.map((i) => `<th style="text-align:right">${escapeHtml(result.columns[i]!.caption)}</th>`).join('')}</tr>`;
  const body = result.rows
    .filter((r) => !SKIP_ROW_KINDS.has(r.kind))
    .map((r) => {
      const weight = BOLD_ROW_KINDS.has(r.kind) ? 'font-weight:600;' : '';
      const caption = r.kind === 'denied' ? `<em>${escapeHtml(r.caption)}</em>` : escapeHtml(r.caption);
      const cells = shown.map((i) => `<td style="text-align:right;font-variant-numeric:tabular-nums">${escapeHtml(r.cells[i] ?? '')}</td>`).join('');
      return `<tr style="${weight}"><td style="padding-left:${8 + r.level * 14}px">${caption}</td>${cells}</tr>`;
    })
    .join('');
  const notes = [...result.meta.notes];
  if (result.meta.truncated) notes.push('This report was cut at the row limit.');
  if (result.meta.hiddenNotice) notes.push('Some accounts are hidden for your role.');
  const notesHtml = notes.length > 0 ? `<p style="margin-top:12px;color:#666;font-size:10px">${notes.map(escapeHtml).join('<br>')}</p>` : '';
  return `<table>${head}${body}</table>${notesHtml}`;
}

export interface MemorizedSectionInput {
  tenantId: string;
  companyId: string;
  companyName: string;
  rangeStart: string;
  rangeEnd: string;
  asOfDate: string;
  options: ReportPackItemOptions;
  defaultBasis: 'accrual' | 'cash';
  defaultTagId: string | null;
  /** The requesting user: the builder run is made with that user's permissions. */
  requestedBy: string | null;
  renderHtml: (html: string, landscape: boolean) => Promise<Uint8Array>;
}

/** The live saved report of the company, or null. */
async function loadDefinition(tenantId: string, companyId: string, id: string | undefined): Promise<MemorizedDefinition | null> {
  if (!id) return null;
  const row = await db.query.reportDefinitions.findFirst({
    where: and(eq(reportDefinitions.tenantId, tenantId), eq(reportDefinitions.companyId, companyId), eq(reportDefinitions.id, id)),
    columns: { name: true, kind: true, definitionJson: true, deletedAt: true },
  });
  if (!row || row.deletedAt) return null;
  return { name: row.name, kind: row.kind, definitionJson: row.definitionJson };
}

/**
 * Draw one memorized-report section. Returns the PDF bytes and the section's
 * label (the saved report's name). Throws PackSectionSkipped for a report this
 * renderer leaves to ClientLedger, and an Error for a deleted one.
 */
export async function renderMemorizedReportSection(input: MemorizedSectionInput): Promise<{ bytes: Uint8Array; label: string }> {
  const def = await loadDefinition(input.tenantId, input.companyId, input.options.definitionId);
  const plan = planMemorizedSection(def, input.options);
  if (plan.action === 'missing') throw new Error('This memorized report was deleted. Replace it or remove it from the pack.');
  const label = def!.name;
  if (plan.action === 'client-only') throw new PackSectionSkipped(CLIENT_ONLY_MESSAGE, label);

  if (plan.action === 'standard') {
    const reportDef = getReportDef(plan.reportId)!;
    const renderer = REPORT_PACK_RENDERERS[plan.reportId]!;
    const params = resolveReportDates(reportDef, { start: input.rangeStart, end: input.rangeEnd }, input.asOfDate);
    const data = await renderer(input.tenantId, input.companyId, params, {
      basis: input.options.basis ?? plan.basis ?? input.defaultBasis,
      tagId: input.options.tagId ?? input.defaultTagId,
      groupBy: null,
      showPct: false,
      compare: false,
    });
    const { html: tableHtml, orientation } = renderReportSectionHtml(plan.reportId, data);
    const dateLabel = reportDef.temporal === 'as-of'
      ? `As of ${formatIsoUS(params['as_of_date'] ?? input.asOfDate)}`
      : `${formatIsoUS(input.rangeStart)} to ${formatIsoUS(input.rangeEnd)}`;
    const html = buildReportPackSectionHtml({ title: label, companyName: input.companyName, dateLabel, tableHtml, footer: '' });
    return { bytes: await input.renderHtml(html, orientation === 'landscape'), label };
  }

  // Builder: run as the requester, with the pack's dates.
  if (!input.requestedBy) throw new Error('This memorized report needs the person who made the pack.');
  const permissions = await getEffectivePermissionsForUser(input.tenantId, input.requestedBy);
  if (!permissions) throw new Error('The person who made the pack can no longer open this company.');
  const company = await db.query.companies.findFirst({
    where: and(eq(companies.tenantId, input.tenantId), eq(companies.id, input.companyId)),
    columns: { fiscalYearStartMonth: true },
  });
  const fyMonth = company?.fiscalYearStartMonth ?? 1;
  const dates = plan.mode === 'range' ? { from: input.rangeStart, to: input.rangeEnd } : { asOf: input.asOfDate };
  const result = await runReport(
    { tenantId: input.tenantId, companyId: input.companyId, permissions, userId: input.requestedBy },
    {
      definitionId: input.options.definitionId!,
      dates,
      fiscalYearStarts: fiscalYearStartsFor(plan.mode === 'range' ? input.rangeStart : input.asOfDate, plan.mode === 'range' ? input.rangeEnd : input.asOfDate, fyMonth),
      ...(input.options.basis ? { basis: input.options.basis } : {}),
      open: [],
      collapsed: [],
      expandAll: false,
      purpose: 'export',
    },
  );
  const dateLabel = plan.mode === 'range'
    ? `${formatIsoUS(input.rangeStart)} to ${formatIsoUS(input.rangeEnd)}`
    : `As of ${formatIsoUS(input.asOfDate)}`;
  const html = buildReportPackSectionHtml({
    title: label, companyName: input.companyName, dateLabel, tableHtml: builderTableHtml(result), footer: '',
  });
  return { bytes: await input.renderHtml(html, filledColumns(result).length > 6), label };
}
