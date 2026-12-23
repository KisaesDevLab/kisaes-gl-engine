// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import { requireResource } from '../middleware/permission.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import * as svc from '../services/portal-contact.service.js';
import * as portalAuth from '../services/portal-auth.service.js';
import { taxEstimateReportScope } from '../middleware/tax-estimator-scope.js';
import { portalContactTaxOptionsSchema, type PortalContactTaxOptionsResponseDTO } from '@kis-books/shared';
import * as portalOptions from '../services/tax-estimator/portal-options.service.js';
import { PORTAL_PREVIEW_COOKIE } from '../middleware/portal-auth.js';
import { resolvedSecure, appendSetCookie } from '../utils/cookie-secure.js';
import { resolveEmailBaseUrl } from './portal-auth.routes.js';

// VIBE_MYBOOKS_PRACTICE_BUILD_PLAN Phase 8 — bookkeeper-side
// portal-contact admin endpoints. Mounted at /api/v1/practice/portal/...

export const portalContactsRouter = Router();

portalContactsRouter.use(authenticate);

// Block client user_type from every endpoint here — these are firm-side
// admin endpoints, not portal endpoints (those will live under /portal in Phase 9).
portalContactsRouter.use((req, _res, next) => {
  if (req.userType === 'client') {
    throw AppError.notFound('Feature not available');
  }
  if (req.userRole === 'readonly') {
    // Read-only staff may GET but not mutate; gate per-method below.
    if (req.method !== 'GET') {
      throw AppError.forbidden('Read-only role cannot manage portal contacts');
    }
  }
  next();
});
// Permission matrix (practice-permission-matrix-v1): this Practice router follows the
// 'contacts' resource, view for GET and full for everything else. After the gate above,
// so its answers (404 for client users, flag off) stay as they were.
portalContactsRouter.use(requireResource('contacts'));

const companyAssignmentSchema = z.object({
  companyId: z.string().uuid(),
  role: z.string().max(40).optional(),
  assignable: z.boolean().optional(),
  financialsAccess: z.boolean().optional(),
  filesAccess: z.boolean().optional(),
  questionsForUsAccess: z.boolean().optional(),
  bankingAccess: z.boolean().optional(),
  billPayAccess: z.boolean().optional(),
  categorizeAccess: z.boolean().optional(),
  bankRepairAccess: z.boolean().optional(),
  billUploadAccess: z.boolean().optional(),
  taxEstimatesAccess: z.boolean().optional(),
  profitLossAccess: z.boolean().optional(),
});

const createContactSchema = z.object({
  email: z.string().email().max(320),
  phone: z.string().max(30).nullable().optional(),
  firstName: z.string().max(120).nullable().optional(),
  lastName: z.string().max(120).nullable().optional(),
  companies: z.array(companyAssignmentSchema).min(1),
  // Default true: a contact created without a word to the person is a
  // contact who never logs in. Staff can untick it for a contact they are
  // setting up ahead of time.
  sendInvite: z.boolean().optional(),
  // The email is already a live contact: add these companies to it.
  mergeIntoExisting: z.boolean().optional(),
});

const updateContactSchema = z.object({
  email: z.string().email().max(320).optional(),
  phone: z.string().max(30).nullable().optional(),
  firstName: z.string().max(120).nullable().optional(),
  lastName: z.string().max(120).nullable().optional(),
  status: z.enum(['active', 'paused']).optional(),
});

const setAssignmentsSchema = z.object({
  companies: z.array(companyAssignmentSchema),
});

portalContactsRouter.get('/contacts', async (req, res) => {
  const { status, companyId } = req.query as Record<string, string | undefined>;
  const validStatus = ['active', 'paused', 'deleted', 'all'] as const;
  const statusArg = status && (validStatus as readonly string[]).includes(status)
    ? (status as 'active' | 'paused' | 'deleted' | 'all')
    : 'active';
  const list = await svc.listContacts(req.tenantId, { status: statusArg, companyId });
  res.json({ contacts: list });
});

portalContactsRouter.get('/contacts/:id', async (req, res) => {
  const contact = await svc.getContact(req.tenantId, req.params['id']!);
  res.json({ contact });
});

portalContactsRouter.post('/contacts', validate(createContactSchema), async (req, res) => {
  // R4-08: a tax_estimates_access grant needs the Tax Estimator gates (firm staff).
  const wantsTax = (req.body.companies as Array<{ taxEstimatesAccess?: boolean }>).some((c) => c.taxEstimatesAccess === true);
  const canGrantTaxEstimates = wantsTax && (await taxEstimateReportScope(req)) !== null;
  const result = await svc.createContact(req.tenantId, req.body, req.userId, { canGrantTaxEstimates });
  // The invitation is sent here rather than inside createContact so a mail
  // failure can never roll back a contact that was created correctly, and
  // the service stays free of mail concerns. The response says what
  // actually happened so the UI can tell staff, rather than implying an
  // email that SMTP quietly dropped on the floor.
  //
  // portal-invite-link-v1 (owner decision 2026-12-22): with no mail server
  // set up, the invitation is still made and its link is returned ONCE, in
  // this answer, to the person who asked (`invite.link`, with
  // `delivered: false`), for them to pass on by hand. It is not stored,
  // listed, logged or audited (the audit row says linkShown: true). When an
  // email really went out, or a set-up mail server failed, there is no link.
  let invite: InviteAnswer | null = null;
  if (req.body.sendInvite !== false) {
    try {
      const r = await portalAuth.sendPortalInvite({
        tenantId: req.tenantId,
        contactId: result.id,
        baseUrl: resolveEmailBaseUrl(req.headers, req.protocol),
        ipAddress: req.ip,
        actorUserId: req.userId,
        linkIfNotDelivered: true,
      });
      invite = inviteAnswer(r);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[portal-contacts] invite send failed after create', err);
      invite = { sent: false, viaStub: false, rateLimited: false, delivered: false, channels: [] };
    }
  }
  res.status(201).json({ ...result, invite });
});

interface InviteAnswer {
  sent: boolean;
  viaStub: boolean;
  rateLimited: boolean;
  delivered: boolean;
  channels: Array<'email'>;
  notConfigured?: Array<'email'>;
  link?: string;
}

/** What the two invite routes say about the invitation (see portal-invite-link-v1 above). */
function inviteAnswer(r: portalAuth.PortalInviteResult): InviteAnswer {
  return {
    sent: r.sent, viaStub: r.viaStub, rateLimited: r.rateLimited,
    delivered: r.delivered, channels: r.channels,
    ...(r.notConfigured ? { notConfigured: r.notConfigured } : {}),
    ...(r.link ? { link: r.link } : {}),
  };
}

// Resend (or send for the first time) the invitation. Same message as the
// one the create step sends; staff reach for this when the client says they
// never got it, or when the 7-day link has run out. With no mail server set
// up the new link comes back once in the answer instead
// (portal-invite-link-v1, as on create); the link made before stops working.
portalContactsRouter.post('/contacts/:id/invite', async (req, res) => {
  const result = await portalAuth.sendPortalInvite({
    tenantId: req.tenantId,
    contactId: req.params['id']!,
    baseUrl: resolveEmailBaseUrl(req.headers, req.protocol),
    ipAddress: req.ip,
    actorUserId: req.userId,
    linkIfNotDelivered: true,
  });
  if (result.rateLimited) {
    throw AppError.tooManyRequests(
      'This contact hit the link limit (5/hour, shared with their own login page). Wait before sending another.',
    );
  }
  const { rateLimited: _rateLimited, ...answer } = inviteAnswer(result);
  res.json({ ok: true, ...answer, expiresAt: result.expiresAt });
});

portalContactsRouter.put('/contacts/:id', validate(updateContactSchema), async (req, res) => {
  await svc.updateContact(req.tenantId, req.params['id']!, req.body, req.userId);
  res.json({ ok: true });
});

portalContactsRouter.delete('/contacts/:id', async (req, res) => {
  await svc.softDeleteContact(req.tenantId, req.params['id']!, req.userId);
  res.json({ ok: true });
});

// Staff-initiated portal sign-in link. Reuses the public request-link
// machinery (rate limit, prior-link invalidation, audit), so the
// emailed link is identical to what the contact would get from the
// login page. Enumeration safety isn't a concern here — staff already
// see the contact — so the response can be honest about the outcome.
//
// The link base is always the trusted PUBLIC_URL (like reminder
// emails): verify recovers the tenant from the token, so the link
// works regardless of portal domain setup. The customDomain setting
// is deliberately NOT used here — it's stored unvalidated (may carry
// a scheme, a path, or point at unwired DNS) and a malformed base
// burns a real single-use token into a dead link while reporting
// sent:true.
portalContactsRouter.post('/contacts/:id/send-login-link', async (req, res) => {
  const contact = await svc.getContact(req.tenantId, req.params['id']!);
  if (contact.status !== 'active') {
    throw AppError.badRequest('Contact must be active to receive a sign-in link');
  }
  const result = await portalAuth.requestMagicLink({
    tenantId: req.tenantId,
    email: contact.email,
    baseUrl: resolveEmailBaseUrl(req.headers, req.protocol),
    ipAddress: req.ip,
  });
  // The service no longer throws on the per-contact rate limit (that
  // would be an enumeration oracle on the PUBLIC route); staff-side we
  // can be honest about it. The limit is shared with the contact's own
  // self-service requests — repeated staff clicks also lock the contact
  // out of the login page for the rest of the hour, so say so.
  if (result.rateLimited) {
    throw AppError.tooManyRequests(
      'This contact hit the sign-in-link limit (5/hour, shared with their own login page). Wait before sending another.',
    );
  }
  res.json({ ok: true, sent: result.sent, viaStub: result.viaStub });
});

portalContactsRouter.put(
  '/contacts/:id/companies',
  validate(setAssignmentsSchema),
  async (req, res) => {
    // R4-08: omitted taxEstimatesAccess keeps the stored value; a new grant needs the Tax Estimator gates.
    const wantsTax = (req.body.companies as Array<{ taxEstimatesAccess?: boolean }>).some((c) => c.taxEstimatesAccess === true);
    const canGrantTaxEstimates = wantsTax && (await taxEstimateReportScope(req)) !== null;
    await svc.setCompanyAssignments(req.tenantId, req.params['id']!, req.body.companies, req.userId, { canGrantTaxEstimates });
    res.json({ ok: true });
  },
);

// Tax Estimator Q51: what this contact may see of the tax estimates shared with them (one
// setting per contact). Turning a section ON is a grant and needs the Tax Estimator gates
// (firm staff); turning one OFF is a revoke any staff managing the contact may do (Q41(7)).
portalContactsRouter.get('/contacts/:id/tax-estimate-options', async (req, res) => {
  const options = await portalOptions.getContactOptions(req.tenantId, req.params['id']!);
  const body: PortalContactTaxOptionsResponseDTO = { options, canGrant: (await taxEstimateReportScope(req)) !== null };
  res.json(body);
});

portalContactsRouter.put('/contacts/:id/tax-estimate-options', validate(portalContactTaxOptionsSchema), async (req, res) => {
  const canGrant = (await taxEstimateReportScope(req)) !== null;
  const options = await portalOptions.setContactOptions(req.tenantId, req.params['id']!, req.body, {
    actorUserId: req.userId, canGrant, via: 'portal_contact',
  });
  const body: PortalContactTaxOptionsResponseDTO = { options, canGrant };
  res.json(body);
});

const csvImportSchema = z.object({
  rows: z.array(
    z.object({
      email: z.string(),
      phone: z.string().optional(),
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      companyIds: z.array(z.string().uuid()).default([]),
      role: z.string().max(40).optional(),
    }),
  ).min(1).max(500),
});

portalContactsRouter.post('/contacts/import', validate(csvImportSchema), async (req, res) => {
  const result = await svc.bulkImport(req.tenantId, req.body.rows, req.userId);
  res.json(result);
});

// ── Practice & company portal settings (8.3) ─────────────────────

const updatePracticeSettingsSchema = z.object({
  remindersEnabled: z.boolean().optional(),
  reminderCadenceDays: z.array(z.number().int().min(1).max(365)).optional(),
  openTrackingEnabled: z.boolean().optional(),
  assignableQuestionsEnabled: z.boolean().optional(),
  customDomain: z.string().max(253).nullable().optional(),
  brandingLogoUrl: z.string().max(2048).nullable().optional(),
  brandingPrimaryColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/)
    .nullable()
    .optional(),
  announcementText: z.string().max(2000).nullable().optional(),
  announcementEnabled: z.boolean().optional(),
  previewEnabled: z.boolean().optional(),
  previewAllowedRoles: z.array(z.string()).optional(),
  smsOutboundEnabled: z.boolean().optional(),
  smsAllowMultiSegment: z.boolean().optional(),
});

portalContactsRouter.get('/settings/practice', async (req, res) => {
  const settings = await svc.getPracticeSettings(req.tenantId);
  res.json({ settings });
});

portalContactsRouter.put(
  '/settings/practice',
  validate(updatePracticeSettingsSchema),
  async (req, res) => {
    if (req.userRole !== 'owner' && !req.isSuperAdmin) {
      throw AppError.forbidden('Owner role required to change portal settings');
    }
    const settings = await svc.updatePracticeSettings(req.tenantId, req.body, req.userId);
    res.json({ settings });
  },
);

const updateCompanySettingsSchema = z.object({
  remindersEnabled: z.boolean().nullable().optional(),
  reminderCadenceDays: z.array(z.number().int().min(1).max(365)).nullable().optional(),
  assignableQuestionsEnabled: z.boolean().nullable().optional(),
  financialsAccessDefault: z.boolean().nullable().optional(),
  filesAccessDefault: z.boolean().nullable().optional(),
  previewRequireReauth: z.boolean().optional(),
  paused: z.boolean().optional(),
  billPayBankAccountId: z.string().uuid().nullable().optional(),
  billPayNotifyUserId: z.string().uuid().nullable().optional(),
});

portalContactsRouter.get('/settings/company/:companyId', async (req, res) => {
  const settings = await svc.getCompanySettings(req.tenantId, req.params['companyId']!);
  res.json({ settings });
});

portalContactsRouter.put(
  '/settings/company/:companyId',
  validate(updateCompanySettingsSchema),
  async (req, res) => {
    if (req.userRole === 'readonly') {
      throw AppError.forbidden('Read-only role cannot change portal settings');
    }
    const settings = await svc.updateCompanySettings(
      req.tenantId,
      req.params['companyId']!,
      req.body,
      req.userId,
    );
    res.json({ settings });
  },
);

// 8.4 — start/end a "View as Client" preview session. The start
// returns a redirect URL the bookkeeper opens in a new tab; the
// JWT preview token is set as an httpOnly cookie.
const startPreviewSchema = z.object({
  contactId: z.string().uuid(),
  companyId: z.string().uuid(),
  origin: z.enum(['contact_detail', 'contact_list', 'close_page', 'question_view']),
});

portalContactsRouter.post('/preview/start', validate(startPreviewSchema), async (req, res) => {
  const result = await portalAuth.startPreview({
    initiatingUserId: req.userId,
    initiatingUserRole: req.userRole,
    tenantId: req.tenantId,
    contactId: req.body.contactId,
    companyId: req.body.companyId,
    origin: req.body.origin,
  });
  // Same emergency-access-friendly cookie shape as portal-auth.routes.ts.
  const maxAgeSec = Math.max(0, Math.floor((result.expiresAt.getTime() - Date.now()) / 1000));
  const cookieParts = [
    `${PORTAL_PREVIEW_COOKIE}=${encodeURIComponent(result.token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (resolvedSecure()) cookieParts.push('Secure');
  appendSetCookie(res, cookieParts.join('; '));
  res.json({
    redirectUrl: '/portal/',
    expiresAt: result.expiresAt.toISOString(),
    previewSessionId: result.previewSessionId,
  });
});

portalContactsRouter.post('/preview/end', async (req, res) => {
  const id = (req.body?.previewSessionId ?? '') as string;
  if (id) {
    await portalAuth.endPreview(id, req.userId);
  }
  appendSetCookie(
    res,
    `${PORTAL_PREVIEW_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  );
  res.json({ ok: true });
});
