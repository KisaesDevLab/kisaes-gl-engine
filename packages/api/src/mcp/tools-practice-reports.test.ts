// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Mail, PDF rendering and file storage are replaced: nothing leaves the test.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

const mail = vi.hoisted(() => ({ isStub: false, fail: false, sent: [] as string[] }));
vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));
vi.mock('../services/portal-reminders.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/portal-reminders.service.js')>();
  return {
    ...actual,
    getMailer: async () => ({ isStub: mail.isStub, send: async (to: string) => { if (mail.fail) throw new Error('smtp down'); mail.sent.push(to); } }),
  };
});
vi.mock('../services/portal-pdf.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/portal-pdf.service.js')>();
  return { ...actual, htmlToPdf: async () => Buffer.from('%PDF-fake') };
});
vi.mock('../services/storage/storage-provider.factory.js', () => ({
  getProviderForTenant: async () => ({ upload: async () => undefined, download: async () => Buffer.from(''), delete: async () => undefined }),
  invalidateProviderCache: () => undefined,
}));

import { db, pool } from '../db/index.js';
import { companies, portalContactCompanies, portalContacts, reminderSuppressions, reportComments, reportInstances } from '../db/schema/index.js';
import { setFlag } from '../services/feature-flags.service.js';
import { setUserPermissions } from '../services/permission.service.js';
import * as reports from '../services/portal-reports.service.js';
import {
  addCompany, callTool, cleanMcpDb, data, failure, makeClient, makeKey, makeStaff, setUpSystem, type TestClient,
} from './practice-test-kit.js';
import { getTool, practiceTool, type CompanyTool } from './registry.js';

const PERIOD = { period_start: '2026-04-01', period_end: '2026-06-30' };
let alpha: TestClient;
let stranger: TestClient;
let sibling = '';
let staffId = '';
let key = '';
let templateId = '';
let strangerTemplate = '';
let ann = '';
let bob = '';

const call = (name: string, args: Record<string, unknown> = {}, k = key) => callTool(k, name, { company_id: alpha.companyId, ...args });
const row = async (id: string) => (await db.select().from(reportInstances).where(eq(reportInstances.id, id)))[0]!;
const prepare = async () => data<{ id: string }>(await call('prepare_report_package', { template_id: templateId, ...PERIOD })).id;
async function contact(email: string, companyId: string, financialsAccess = true) {
  const [c] = await db.insert(portalContacts).values({ tenantId: alpha.tenantId, email, firstName: email.split('@')[0], status: 'active' }).returning();
  await db.insert(portalContactCompanies).values({ contactId: c!.id, companyId, financialsAccess });
  return c!.id;
}
const template = (client: TestClient) => reports.createTemplate(client.tenantId, client.ownerId, {
  name: 'Monthly', layout: [{ type: 'kpi-row', kpis: ['current_ratio', 'ebitda'] }, { type: 'report', key: 'profit_loss' }],
});

beforeAll(async () => {
  await cleanMcpDb();
  await setUpSystem();
  alpha = await makeClient('Alpha', ['REPORT_BUILDER_V1', 'AI_BUCKET_WORKFLOW_V1']);
  stranger = await makeClient('Stranger', ['REPORT_BUILDER_V1']);
  sibling = await addCompany(alpha, 'Sibling Co');
  staffId = await makeStaff(alpha);
  key = await makeKey(staffId, alpha.tenantId, 'practice');
  templateId = (await template(alpha)).id;
  strangerTemplate = (await template(stranger)).id;
  ann = await contact('ann@example.com', alpha.companyId);
  bob = await contact('bob@example.com', alpha.companyId);
}, 60_000);

beforeEach(() => { Object.assign(mail, { isStub: false, fail: false, sent: [] }); });

afterAll(async () => {
  await cleanMcpDb();
  await pool.end();
});

describe('report packages', () => {
  it('prepares a calculated draft from a template, and reads it back without paths or links', async () => {
    const made = data<{ id: string }>(await call('prepare_report_package', { template_id: templateId, ...PERIOD }));
    expect(made).toMatchObject({ template: 'Monthly', status: 'draft', calculated: true, unavailable_sections: [] });
    expect(await row(made.id)).toMatchObject({ companyId: alpha.companyId, createdBy: staffId, status: 'draft' });
    expect(mail.sent).toEqual([]);
    await db.update(reportInstances).set({ pdfUrl: 'secret/path.pdf', shareToken: 'SHARETOKEN', dataSnapshotJsonb: sql`data_snapshot_jsonb || '{"ai_summary": "Sales grew"}'::jsonb` }).where(eq(reportInstances.id, made.id));
    await db.insert(reportComments).values({ instanceId: made.id, authorId: staffId, body: 'Looks fine' });
    const got = await call('get_report_package', { report_id: made.id });
    expect(data(got)).toMatchObject({
      kpis: expect.arrayContaining([expect.objectContaining({ key: 'current_ratio' }), expect.objectContaining({ key: 'ebitda' })]), sections: [{ type: 'report', name: 'profit loss' }],
      summary_text: { untrusted: true, text: 'Sales grew' }, comments: [{ text: { untrusted: true, text: 'Looks fine' } }], // The client's owner is a portal contact from the start.
      portal_contacts: [{ name: 'Alpha Owner' }, { contact_id: ann }, { contact_id: bob }],
    });
    const list = await call('list_report_packages');
    expect(data(list)).toMatchObject({ total: 1, packages: [{ id: made.id, template: 'Monthly' }] });
    expect(JSON.stringify([got, list])).not.toMatch(/secret|SHARETOKEN/);
  });

  it('lists templates with their sections and the KPIs', async () => {
    expect(data(await call('list_report_templates'))).toMatchObject({
      total: 1, templates: [{ id: templateId, sections: [{ kpis: ['current_ratio', 'ebitda'] }, { name: 'profit loss' }] }],
    });
  });

  it('recalculates a draft, not a published package', async () => {
    const id = await prepare();
    await db.update(reportInstances).set({ dataSnapshotJsonb: {} }).where(eq(reportInstances.id, id));
    expect(data(await call('recalculate_report_package', { report_id: id }))).toMatchObject({ calculated: true });
    await db.update(reportInstances).set({ status: 'published' }).where(eq(reportInstances.id, id));
    expect(failure(await call('recalculate_report_package', { report_id: id }))).toMatch(/^PUBLISHED_LOCKED/);
  });

  it('refuses packages and templates of another client, a sibling company or another module', async () => {
    const make = async (c: TestClient, companyId: string) => (await reports.createInstance(c.tenantId, c.ownerId, { companyId, periodStart: PERIOD.period_start, periodEnd: PERIOD.period_end })).id;
    const statement = await make(alpha, alpha.companyId);
    await db.update(reportInstances).set({ source: 'financial_statements' }).where(eq(reportInstances.id, statement));
    for (const report_id of [await make(stranger, stranger.companyId), await make(alpha, sibling), statement]) {
      expect(failure(await call('get_report_package', { report_id }))).toMatch(/^NOT_FOUND/);
      expect(failure(await call('recalculate_report_package', { report_id }))).toMatch(/^NOT_FOUND/);
      expect(failure(await call('publish_report_package', { report_id, contact_id: ann }))).toMatch(/^NOT_FOUND/);
    }
    expect(failure(await call('prepare_report_package', { template_id: strangerTemplate, ...PERIOD }))).toMatch(/^NOT_FOUND/);
  });
});

describe('publish_report_package', () => {
  const token = async (args: Record<string, unknown>) => data<{ confirm_token: string }>(await call('publish_report_package', args)).confirm_token;

  it('previews, then publishes and emails exactly the one contact, with no link in the answer', async () => {
    const args = { report_id: await prepare(), contact_id: ann };
    const first = await call('publish_report_package', args);
    const seen = data<{ confirm_token: string }>(first);
    expect(seen).toMatchObject({ recipient_contact_id: ann, preview: { visible_in_portal_to: ['Alpha Owner', 'ann', 'bob'], email: { to: 'ann@example.com' } } });
    expect([(await row(args.report_id)).status, mail.sent]).toEqual(['draft', []]);
    const done = await call('publish_report_package', { ...args, confirm_token: seen.confirm_token });
    expect(data(done)).toMatchObject({ published: true, pdf_ready: true, email_sent: true, emailed: 'ann' });
    expect([(await row(args.report_id)).status, mail.sent]).toEqual(['published', ['ann@example.com']]);
    expect(JSON.stringify([first, done])).not.toMatch(/https?:\/\//);
    expect(failure(await call('publish_report_package', { ...args, confirm_token: seen.confirm_token }))).toMatch(/^CONFIRM_USED/);
    expect(failure(await call('publish_report_package', args))).toMatch(/^ALREADY_PUBLISHED/);
    expect(mail.sent.length).toBe(1);
  });

  it('does nothing when the figures changed after the preview', async () => {
    const args = { report_id: await prepare(), contact_id: ann };
    const confirm_token = await token(args);
    await reports.patchSnapshot(alpha.tenantId, args.report_id, staffId, { kpiOverrides: { ebitda: '$9' } });
    expect(failure(await call('publish_report_package', { ...args, confirm_token }))).toMatch(/^CHANGED_SINCE_PREVIEW/);
    expect([(await row(args.report_id)).status, mail.sent]).toEqual(['draft', []]);
  });

  it('says the email did not go out when it did not', async () => {
    for (const over of [{ isStub: true }, { fail: true }]) {
      Object.assign(mail, { isStub: false, fail: false }, over);
      const args = { report_id: await prepare(), contact_id: ann };
      expect(data(await call('publish_report_package', { ...args, confirm_token: await token(args) }))).toMatchObject({ published: true, email_sent: false });
    }
  });

  it('refuses contacts who may not see the report or who opted out', async () => {
    const report_id = await prepare();
    for (const contact_id of [await contact('nofin@example.com', alpha.companyId, false), await contact('sib@example.com', sibling), staffId]) {
      expect(failure(await call('publish_report_package', { report_id, contact_id }))).toMatch(/^NOT_FOUND/);
    }
    await db.insert(reminderSuppressions).values({ contactId: bob, reason: 'STOP' });
    expect(failure(await call('publish_report_package', { report_id, contact_id: bob }))).toMatch(/^OPTED_OUT/);
    expect((await row(report_id)).status).toBe('draft');
  });
});

describe('who may use them', () => {
  const code = async (name: string, args: Record<string, unknown>, k: string) => failure(await call(name, args, k))?.split(':')[0];
  const make = () => ({ template_id: templateId, ...PERIOD });

  it('view access to reports is enough to prepare; no access, read-only and portal users are refused', async () => {
    const bk = await makeStaff(alpha, 'bookkeeper');
    const k = await makeKey(bk, alpha.tenantId, 'all');
    await setUserPermissions(alpha.tenantId, bk, { overrides: { reports: 'view' } });
    expect(await code('prepare_report_package', make(), k)).toBeUndefined();
    await setUserPermissions(alpha.tenantId, bk, { overrides: { contacts: 'full' } });
    for (const [name, args] of [['prepare_report_package', make()], ['list_report_packages', {}], ['get_practice_settings', {}]] as const) {
      expect(await code(name, args, k), name).toBe('PERMISSION_DENIED');
    }
    expect(await code('prepare_report_package', make(), await makeKey(await makeStaff(alpha, 'readonly'), alpha.tenantId, 'all'))).toBe('PRACTICE_STAFF_ONLY');
    expect(await code('prepare_report_package', make(), await makeKey(await makeStaff(alpha, 'owner', 'client'), alpha.tenantId, 'all'))).toBe('FEATURE_NOT_AVAILABLE');
  });

  it('scope, client, feature and AI consent still apply', async () => {
    const viewer = await makeKey(staffId, alpha.tenantId, 'practice_read');
    expect([await code('list_report_packages', {}, viewer), await code('prepare_report_package', make(), viewer)]).toEqual([undefined, 'SCOPE_DENIED']);
    expect(failure(await callTool(key, 'list_report_packages', { company_id: stranger.companyId }))).toMatch(/^ACCESS_DENIED/);
    await setFlag(alpha.tenantId, 'REPORT_BUILDER_V1', { enabled: false });
    expect(await code('prepare_report_package', make(), key)).toBe('FEATURE_OFF');
    await setFlag(alpha.tenantId, 'REPORT_BUILDER_V1', { enabled: true });
    await db.update(companies).set({ aiEnabled: false }).where(eq(companies.id, alpha.companyId));
    expect(await code('prepare_report_package', make(), key)).toBe('AI_NOT_OPTED_IN');
    await db.update(companies).set({ aiEnabled: true }).where(eq(companies.id, alpha.companyId));
  });

  it('viewIsEnough keeps the tool a write, and cannot be used on a resource with a full level', () => {
    for (const name of ['prepare_report_package', 'recalculate_report_package', 'publish_report_package']) {
      expect(getTool(name) as CompanyTool, name).toMatchObject({
        scope: 'practice', access: { action: 'update', viewIsEnough: true }, annotations: { readOnlyHint: false }, simpleMode: null,
      });
    }
    for (const resource of ['contacts', ['reports', 'contacts'], []] as const) {
      expect(() => practiceTool('bad_view_tool', {
        title: 'x', description: 'x', input: {}, mode: 'write', simpleMode: null, flags: [], resource, viewIsEnough: true, handler: async () => null,
      })).toThrow(/viewIsEnough/);
    }
    expect(getTool('bad_view_tool')).toBeUndefined();
  });

  it('get_practice_settings shows the levels', async () => {
    expect(data(await call('get_practice_settings'))).toEqual({ high_confidence: 0.95, high_vendor_consistency: 0.95, medium_confidence: 0.7, bucket4_floor: 0.7 });
  });
});
