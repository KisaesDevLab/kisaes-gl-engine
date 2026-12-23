// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Practice > Report Builder (report packages for clients) and the Practice
// settings, over MCP. Mirrors portal-reports.routes.ts: no portal users, no
// read-only role for changes, requirePermission('reports', 'read') for every
// method, because reports has no full level (hence viewIsEnough). And
// practice-settings.routes.ts: requireResource('banking').
// The routes check no feature flag, but the screens are hidden while theirs
// is off, so the tools ask for it too. PDF files, storage keys and share
// links never leave.

import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { reportInstances } from '../db/schema/index.js';
import * as notices from '../services/portal-report-notice.service.js';
import * as reports from '../services/portal-reports.service.js';
import { getThresholds } from '../services/practice-thresholds.service.js';
import { McpToolError, date, id, optInt, practiceSendingTool, practiceTool, type ToolContext } from './registry.js';
import { untrusted } from './untrusted.js';

const COMMON = { resource: 'reports', flags: ['REPORT_BUILDER_V1'] } as const;

type Json = Record<string, unknown>;
const asObject = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const asBlocks = (v: unknown): Json[] => (Array.isArray(v) ? v.map(asObject) : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** A Report Builder package of the company the tool was called for. */
async function packageInCompany(ctx: ToolContext, reportId: string) {
  const row = await db.query.reportInstances.findFirst({
    where: and(
      eq(reportInstances.tenantId, ctx.tenantId), eq(reportInstances.companyId, ctx.companyId),
      eq(reportInstances.id, reportId), eq(reportInstances.source, 'report_builder'),
    ),
  });
  if (!row) throw new McpToolError('NOT_FOUND', `Report package not found in ${ctx.companyName}.`);
  return row;
}

const blockKey = (b: Json) => str(b['id']) ?? str(b['name']) ?? str(b['report']) ?? str(b['key']) ?? 'unknown';
const blockLabel = (b: Json) => (str(b['name']) ?? str(b['report']) ?? str(b['key']) ?? str(b['type']) ?? 'section').replace(/_/g, ' ');
const sections = (layout: unknown) => asBlocks(layout).map((b) => ({
  type: str(b['type']), name: blockLabel(b),
  ...(Array.isArray(b['kpis']) ? { kpis: b['kpis'].filter((k): k is string => typeof k === 'string') } : {}),
}));

/** Computed amounts are numbers in the snapshot; hand them out as decimal strings. */
function decimals(value: unknown, key = ''): unknown {
  if (typeof value === 'number') return key === 'fiscalYear' ? value : value.toFixed(2);
  if (Array.isArray(value)) return value.map((v) => decimals(v));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decimals(v, k)]));
  return value;
}

type Package = Awaited<ReturnType<typeof packageInCompany>>;

function contents(r: Package) {
  const data = asObject(r.dataSnapshotJsonb);
  const names = asObject(data['kpi_names']);
  const status = asObject(data['kpi_status']);
  const blocks = asObject(data['blocks']);
  const failed = (b: Json) => asObject(blocks[blockKey(b)])['error'] !== undefined;
  const layout = asBlocks(r.layoutSnapshotJsonb);
  return {
    calculated: data['kpis'] !== undefined,
    kpis: Object.entries(asObject(data['kpis'])).map(([key, value]) => ({
      key, name: str(names[key]) ?? key, value: String(value), ...(status[key] ? { status: status[key] } : {}),
    })),
    sections: layout.filter((b) => b['type'] !== 'kpi-row').map((b) => ({
      type: str(b['type']), name: blockLabel(b),
      ...(failed(b) ? { unavailable: true } : { data: decimals(asObject(blocks[blockKey(b)])['data'] ?? null) }),
    })),
    unavailable_sections: layout.filter(failed).map(blockLabel),
    summary_text: untrusted(str(data['ai_summary']), 'report summary'),
  };
}

const heading = (r: Package, templateName: string | null) => ({
  id: r.id, template: templateName, period_start: r.periodStart, period_end: r.periodEnd,
  status: r.status, version: r.version, created_at: r.createdAt, published_at: r.publishedAt,
});

async function templateNames(ctx: ToolContext): Promise<Map<string, string>> {
  return new Map((await reports.listTemplates(ctx.tenantId)).map((t) => [t.id, t.name]));
}
const nameOf = (names: Map<string, string>, r: Package) => (r.templateId ? names.get(r.templateId) ?? null : null);

practiceTool('list_report_templates', {
  ...COMMON,
  title: 'Report package templates',
  description: 'The templates a client report package can be prepared from, with their sections, and the KPIs available. Reads only; templates are edited in the app.',
  input: {},
  mode: 'read',
  handler: async (_p, ctx) => {
    const [templates, kpis] = await Promise.all([reports.listTemplates(ctx.tenantId), reports.getCatalog(ctx.tenantId)]);
    return {
      total: templates.length,
      templates: templates.slice(0, 200).map((t) => ({ id: t.id, name: t.name, description: t.description, default_period: t.defaultPeriod, sections: sections(t.layoutJsonb) })),
      kpis: kpis.slice(0, 200).map((k) => ({ key: k.key, name: k.name, category: k.category, format: k.format, custom: k.source === 'custom' })),
    };
  },
});

practiceTool('list_report_packages', {
  ...COMMON,
  title: 'Report packages',
  description: 'The report packages prepared for this company, newest first, with period, status (draft, review, published, archived) and version. Reads only.',
  input: { limit: optInt('How many (default 50)', 200) },
  mode: 'read',
  handler: async (p, ctx) => {
    const [rows, names] = await Promise.all([reports.listInstances(ctx.tenantId, ctx.companyId), templateNames(ctx)]);
    return { total: rows.length, packages: rows.slice(0, p.limit ?? 50).map((r) => heading(r, nameOf(names, r))) };
  },
});

practiceTool('get_report_package', {
  ...COMMON,
  title: 'Report package',
  description: 'One report package: its KPIs, section figures, summary text and comments, and the portal contacts who can see it once it is published. '
    + 'The figures are those stored when it was last calculated. Reads only; the PDF is opened in the app.',
  input: { report_id: id('The report package') },
  mode: 'read',
  handler: async (p, ctx) => {
    const r = await packageInCompany(ctx, p.report_id);
    const [names, comments, readers] = await Promise.all([
      templateNames(ctx), reports.listComments(ctx.tenantId, r.id), notices.listReportNoticeRecipients(ctx.tenantId, r.id),
    ]);
    return {
      ...heading(r, nameOf(names, r)), ...contents(r),
      comments_total: comments.length,
      comments: comments.slice(-50).map((c) => ({ at: c.createdAt, section: c.blockRef, text: untrusted(c.body, 'report comment') })),
      portal_contacts: readers.map((c) => ({ contact_id: c.contactId, name: c.name, email: c.email })),
    };
  },
});

practiceTool('prepare_report_package', {
  ...COMMON, viewIsEnough: true,
  title: 'Prepare a report package',
  description: 'Creates a draft report package for this company from a template and calculates its figures from the books. '
    + 'A draft is seen by staff only: nothing is published or sent, and the books do not change.',
  input: {
    template_id: id('The template (list_report_templates)'),
    period_start: date('First day of the period'), period_end: date('Last day of the period, included'),
  },
  mode: 'write', simpleMode: null,
  handler: async (p, ctx) => {
    const { id: reportId } = await reports.createInstance(ctx.tenantId, ctx.userId, {
      templateId: p.template_id, companyId: ctx.companyId, periodStart: p.period_start, periodEnd: p.period_end,
    });
    const r = await packageInCompany(ctx, reportId);
    return { ...heading(r, nameOf(await templateNames(ctx), r)), ...contents(r) };
  },
});

practiceTool('recalculate_report_package', {
  ...COMMON, viewIsEnough: true,
  title: 'Recalculate a report package',
  description: 'Calculates the figures of a draft or in-review report package again from the current books. Figures typed over by hand and the summary text stay. '
    + 'Published and archived packages are refused. The books do not change and nobody is contacted.',
  input: { report_id: id('The report package') },
  mode: 'write', simpleMode: null, idempotent: true,
  handler: async (p, ctx) => {
    const before = await packageInCompany(ctx, p.report_id);
    const done = await reports.computeInstance(ctx.tenantId, before.id, ctx.userId);
    return { id: before.id, all_figures_available: done.metricsAvailable, ...contents(await packageInCompany(ctx, before.id)) };
  },
});

async function noticeFor(ctx: ToolContext, reportId: string, contactId: string) {
  const r = await packageInCompany(ctx, reportId);
  if (r.status !== 'draft' && r.status !== 'review') {
    throw new McpToolError('ALREADY_PUBLISHED', `This package is ${r.status}. Only a draft or in-review package can be published here. Nothing was changed.`);
  }
  const notice = await notices.previewReportNotice(ctx.tenantId, r.id, contactId);
  if (!notice) throw new McpToolError('NOT_FOUND', `No active portal contact with that id can see the financials of ${ctx.companyName}. get_report_package lists them.`);
  if (notice.optedOut) throw new McpToolError('OPTED_OUT', `${notice.name} has opted out of these emails. Publish it in the app, or name another contact. Nothing was changed.`);
  return { report: r, notice };
}

practiceSendingTool('publish_report_package', {
  ...COMMON, viewIsEnough: true,
  title: 'Publish a report package',
  description: 'Publishes a report package to the client portal and emails one portal contact that it is ready. '
    + 'Every portal contact with access to this company\'s financials can then see it in the portal; the preview names them. A published package can no longer be edited.',
  input: { report_id: id('The report package'), contact_id: id('The portal contact to email (get_report_package lists them)') },
  simpleMode: null,
  recipient: async (p, ctx) => { await noticeFor(ctx, p.report_id, p.contact_id); return p.contact_id; },
  preview: async (p, ctx) => {
    const { report, notice } = await noticeFor(ctx, p.report_id, p.contact_id);
    const [names, readers] = await Promise.all([templateNames(ctx), notices.listReportNoticeRecipients(ctx.tenantId, report.id)]);
    const { kpis, sections: parts, unavailable_sections, summary_text, calculated } = contents(report);
    return {
      show: {
        report: { template: nameOf(names, report), period_start: report.periodStart, period_end: report.periodEnd, version: report.version },
        kpis, sections: parts.map((s) => s.name), unavailable_sections, summary_text, calculated,
        visible_in_portal_to: readers.map((c) => c.name),
        email: { to_name: notice.name, to: notice.email, subject: notice.subject, body: notice.text },
      },
      state: { layout: report.layoutSnapshotJsonb, data: report.dataSnapshotJsonb, status: report.status },
    };
  },
  handler: async (p, ctx) => {
    const done = await reports.setStatus(ctx.tenantId, p.report_id, ctx.userId, 'published');
    const base = {
      published: true, version: done.version, pdf_ready: done.pdfRendered,
      ...(done.pdfRendered ? {} : { pdf_problem: 'The PDF could not be made. Publish it again in the app to retry.' }),
      ...(done.warnings ? { unavailable_sections: done.warnings } : {}),
    };
    // As in the route: only the call that really published writes to the client.
    if (!done.newlyPublished) return { ...base, email_sent: false, email_problem: 'It was already published by someone else, so no email was sent.' };
    let problem = 'The email could not be sent.';
    try {
      const { results, viaStub } = await notices.sendReportPublishedNotice(ctx.tenantId, p.report_id, ctx.userId, p.contact_id);
      if (results[0]?.outcome === 'sent' && !viaStub) return { ...base, email_sent: true, emailed: results[0].name };
      if (viaStub) problem = 'No mail service is set up on this system, so nobody was emailed.';
    } catch (err) {
      // The package is published by now; a mail failure must not read as "nothing happened".
      console.error('[MCP] report notice failed', err);
    }
    return { ...base, email_sent: false, email_problem: problem };
  },
});

practiceTool('get_practice_settings', {
  title: 'Practice settings',
  description: 'The confidence levels that sort bank transactions into the Close Review buckets for this client file, as fractions (0.95 is 95%). Reads only; they are changed in the app.',
  input: {},
  mode: 'read', resource: 'banking', flags: ['AI_BUCKET_WORKFLOW_V1'],
  handler: async (_p, ctx) => {
    const t = await getThresholds(ctx.tenantId);
    return {
      high_confidence: t.bucket3HighConfidence, high_vendor_consistency: t.bucket3HighVendorConsistency,
      medium_confidence: t.bucket3MediumConfidence, bucket4_floor: t.bucket4Floor,
    };
  },
});
