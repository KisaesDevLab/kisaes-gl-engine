// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// report-packs-memorized-v1 (ClientLedger U-336) over HTTP on the full app:
// the memorized-report catalog entry; definitionId checks (400
// PACK_UNKNOWN_DEFINITION) and the option rules; `missing` once the saved
// report is deleted; PUT / DELETE expectedUpdatedAt (409 STALE) and the
// stamp-less PUT unchanged; pack CRUD served to a viewer with hidden accounts
// while runs stay refused; templates leave memorized sections out.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies, reportDefinitions, reportPackTemplates } from '../db/schema/index.js';
import * as defs from '../services/report-definitions.service.js';
import { createCompanyForTenant } from '../services/company.service.js';
import { startSensitiveHarness, type SensitiveHarness } from './sensitive.test-fixtures.js';

let h: SensitiveHarness;
let deletedId = '';
let standardId = '';
let otherCompanyDefId = '';

const PACKS = '/api/v1/reports/packs';
const standard = (reportKey: string) => ({ schemaVersion: 1, kind: 'standard', reportKey, options: {} });

beforeAll(async () => {
  h = await startSensitiveHarness('packs-memorized');
  const viewer = { userId: h.ownerId, userRole: 'owner' };
  standardId = (await defs.createDefinition(h.tenantId, h.companyId, viewer, { name: 'My P&L', definition: standard('profit_loss') })).id;
  deletedId = (await defs.createDefinition(h.tenantId, h.companyId, viewer, { name: 'Old Balance', definition: standard('balance_sheet') })).id;
  const other = (await createCompanyForTenant(h.tenantId, 'Other Co'))!;
  otherCompanyDefId = (await defs.createDefinition(h.tenantId, other.id, viewer, { name: 'Elsewhere', definition: standard('profit_loss') })).id;
}, 120_000);

afterAll(async () => { await h?.close(); });

const memorized = (definitionId: string, extra: Record<string, unknown> = {}) => ({ reportId: 'memorized-report', options: { definitionId, ...extra } });

describe('report-packs-memorized-v1', () => {
  it('lists memorized-report in the catalog', async () => {
    const r = await h.call('owner', 'GET', '/api/v1/reports/catalog');
    expect(r.status).toBe(200);
    expect(r.json.catalog).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'memorized-report', kind: 'document', options: { memorized: true } }),
    ]));
  });

  it('checks definitionId: required, live, same company; options only on that section', async () => {
    const bad = async (items: unknown[]) => h.call('owner', 'POST', PACKS, { name: 'Bad', items });
    const noId = await bad([{ reportId: 'memorized-report', options: {} }]);
    expect(noId.status).toBe(400);
    expect(noId.json.error.code).toBe('PACK_UNKNOWN_DEFINITION');
    const unknown = await bad([{ reportId: 'profit-loss' }, memorized('7d1c3a52-1f4e-4c8a-9d1b-6a2f0e9b4c11')]);
    expect(unknown.status).toBe(400);
    expect(unknown.json.error).toMatchObject({ code: 'PACK_UNKNOWN_DEFINITION', details: { index: 1 } });
    const elsewhere = await bad([memorized(otherCompanyDefId)]);
    expect(elsewhere.status).toBe(400);
    expect(elsewhere.json.error.code).toBe('PACK_UNKNOWN_DEFINITION');
    const misplaced = await bad([{ reportId: 'profit-loss', options: { definitionId: standardId } }]);
    expect(misplaced.status).toBe(400);
    expect(misplaced.json.error.code).toBe('VALIDATION_ERROR');
    const ownPeriodElsewhere = await bad([{ reportId: 'profit-loss', options: { ownPeriod: true } }]);
    expect(ownPeriodElsewhere.status).toBe(400);
  });

  it('saves memorized sections, marks a deleted one missing, and refuses to save it again', async () => {
    const created = await h.call('owner', 'POST', PACKS, {
      name: 'Month end', items: [{ reportId: 'profit-loss' }, memorized(standardId, { ownPeriod: true }), memorized(deletedId)],
    });
    expect(created.status).toBe(201);
    expect(created.json.items.map((i: { missing: boolean }) => i.missing)).toEqual([false, false, false]);
    expect(created.json.items[1].optionsJson).toEqual({ definitionId: standardId, ownPeriod: true });

    // The saved report is deleted (soft) after the pack named it.
    await db.update(reportDefinitions).set({ deletedAt: new Date() })
      .where(and(eq(reportDefinitions.tenantId, h.tenantId), eq(reportDefinitions.id, deletedId)));
    const read = await h.call('owner', 'GET', `${PACKS}/${created.json.id}`);
    expect(read.status).toBe(200);
    expect(read.json.items.map((i: { missing: boolean }) => i.missing)).toEqual([false, false, true]);

    const resend = await h.call('owner', 'PUT', `${PACKS}/${created.json.id}`, {
      name: 'Month end', items: read.json.items.map((i: { reportId: string; optionsJson: unknown }) => ({ reportId: i.reportId, options: i.optionsJson })),
    });
    expect(resend.status).toBe(400);
    expect(resend.json.error).toMatchObject({ code: 'PACK_UNKNOWN_DEFINITION', details: { index: 2 } });

    // Removing the missing section saves; duplicate carries the flag too.
    const fixed = await h.call('owner', 'PUT', `${PACKS}/${created.json.id}`, {
      name: 'Month end', items: [{ reportId: 'profit-loss' }, memorized(standardId)],
    });
    expect(fixed.status).toBe(200);
    expect(fixed.json.items).toHaveLength(2);
    const dup = await h.call('owner', 'POST', `${PACKS}/${created.json.id}/duplicate`);
    expect(dup.status).toBe(201);
    expect(dup.json.items.map((i: { missing: boolean }) => i.missing)).toEqual([false, false]);
  });

  it('PUT and DELETE take expectedUpdatedAt (409 STALE); a PUT without one behaves as before', async () => {
    const created = await h.call('owner', 'POST', PACKS, { name: 'Stamped', items: [{ reportId: 'balance-sheet' }] });
    expect(created.status).toBe(201);
    const first = created.json.updatedAt as string;

    const ok = await h.call('owner', 'PUT', `${PACKS}/${created.json.id}`, { name: 'Stamped 2', items: [], expectedUpdatedAt: first });
    expect(ok.status).toBe(200);
    expect(ok.json.name).toBe('Stamped 2');
    expect(Date.parse(ok.json.updatedAt)).toBeGreaterThan(Date.parse(first));

    const stale = await h.call('owner', 'PUT', `${PACKS}/${created.json.id}`, { name: 'Lost update', items: [], expectedUpdatedAt: first });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatchObject({ code: 'STALE', details: { updatedAt: ok.json.updatedAt } });
    expect((await h.call('owner', 'GET', `${PACKS}/${created.json.id}`)).json.name).toBe('Stamped 2');

    const unstamped = await h.call('owner', 'PUT', `${PACKS}/${created.json.id}`, { name: 'Stamped 3', items: [{ reportId: 'profit-loss' }] });
    expect(unstamped.status).toBe(200);

    const staleDelete = await h.call('owner', 'DELETE', `${PACKS}/${created.json.id}?expectedUpdatedAt=${encodeURIComponent(ok.json.updatedAt)}`);
    expect(staleDelete.status).toBe(409);
    expect(staleDelete.json.error.code).toBe('STALE');
    const del = await h.call('owner', 'DELETE', `${PACKS}/${created.json.id}?expectedUpdatedAt=${encodeURIComponent(unstamped.json.updatedAt)}`);
    expect(del.status).toBe(204);
  });

  it('serves pack CRUD to a viewer with hidden accounts; runs stay refused; a hidden account cannot be named', async () => {
    await h.markWages();
    const catalog = await h.call('bk', 'GET', '/api/v1/reports/catalog');
    expect(catalog.status).toBe(200);
    const created = await h.call('bk', 'POST', PACKS, { name: 'Bookkeeper pack', items: [{ reportId: 'profit-loss' }, memorized(standardId)] });
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    expect((await h.call('bk', 'GET', PACKS)).status).toBe(200);
    expect((await h.call('bk', 'GET', `${PACKS}/${id}`)).status).toBe(200);
    const put = await h.call('bk', 'PUT', `${PACKS}/${id}`, { name: 'Renamed', items: [{ reportId: 'balance-sheet' }], expectedUpdatedAt: created.json.updatedAt });
    expect(put.status).toBe(200);
    expect((await h.call('bk', 'POST', `${PACKS}/${id}/duplicate`)).status).toBe(201);

    const run = await h.call('bk', 'POST', `${PACKS}/${id}/runs`, {});
    expect(run.status).toBe(403);
    expect(run.json.error.code).toBe('SENSITIVE_HIDDEN');

    const hidden = await h.call('bk', 'PUT', `${PACKS}/${id}`, {
      name: 'Renamed', items: [{ reportId: 'transaction-report', options: { accountId: h.acct.wages } }],
    });
    expect(hidden.status).toBe(403);
    expect(hidden.json.error.code).toBe('SENSITIVE_ACCOUNT');
    // Nor in a new pack (the sweep leaves pack create to this test).
    const hiddenNew = await h.call('bk', 'POST', PACKS, {
      name: 'Hidden', items: [{ reportId: 'transaction-report', options: { accountId: h.acct.wages } }],
    });
    expect(hiddenNew.status).toBe(403);
    expect(hiddenNew.json.error.code).toBe('SENSITIVE_ACCOUNT');
    expect((await h.call('bk', 'GET', PACKS)).json.packs.map((p: { name: string }) => p.name)).not.toContain('Hidden');
    // The owner (sees every account) may name it.
    const owner = await h.call('owner', 'PUT', `${PACKS}/${id}`, {
      name: 'Renamed', items: [{ reportId: 'transaction-report', options: { accountId: h.acct.wages } }],
    });
    expect(owner.status).toBe(200);
    // The bookkeeper never sees the hidden account's id, and can't change, copy or delete that pack.
    const read = await h.call('bk', 'GET', `${PACKS}/${id}`);
    expect(read.status).toBe(200);
    expect(read.text).not.toContain(h.acct.wages);
    expect(read.json.items[0]).toMatchObject({ reportId: 'transaction-report', hiddenRefs: true, optionsJson: {} });
    expect((await h.call('owner', 'GET', `${PACKS}/${id}`)).json.items[0].optionsJson).toEqual({ accountId: h.acct.wages });
    for (const [method, path, body] of [
      ['PUT', `${PACKS}/${id}`, { name: 'Dropped', items: [{ reportId: 'transaction-report', options: {} }] }],
      ['POST', `${PACKS}/${id}/duplicate`, undefined],
      ['DELETE', `${PACKS}/${id}`, undefined],
    ] as const) {
      const r = await h.call('bk', method, path, body);
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(r.json.error.code).toBe('SENSITIVE_DEFINITION');
      expect(r.text).not.toContain(h.acct.wages);
    }
    expect((await h.call('owner', 'GET', `${PACKS}/${id}`)).json.items[0].optionsJson).toEqual({ accountId: h.acct.wages });
    expect((await h.call('owner', 'DELETE', `${PACKS}/${id}`)).status).toBe(204);
  });

  it('templates leave memorized sections out', async () => {
    const { saveAsTemplate, applyTemplate } = await import('../services/report-pack-templates.service.js');
    const created = await h.call('owner', 'POST', PACKS, { name: 'For template', items: [memorized(standardId), { reportId: 'profit-loss' }] });
    expect(created.status).toBe(201);
    const tpl = await saveAsTemplate(h.tenantId, created.json.id, h.ownerId, { name: `Tpl ${Date.now()}` });
    try {
      expect(tpl.reportIds).toEqual(['profit-loss']);
      const company = await db.query.companies.findFirst({ where: eq(companies.id, h.companyId) });
      const applied = await applyTemplate(h.tenantId, company!.id, h.ownerId, tpl.id, {}, { allowTaxEstimate: false });
      expect(applied.items.map((i) => i.reportId)).toEqual(['profit-loss']);
    } finally {
      await db.delete(reportPackTemplates).where(eq(reportPackTemplates.id, tpl.id));
    }
  });
});
