// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Practice > 1099 Center, over MCP. Mirrors portal-1099.routes.ts: no portal
// users, no read-only role for changes, requireResource('contacts'). The
// routes check no feature flag, but the screen is hidden while TAX_1099_V1
// is off, so the tools ask for it too.
//
// The 1099 Center covers the whole client file. In a file with more than one
// company these tools count only the payments, and list only the vendors, of
// the company they were called for (its own and the shared ones).
//
// Never here: filing, corrections, TIN matching files, the W-9 document, the
// W-9 link, or a tax id beyond the last four digits the vendor screen shows.

import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { contacts } from '../db/schema/index.js';
import { threshold1099Resolver } from '../services/company-1099-thresholds.service.js';
import * as svc from '../services/portal-1099.service.js';
import { EXCLUSION_REASONS, type VendorStatus } from '../services/portal-1099.status.js';
import { McpToolError, id, optInt, practiceSendingTool, practiceTool, type ToolContext } from './registry.js';
import { scrub } from './tax-id-scrub.js';
import { untrusted } from './untrusted.js';

const COMMON = { resource: 'contacts', flags: ['TAX_1099_V1'] } as const;

const TAX_YEAR = z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number().int().min(2000).max(2099).optional())
  .describe('The calendar year the payments were made in (default: this year)');
const yearOf = (year: number | undefined) => year ?? new Date().getUTCFullYear();

const STATUS_WORDS: Record<VendorStatus, 'w9_needed_now' | 'w9_needed_soon' | 'excluded' | 'ok'> = {
  blocked: 'w9_needed_now', warning: 'w9_needed_soon', excluded: 'excluded', compliant: 'ok',
};

/** Staff notes are free text: a full SSN or EIN typed into one is not passed on. */
const withoutTin = (text: string | null) => (text ? scrub(text) : text);

const scopeNote = (ctx: ToolContext) => (ctx.readCompanyId
  ? { note: `This client file holds several companies. These figures are for ${ctx.companyName} only, and leave out payments recorded with no company; the 1099 Center in the app adds everything up, so check there before relying on who is under the threshold.` }
  : {});

/** A vendor of the company the tool was called for, or one the whole file shares. */
async function vendorInCompany(ctx: ToolContext, contactId: string) {
  const row = await db.query.contacts.findFirst({
    where: and(eq(contacts.tenantId, ctx.tenantId), eq(contacts.id, contactId)),
    columns: { id: true, companyId: true, contactType: true, displayName: true, email: true, phone: true, is1099Eligible: true },
  });
  if (!row || (row.companyId && row.companyId !== ctx.companyId) || !['vendor', 'both'].includes(row.contactType)) {
    throw new McpToolError('NOT_FOUND', `Vendor not found in ${ctx.companyName}. Nothing was changed.`);
  }
  return row;
}

practiceTool('get_1099_summary', {
  ...COMMON,
  title: '1099 overview',
  description: '1099 position for a year: how many vendors are marked for 1099, what they were paid from accounts mapped to a 1099 box, '
    + 'how many are over the reporting threshold, and how many W-9s are missing or expire within 90 days. Reads only.',
  input: { tax_year: TAX_YEAR },
  mode: 'read',
  handler: async (p, ctx) => {
    const year = yearOf(p.tax_year);
    const company = ctx.readCompanyId ?? null;
    const s = await svc.summary(ctx.tenantId, year, company);
    return {
      tax_year: year, threshold: (await threshold1099Resolver(ctx.tenantId, company)).general(year),
      eligible_vendors: s.eligibleVendorCount, reportable_total: s.ytdPaymentTotal.toFixed(2),
      vendors_over_threshold: s.vendorsOverThreshold, w9s_missing: s.w9sMissing, w9s_expiring: s.w9sExpiring,
      excluded_vendors: s.excludedCount, ...scopeNote(ctx),
    };
  },
});

practiceTool('list_1099_vendors', {
  ...COMMON,
  title: '1099 vendors',
  description: 'Vendors with 1099 activity or a 1099 profile, highest total first: amount paid in the year from accounts mapped to a 1099 box, W-9 on file or not, '
    + 'and status. w9_needed_now: over the threshold with no W-9; w9_needed_soon: at 80% or more of it with no W-9. '
    + 'Payments from accounts not mapped to a box are not counted. Reads only, and shows no tax ids.',
  input: {
    tax_year: TAX_YEAR,
    status: z.enum(['w9_needed_now', 'w9_needed_soon', 'excluded', 'ok']).optional().describe('Only vendors with this status'),
    limit: optInt('How many (default 50)', 200),
    offset: z.coerce.number().int().min(0).optional().describe('How many to skip'),
  },
  mode: 'read',
  handler: async (p, ctx) => {
    const year = yearOf(p.tax_year);
    const all = (await svc.listVendors(ctx.tenantId, year, ctx.readCompanyId ?? null))
      .filter((v) => !p.status || STATUS_WORDS[v.status] === p.status)
      .sort((a, b) => b.ytdTotal - a.ytdTotal || a.displayName.localeCompare(b.displayName) || a.contactId.localeCompare(b.contactId));
    const from = p.offset ?? 0;
    return {
      tax_year: year, total: all.length,
      vendors: all.slice(from, from + (p.limit ?? 50)).map((v) => ({
        contact_id: v.contactId, name: v.displayName, eligible: v.is1099Eligible, reportable_total: v.ytdTotal.toFixed(2),
        w9_on_file: v.w9OnFile, status: STATUS_WORDS[v.status], exclusion_reason: v.exclusionReason,
      })),
      ...scopeNote(ctx),
    };
  },
});

practiceTool('get_1099_vendor', {
  ...COMMON,
  title: '1099 vendor details',
  description: 'One vendor\'s 1099 profile: eligible or excluded and why, W-9 status, names and address from the W-9, the last four digits of the tax id, '
    + 'and the W-9 requests made. A request with status "sent" was created; it does not prove that the message arrived. Reads only.',
  input: { contact_id: id('The vendor') },
  mode: 'read',
  handler: async (p, ctx) => {
    const v = await vendorInCompany(ctx, p.contact_id);
    const f = await svc.getProfile(ctx.tenantId, v.id);
    const requests = await svc.listRequestsForContact(ctx.tenantId, v.id);
    const address = [f.mailingAddress.line1, f.mailingAddress.city, f.mailingAddress.state, f.mailingAddress.zip].filter(Boolean).join(', ');
    return {
      contact_id: v.id, name: v.displayName, eligible: f.is1099Eligible,
      excluded: f.exclusionReason !== null, exclusion_reason: f.exclusionReason, exclusion_note: withoutTin(f.exclusionNote),
      w9: {
        on_file: f.w9OnFile, received_at: f.w9CapturedAt, expires_at: f.w9ExpiresAt,
        legal_name: untrusted(f.legalName, 'W-9 form'), business_name: untrusted(f.businessName, 'W-9 form'),
        mailing_address: untrusted(address, 'W-9 form'),
      },
      tax_id_masked: f.tinMasked, tax_id_type: f.tinType, tax_id_match: f.tinMatchStatus,
      backup_withholding: f.backupWithholding, notes: withoutTin(f.notes),
      w9_requests_total: requests.length,
      w9_requests: requests.slice(0, 20).map((r) => ({
        status: r.status, email: r.requestedContactEmail, phone: r.requestedContactPhone,
        created_at: r.sentAt, opened_at: r.viewedAt, completed_at: r.completedAt, expires_at: r.expiresAt,
      })),
    };
  },
});

practiceTool('get_1099_box_mappings', {
  ...COMMON,
  title: '1099 box mappings',
  description: 'Which expense accounts count toward which 1099 form and box, and the active expense accounts mapped to none. '
    + 'Only payments booked to a mapped account count as reportable. Reads only; the mapping is changed in the app.',
  input: {},
  mode: 'read',
  handler: async (_p, ctx) => {
    const view = await svc.listAccountMappings(ctx.tenantId);
    const account = (a: { id: string; accountNumber: string | null; name: string }) => ({ account_id: a.id, number: a.accountNumber, name: a.name });
    return {
      boxes: view.mappings.map((m) => ({ box: m.formBox, label: m.label, accounts: m.accounts.map(account) })),
      unmapped_total: view.unmapped.length, unmapped: view.unmapped.slice(0, 200).map(account),
    };
  },
});

practiceTool('set_1099_eligibility', {
  ...COMMON,
  title: 'Mark a vendor for 1099',
  description: 'Marks a vendor as one that can need a 1099, or takes that mark away. Applies to the vendor in the whole client file. '
    + 'Changes no payments or tax id, files nothing and contacts nobody.',
  input: { contact_id: id('The vendor'), eligible: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()).describe('true: can need a 1099') },
  mode: 'write', simpleMode: null, idempotent: true,
  handler: async (p, ctx) => {
    const v = await vendorInCompany(ctx, p.contact_id);
    await svc.updateProfile(ctx.tenantId, v.id, ctx.userId, { is1099Eligible: p.eligible });
    return { contact_id: v.id, name: v.displayName, eligible: p.eligible, was_eligible: v.is1099Eligible === true };
  },
});

practiceTool('set_1099_exclusion', {
  ...COMMON,
  title: 'Exclude a vendor from 1099',
  description: 'Records that a vendor needs no 1099, with the reason, or removes that exclusion. An excluded vendor is left out of the 1099 totals, W-9 warnings and later filings. '
    + 'Applies to the vendor in the whole client file. Files nothing and contacts nobody.',
  input: {
    contact_id: id('The vendor'),
    excluded: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()).describe('true to exclude, false to include again'),
    reason: z.enum(EXCLUSION_REASONS).optional().describe('Required to exclude'),
    note: z.string().max(2000).optional().describe('Required when the reason is "other"'),
  },
  mode: 'write', simpleMode: null, idempotent: true,
  handler: async (p, ctx) => {
    const v = await vendorInCompany(ctx, p.contact_id);
    if (p.excluded && !p.reason) throw new McpToolError('INVALID_PARAMS', 'reason: needed to exclude a vendor. Nothing was changed.');
    const before = await svc.getProfile(ctx.tenantId, v.id);
    if (p.excluded) await svc.setExclusion(ctx.tenantId, ctx.userId, v.id, p.reason!, p.note);
    else await svc.clearExclusion(ctx.tenantId, ctx.userId, v.id);
    return {
      contact_id: v.id, name: v.displayName, excluded: p.excluded, reason: p.excluded ? p.reason : null,
      previous_reason: before.exclusionReason, previous_note: withoutTin(before.exclusionNote),
    };
  },
});

/** The one address or number on the vendor's own record; never one given in the call. */
async function w9Address(ctx: ToolContext, contactId: string, channel: 'email' | 'sms') {
  const v = await vendorInCompany(ctx, contactId);
  const to = (channel === 'email' ? v.email : v.phone)?.trim() ?? '';
  const valid = channel === 'email' ? z.string().email().safeParse(to).success : /^[+\d][\d\s().-]{6,}$/.test(to);
  if (!valid) {
    throw new McpToolError('NO_ADDRESS', `${v.displayName} has no usable ${channel === 'email' ? 'email address' : 'phone number'} on file. Add it to the vendor first. Nothing was sent.`);
  }
  return { vendor: v, to };
}

const W9_LINK_PLACEHOLDER = '[secure link to the W-9 form]';

practiceSendingTool('request_w9', {
  ...COMMON,
  title: 'Request a W-9',
  description: 'Asks one vendor for a Form W-9, by email or text message, with a secure link that works for 30 days. '
    + 'Goes only to the email address or phone number on the vendor\'s record. The link itself is never shown here.',
  input: {
    contact_id: id('The vendor'),
    channel: z.enum(['email', 'sms']).describe('How to send it'),
    message: z.string().max(2000).optional().describe('A short personal message, email only'),
  },
  simpleMode: null,
  recipient: async (p, ctx) => (await vendorInCompany(ctx, p.contact_id)).id,
  preview: async (p, ctx) => {
    if (p.channel === 'sms' && p.message) throw new McpToolError('INVALID_PARAMS', 'message: a text message carries no personal message. Use email, or leave it out.');
    const { vendor, to } = await w9Address(ctx, p.contact_id, p.channel);
    const [profile, requests] = await Promise.all([svc.getProfile(ctx.tenantId, vendor.id), svc.listRequestsForContact(ctx.tenantId, vendor.id)]);
    return {
      // Once one request went out, another code for the same one stops working.
      state: requests.map((r) => r.id).sort(),
      show: {
        requests_sent_before: requests.length,
        vendor: vendor.displayName, channel: p.channel, to, w9_already_on_file: profile.w9OnFile, excluded_from_1099: profile.exclusionReason !== null,
        ...(p.channel === 'email'
          ? { subject: svc.W9_EMAIL_SUBJECT, body: svc.buildW9EmailText(W9_LINK_PLACEHOLDER, p.message) }
          : { body: svc.buildW9SmsBody(W9_LINK_PLACEHOLDER) }),
      },
    };
  },
  handler: async (p, ctx) => {
    const { vendor, to } = await w9Address(ctx, p.contact_id, p.channel);
    const r = await svc.requestW9({
      tenantId: ctx.tenantId, bookkeeperUserId: ctx.userId, contactId: vendor.id, message: p.message,
      ...(p.channel === 'email' ? { email: to } : { phone: to }),
      // There is no app request to read the address from; this is the app's own configured one.
      baseUrl: env.PUBLIC_URL,
    });
    const sent = r.delivered.includes(p.channel);
    return {
      sent, vendor: vendor.displayName, channel: p.channel, to,
      ...(sent ? {} : { problem: `Nobody was contacted: no ${p.channel === 'email' ? 'mail' : 'text message'} service is set up on this system.` }),
    };
  },
});
