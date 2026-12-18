// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect } from 'vitest';
import {
  REPORT_CATALOG,
  MEMORIZED_REPORT_ID,
  getReportDef,
  resolvePreset,
  resolveReportDates,
  reportPackItemOptionsSchema,
  PACK_MAX_COUNT,
  PACK_WARN_COUNT,
  TAX_ESTIMATOR_REPORT_IDS,
  type ReportDef,
} from './registry.js';

// Fixed "today": Tuesday 2026-07-07 (July, Q3).
const TODAY = new Date(2026, 6, 7);

describe('resolvePreset', () => {
  it('this-month → first..last day of the current month', () => {
    expect(resolvePreset('this-month', TODAY)).toEqual({ start: '2026-07-01', end: '2026-07-31' });
  });

  it('last-month → first..last day of the prior month', () => {
    expect(resolvePreset('last-month', TODAY)).toEqual({ start: '2026-06-01', end: '2026-06-30' });
  });

  it('qtd → first day of current quarter .. today', () => {
    // July is in Q3 (Jul-Sep), which starts 2026-07-01.
    expect(resolvePreset('qtd', TODAY)).toEqual({ start: '2026-07-01', end: '2026-07-07' });
  });

  it('last-quarter → the previous full quarter', () => {
    // Current quarter Q3 starts Jul; previous full quarter is Q2 (Apr-Jun).
    expect(resolvePreset('last-quarter', TODAY)).toEqual({ start: '2026-04-01', end: '2026-06-30' });
  });

  it('last-quarter crosses the year boundary correctly', () => {
    const jan = new Date(2026, 0, 15); // Q1 → previous full quarter is Q4 2025
    expect(resolvePreset('last-quarter', jan)).toEqual({ start: '2025-10-01', end: '2025-12-31' });
  });

  it('ytd → Jan 1 .. today', () => {
    expect(resolvePreset('ytd', TODAY)).toEqual({ start: '2026-01-01', end: '2026-07-07' });
  });

  it('last-year → full prior calendar year', () => {
    expect(resolvePreset('last-year', TODAY)).toEqual({ start: '2025-01-01', end: '2025-12-31' });
  });

  it('custom → empty strings (caller supplies dates)', () => {
    expect(resolvePreset('custom', TODAY)).toEqual({ start: '', end: '' });
  });
});

describe('resolveReportDates', () => {
  const range = { start: '2026-01-01', end: '2026-03-31' };
  const dateRangeDef = getReportDef('profit-loss') as ReportDef;
  const asOfDef = getReportDef('balance-sheet') as ReportDef;

  it('date-range → start_date + end_date', () => {
    expect(resolveReportDates(dateRangeDef, range)).toEqual({
      start_date: '2026-01-01',
      end_date: '2026-03-31',
    });
  });

  it('as-of → as_of_date defaults to range end', () => {
    expect(resolveReportDates(asOfDef, range)).toEqual({ as_of_date: '2026-03-31' });
  });

  it('as-of → as_of_date honors an explicit override', () => {
    expect(resolveReportDates(asOfDef, range, '2026-02-15')).toEqual({ as_of_date: '2026-02-15' });
  });

  it('current-state → empty params', () => {
    const csDef: ReportDef = { ...dateRangeDef, temporal: 'current-state' };
    expect(resolveReportDates(csDef, range)).toEqual({});
  });
});

describe('REPORT_CATALOG', () => {
  it('has unique ids that equal their endpoint', () => {
    const ids = REPORT_CATALOG.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const def of REPORT_CATALOG) expect(def.endpoint).toBe(def.id);
  });

  it('general-ledger renders landscape', () => {
    expect(getReportDef('general-ledger')?.orientation).toBe('landscape');
  });

  it('tax-estimate: a Tax-group document section with a taxpayer option, gated as a Tax Estimator report', () => {
    const def = getReportDef('tax-estimate');
    expect(def).toMatchObject({ group: 'Tax', kind: 'document', temporal: 'as-of', endpoint: 'tax-estimate', options: { taxpayer: true } });
    expect(TAX_ESTIMATOR_REPORT_IDS).toEqual(['tax-estimate']);
    for (const id of TAX_ESTIMATOR_REPORT_IDS) expect(getReportDef(id)).toBeDefined();
    expect(resolveReportDates(def!, { start: '2026-07-01', end: '2026-09-30' })).toEqual({ as_of_date: '2026-09-30' });
  });

  it('memorized-report: a document section with the memorized option (report-packs-memorized-v1)', () => {
    expect(getReportDef(MEMORIZED_REPORT_ID)).toMatchObject({ kind: 'document', temporal: 'date-range', options: { memorized: true } });
    const id = '7d1c3a52-1f4e-4c8a-9d1b-6a2f0e9b4c11';
    expect(reportPackItemOptionsSchema.parse({ definitionId: id, ownPeriod: true })).toEqual({ definitionId: id, ownPeriod: true });
    expect(() => reportPackItemOptionsSchema.parse({ definitionId: 'nope' })).toThrow();
  });

  it('exposes sane pack count bounds', () => {
    expect(PACK_WARN_COUNT).toBeLessThan(PACK_MAX_COUNT);
    expect(PACK_MAX_COUNT).toBe(30);
  });
});

describe('reportPackItemOptionsSchema', () => {
  it('accepts a valid options object', () => {
    const parsed = reportPackItemOptionsSchema.parse({
      basis: 'cash',
      compare: true,
      tagId: '11111111-1111-4111-8111-111111111111',
      groupBy: 'detail_type',
      showPct: true,
    });
    expect(parsed.basis).toBe('cash');
    expect(parsed.compare).toBe(true);
  });

  it('exposes compare on the comparative-capable reports', () => {
    expect(getReportDef('profit-loss')?.options.compare).toBe(true);
    expect(getReportDef('balance-sheet')?.options.compare).toBe(true);
    // Non-comparative reports do not offer it.
    expect(getReportDef('cash-flow')?.options.compare).toBeUndefined();
  });

  it('accepts a tax-estimate taxpayer / scenario and rejects a non-uuid', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(reportPackItemOptionsSchema.parse({ taxpayerId: id, scenarioId: id })).toEqual({ taxpayerId: id, scenarioId: id });
    expect(() => reportPackItemOptionsSchema.parse({ taxpayerId: 'nope' })).toThrow();
  });

  it('accepts an empty object', () => {
    expect(reportPackItemOptionsSchema.parse({})).toEqual({});
  });

  it('rejects unknown keys', () => {
    expect(() => reportPackItemOptionsSchema.parse({ nope: 1 })).toThrow();
  });

  it('accepts the source-document options and rejects bad ones', () => {
    const ok = reportPackItemOptionsSchema.parse({
      omitStatements: true, txnType: 'expense', accountId: '11111111-1111-4111-8111-111111111111', includeVoid: true, includeAttachments: true,
    });
    expect(ok.txnType).toBe('expense');
    expect(() => reportPackItemOptionsSchema.parse({ txnType: 'not_a_type' })).toThrow();
    expect(() => reportPackItemOptionsSchema.parse({ accountId: 'nope' })).toThrow();
  });

  it('lists the source-document sections as date-range documents', () => {
    for (const id of ['bank-reconciliations', 'bank-statements', 'transaction-report']) {
      const def = getReportDef(id);
      expect(def?.kind).toBe('document');
      expect(def?.temporal).toBe('date-range');
    }
    expect(getReportDef('bank-reconciliations')?.options.statements).toBe(true);
    expect(getReportDef('transaction-report')?.options.txnFilters).toBe(true);
  });

  it('rejects a non-uuid tagId', () => {
    expect(() => reportPackItemOptionsSchema.parse({ tagId: 'not-a-uuid' })).toThrow();
  });
});
