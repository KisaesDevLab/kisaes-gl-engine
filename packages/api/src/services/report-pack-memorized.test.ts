// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// report-packs-memorized-v1 (ClientLedger U-336): what the engine's own pack
// runs do with memorized-report sections. Builder reports without period or
// compare columns and standard reports of the curated table set are drawn
// (titled with the saved report's name); any other is recorded as skipped
// ("Made in ClientLedger only") even when the pack stops on errors; a deleted
// one is a failed section. Chromium is stubbed (HTML is captured).

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('./extraction/queue.js', () => ({ enqueueReportPack: async () => undefined }));
const pdfMocks = vi.hoisted(() => ({ html: [] as string[] }));
vi.mock('./pdf-merge.util.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./pdf-merge.util.js')>();
  const { PDFDocument } = await import('pdf-lib');
  return {
    ...real,
    launchPdfBrowser: async () => ({ close: async () => {} }),
    htmlToPdfBytes: async (_b: unknown, html: string) => {
      pdfMocks.html.push(html);
      const d = await PDFDocument.create();
      d.addPage();
      return d.save();
    },
  };
});

import { BUILDER_STARTERS } from '@kis-books/shared';
import { db } from '../db/index.js';
import { companies, reportPackRuns } from '../db/schema/index.js';
import * as authService from './auth.service.js';
import * as defs from './report-definitions.service.js';
import * as packService from './report-pack.service.js';
import { generateReportPackRun } from './report-pack-generate.service.js';
import {
  CLIENT_ONLY_MESSAGE,
  builderTableHtml,
  fiscalYearStartsFor,
  planMemorizedSection,
} from './report-pack-memorized.js';
import { deleteTenant } from '../routes/sensitive.test-fixtures.js';

const starter = (key: string) => BUILDER_STARTERS.find((s) => s.key === key)!.definition;

describe('planMemorizedSection (pure)', () => {
  const std = (reportKey: string) => ({ name: 'S', kind: 'standard', definitionJson: { schemaVersion: 1, kind: 'standard', reportKey, options: {} } });
  const builder = (json: Record<string, unknown>) => ({ name: 'B', kind: 'builder', definitionJson: json });

  it('missing, standard in and out of the curated set, own period', () => {
    expect(planMemorizedSection(null, {})).toEqual({ action: 'missing' });
    expect(planMemorizedSection(std('profit_loss'), {})).toEqual({ action: 'standard', reportId: 'profit-loss' });
    expect(planMemorizedSection(std('ar_aging_summary'), {})).toEqual({ action: 'standard', reportId: 'ar-aging-summary' });
    expect(planMemorizedSection(std('sales_by_item'), {})).toEqual({ action: 'client-only' });
    expect(planMemorizedSection(std('tb_workpaper'), {})).toEqual({ action: 'client-only' });
    expect(planMemorizedSection(std('profit_loss'), { ownPeriod: true })).toEqual({ action: 'client-only' });
  });

  it('standard: drawn only when its saved options are basis, dates, collapsed, header or empty', () => {
    const withOptions = (options: Record<string, unknown>) => ({ name: 'S', kind: 'standard', definitionJson: { schemaVersion: 1, kind: 'standard', reportKey: 'profit_loss', options } });
    const plain = {
      dates: { preset: 'last_month' }, basis: 'cash', columns: 'total', extras: [], filters: { accountIds: [], contactIds: [] },
      tagSplit: null, budgetId: null, collapsed: [['income']], header: { title: 'For the bank', hideLogo: false },
    };
    expect(planMemorizedSection(withOptions(plain), {})).toEqual({ action: 'standard', reportId: 'profit-loss', basis: 'cash' });
    for (const changed of [
      { filters: { accountIds: ['7d1c3a52-1f4e-4c8a-9d1b-6a2f0e9b4c11'] } },
      { filters: { amount: { min: '100.00' } } },
      { extras: ['ytd'] },
      { columns: 'month' },
      { tagSplit: { tagGroupId: '7d1c3a52-1f4e-4c8a-9d1b-6a2f0e9b4c11' } },
      { budgetId: 'b' },
    ]) {
      expect(planMemorizedSection(withOptions({ ...plain, ...changed }), {}), JSON.stringify(changed)).toEqual({ action: 'client-only' });
    }
  });

  it('builder: drawn without period or compare columns, else ClientLedger only', () => {
    expect(planMemorizedSection(builder(starter('profit_loss') as never), {})).toEqual({ action: 'builder', mode: 'range' });
    expect(planMemorizedSection(builder(starter('balance_sheet') as never), {})).toEqual({ action: 'builder', mode: 'asOf' });
    expect(planMemorizedSection(builder(starter('profit_loss_by_month') as never), {})).toEqual({ action: 'client-only' });
    const withCompare = { ...(starter('profit_loss') as unknown as Record<string, unknown>) };
    withCompare['columns'] = { ...(withCompare['columns'] as object), compare: [{ kind: 'prior_year' }] };
    expect(planMemorizedSection(builder(withCompare), {})).toEqual({ action: 'client-only' });
    expect(planMemorizedSection(builder(starter('profit_loss') as never), { ownPeriod: true })).toEqual({ action: 'client-only' });
  });

  it('fiscalYearStartsFor covers the year before through the last', () => {
    expect(fiscalYearStartsFor('2026-10-01', '2026-10-31', 1)).toEqual(['2025-01-01', '2026-01-01']);
    expect(fiscalYearStartsFor('2026-06-01', '2026-07-31', 7)).toEqual(['2024-07-01', '2025-07-01', '2026-07-01']);
    expect(fiscalYearStartsFor('2024-02-29', '2024-02-29', 3)).toEqual(['2022-03-01', '2023-03-01']);
  });

  it('builderTableHtml keeps the engine strings exactly and escapes captions', () => {
    const html = builderTableHtml({
      columns: [{ key: 'memo', caption: 'Memo', kind: 'field' }, { key: 'a', caption: 'Total', kind: 'amount' }],
      rows: [
        { kind: 'line', nodeId: 'n', level: 1, path: [], caption: 'Rent <office>', cells: [null, '1234.50'], expandable: false, expanded: false },
        { kind: 'more', nodeId: 'n', level: 1, path: [], caption: 'more', cells: ['x', null], expandable: false, expanded: false },
        { kind: 'total', nodeId: 'n', level: 0, path: [], caption: 'Total', cells: [null, '-0.10'], expandable: false, expanded: false },
      ],
      meta: { basis: 'accrual', dates: null, notes: [], truncated: true, hiddenNotice: null, denied: [] },
    });
    expect(html).toContain('1234.50');
    expect(html).toContain('-0.10');
    expect(html).toContain('Rent &lt;office&gt;');
    expect(html).not.toContain('>more<');
    expect(html).toContain('cut at the row limit');
    // The detail-field column is null on every shown row: left out.
    expect(html).not.toContain('Memo');
  });
});

describe('pack runs with memorized-report sections', () => {
  let tenantId = '';
  let companyId = '';
  let ownerId = '';
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const reg = await authService.register({
      email: `packs-mem-${Date.now()}@example.test`, password: 'password123', displayName: 'Owner', companyName: 'Mem Co',
    });
    tenantId = reg.user.tenantId;
    ownerId = reg.user.id;
    companyId = (await db.query.companies.findFirst({ where: eq(companies.tenantId, tenantId) }))!.id;
    const viewer = { userId: ownerId, userRole: 'owner' };
    const make = async (name: string, definition: unknown, kind?: 'builder') =>
      (await defs.createDefinition(tenantId, companyId, viewer, { name, ...(kind ? { kind } : {}), definition } as never)).id;
    ids['stdPl'] = await make('My P&L', { schemaVersion: 1, kind: 'standard', reportKey: 'profit_loss', options: {} });
    ids['stdOther'] = await make('Sales by Item mine', { schemaVersion: 1, kind: 'standard', reportKey: 'sales_by_item', options: {} });
    ids['builderPl'] = await make('Builder P&L', starter('profit_loss'), 'builder');
    ids['builderByMonth'] = await make('Builder by month', starter('profit_loss_by_month'), 'builder');
    ids['gone'] = await make('Gone soon', { schemaVersion: 1, kind: 'standard', reportKey: 'balance_sheet', options: {} });
  }, 120_000);

  afterAll(async () => { if (tenantId) await deleteTenant(tenantId); });

  const runPack = async (onError: 'skip' | 'fail', items: Array<{ reportId: string; options?: Record<string, unknown> }>) => {
    const pack = await packService.createPack(tenantId, companyId, ownerId, {
      name: `Pack ${onError}`, periodPreset: 'custom', customRangeStart: '2026-10-01', customRangeEnd: '2026-10-31', onError, items,
    });
    const run = await packService.createRun(tenantId, companyId, pack.id, ownerId, {}, { attachments: false, transactions: false, requestedBy: ownerId });
    pdfMocks.html = [];
    await generateReportPackRun(run.id);
    return (await db.query.reportPackRuns.findFirst({ where: eq(reportPackRuns.id, run.id) }))!;
  };

  it('draws builder and curated standard reports; skips the rest even when the pack stops on errors', async () => {
    const row = await runPack('fail', [
      { reportId: 'memorized-report', options: { definitionId: ids['stdPl'] } },
      { reportId: 'memorized-report', options: { definitionId: ids['builderPl'] } },
      { reportId: 'memorized-report', options: { definitionId: ids['stdOther'] } },
      { reportId: 'memorized-report', options: { definitionId: ids['builderByMonth'] } },
      { reportId: 'memorized-report', options: { definitionId: ids['stdPl'], ownPeriod: true } },
    ]);
    expect(row.status).toBe('partial');
    const failures = (row.errorJson as { failures: unknown[] }).failures;
    expect(failures).toEqual([
      { reportId: 'memorized-report', message: CLIENT_ONLY_MESSAGE, label: 'Sales by Item mine', skipped: true },
      { reportId: 'memorized-report', message: CLIENT_ONLY_MESSAGE, label: 'Builder by month', skipped: true },
      { reportId: 'memorized-report', message: CLIENT_ONLY_MESSAGE, label: 'My P&L', skipped: true },
    ]);
    const sections = pdfMocks.html.filter((h) => h.includes('Mem Co') && h.includes('<h1>'));
    expect(sections.some((h) => h.includes('My P&amp;L'))).toBe(true);
    expect(sections.some((h) => h.includes('Builder P&amp;L'))).toBe(true);
    // Contents lists the drawn sections by their saved names.
    expect(pdfMocks.html.some((h) => h.includes('Contents') && h.includes('Builder P&amp;L'))).toBe(true);
  });

  it('a deleted memorized report is a failed section (skip mode records it, stop mode stops)', async () => {
    const packItems = [{ reportId: 'profit-loss' }, { reportId: 'memorized-report', options: { definitionId: ids['gone'] } }];
    const pack = await packService.createPack(tenantId, companyId, ownerId, { name: 'Will lose one', items: packItems });
    await defs.deleteDefinition(tenantId, companyId, { userId: ownerId, userRole: 'owner' }, ids['gone']!, 1);
    expect((await packService.getPack(tenantId, pack.id)).items.map((i) => i.missing)).toEqual([false, true]);

    const run = await packService.createRun(tenantId, companyId, pack.id, ownerId, { rangeStart: '2026-10-01', rangeEnd: '2026-10-31' }, { attachments: false, transactions: false, requestedBy: ownerId });
    await generateReportPackRun(run.id);
    const row = (await db.query.reportPackRuns.findFirst({ where: eq(reportPackRuns.id, run.id) }))!;
    expect(row.status).toBe('partial');
    const [failure] = (row.errorJson as { failures: Array<{ message: string; skipped?: boolean }> }).failures;
    expect(failure!.message).toMatch(/deleted/);
    expect(failure!.skipped).toBeUndefined();
  });
});
