// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import { eq, and } from 'drizzle-orm';
import {
  assignTenantToFirmSchema,
  createFirmSchema,
  createFirmTagTemplateSchema,
  inviteFirmUserSchema,
  setFirmUserCapabilitiesSchema,
  setStaffTenantAccessSchema,
  updateFirmSchema,
  updateFirmTagTemplateSchema,
  updateFirmUserSchema,
  upsertTagBindingSchema,
} from '@kis-books/shared';
import { authenticate, requireSessionAuth, requireSuperAdmin } from '../middleware/auth.js';
import { describe } from '../middleware/describe.js';
import { validate } from '../middleware/validate.js';
import { resolveFirmFromPath, requireFirmAdmin, requireFirmStaff } from '../middleware/firm-access.js';
import { auditLog } from '../middleware/audit.js';
import { z } from 'zod';
import { AppError } from '../utils/errors.js';
import { db } from '../db/index.js';
import { userTenantAccess } from '../db/schema/index.js';
import * as firmsService from '../services/firms.service.js';
import * as firmUsersService from '../services/firm-users.service.js';
import * as firmCapabilitiesService from '../services/firm-capabilities.service.js';
import * as tenantFirmAssignmentService from '../services/tenant-firm-assignment.service.js';
import * as tagTemplatesService from '../services/firm-tag-templates.service.js';
import { listFirmMcpAccess, MCP_ACCESS_MAX_CLIENTS, setFirmMcpAccess } from '../services/mcp-access.service.js';

// 3-tier rules plan, Phase 1 — firms management API.
// Mount at `/api/v1/firms`. Composes `authenticate` for every
// request; per-route gates layer on `requireSuperAdmin`,
// `resolveFirmFromPath`, and `requireFirmAdmin`.

export const firmsRouter = Router();

firmsRouter.use(authenticate);

// ─── Firm collection ─────────────────────────────────────────

// List firms the caller is a member of. Super-admins get every
// firm; everyone else gets only the firms they have a
// `firm_users` row in. Each row carries the caller's role in it;
// super admins read as `firm_admin`, as on GET /firms/:id.
firmsRouter.get('/', async (req, res) => {
  const firms = req.isSuperAdmin
    ? (await firmsService.listAll()).map((f) => ({ ...f, myRole: 'firm_admin' as const }))
    : await firmsService.listForUser(req.userId);
  res.json({ firms });
});

// Create a firm — super-admin only. The creator is auto-added as
// `firm_admin`.
firmsRouter.post('/', requireSuperAdmin, validate(createFirmSchema), async (req, res) => {
  const firm = await firmsService.create(req.body, req.userId);
  await firmUsersService.addCreatorAsAdmin(firm.id, req.userId);
  await auditLog(
    // No tenant context for firm-level resources; pass the
    // creator's tenant for traceability — auditLog requires a
    // tenant id.
    req.tenantId,
    'create',
    'firm',
    firm.id,
    null,
    { name: firm.name, slug: firm.slug },
    req.userId,
  );
  res.status(201).json(firm);
});

// ─── Firm scoped routes ──────────────────────────────────────
// Every route below resolves the path firm and sets req.firmId /
// req.firmRole.
firmsRouter.use('/:firmId', resolveFirmFromPath());

// Includes the caller's own firm role so the UI can hide controls a
// firm_readonly member can't use (roster, managed-tenant list, invites).
firmsRouter.get('/:firmId', async (req, res) => {
  const firm = await firmsService.getById(req.firmId!);
  res.json({ ...firm, myRole: req.firmRole });
});

// ─── Tax1099 e-filing integration (firm-level, admin-managed) ────
// Credentials are stored encrypted per firm; reads expose has*
// booleans only. Gated to firm admins (super-admins bypass via
// resolveFirmFromPath).

firmsRouter.get('/:firmId/integrations/tax1099', requireFirmStaff, async (req, res) => {
  const { getTax1099Settings } = await import('../services/firm-integrations.service.js');
  res.json(await getTax1099Settings(req.firmId!));
});

// Writing the API credentials remains firm-admin/super-admin (it stores a
// firm-wide secret) — not opened to firm staff.
firmsRouter.put('/:firmId/integrations/tax1099', requireFirmAdmin, async (req, res) => {
  const { tax1099SettingsSchema } = await import('@kis-books/shared');
  const parsed = tax1099SettingsSchema.parse(req.body);
  const { saveTax1099Settings } = await import('../services/firm-integrations.service.js');
  res.json(await saveTax1099Settings(req.firmId!, parsed, req.userId));
});

firmsRouter.post('/:firmId/integrations/tax1099/test', requireFirmStaff, async (req, res) => {
  const { testConnection } = await import('../services/tax1099.service.js');
  res.json(await testConnection(req.firmId!));
});

// ─── Live Help (Build Plans/LIVE_HELP_PLAN.md) ────────────────
// Every firm member reads the Help settings (the Firm -> Help header shows
// the hours); firm admins change them.

firmsRouter.get('/:firmId/help/settings', async (req, res) => {
  const svc = await import('../services/live-help/settings.service.js');
  const out = await svc.status(req.firmId!);
  const { serverAllowsHelp } = await import('../services/live-help/help.service.js');
  // The same test as requireFirmAdmin, which guards the write.
  let canEdit = req.firmRole === 'firm_admin';
  if (canEdit && !req.isSuperAdmin) canEdit = !(await firmsService.getById(req.firmId!)).superAdminManaged;
  res.json({ ...out, canEdit, serverAllowsHelp: await serverAllowsHelp() });
});

firmsRouter.put('/:firmId/help/settings', requireFirmAdmin, async (req, res) => {
  const { liveHelpSettingsSchema } = await import('@kis-books/shared');
  const input = liveHelpSettingsSchema.parse(req.body);
  const svc = await import('../services/live-help/settings.service.js');
  res.json({ settings: await svc.saveSettings(req.firmId!, input, req.userId) });
});

// The queue, the badge, joining, the session and the log. Any firm member
// reads the queue and log; firm admins and staff join (firm_readonly can't).

/** A help request id from the path; anything else is a 400, not a database error. */
function helpRequestIdOf(v: unknown): string {
  return z.string().uuid().parse(v);
}

firmsRouter.get('/:firmId/help/queue', async (req, res) => {
  const svc = await import('../services/live-help/help.service.js');
  res.json(await svc.queue(req.firmId!));
});

firmsRouter.get('/:firmId/help/waiting', async (req, res) => {
  const svc = await import('../services/live-help/help.service.js');
  const settings = await import('../services/live-help/settings.service.js');
  const { settings: s } = await settings.getSettings(req.firmId!);
  if (!s.enabled) {
    res.json({ waiting: 0, realerted: 0, missed: 0, enabled: false });
    return;
  }
  res.json({ ...(await svc.waitingCount(req.firmId!)), enabled: true, serverAllowsHelp: await svc.serverAllowsHelp() });
});

firmsRouter.post('/:firmId/help/requests/:id/join', requireFirmStaff, async (req, res) => {
  const svc = await import('../services/live-help/help.service.js');
  res.json(await svc.join(req.firmId!, req.userId, helpRequestIdOf(req.params['id'])));
});

firmsRouter.post('/:firmId/help/requests/:id/ticket', requireFirmStaff, async (req, res) => {
  const svc = await import('../services/live-help/help.service.js');
  res.json(await svc.staffTicket(req.firmId!, req.userId, helpRequestIdOf(req.params['id'])));
});

firmsRouter.get('/:firmId/help/colleagues', requireFirmStaff, async (req, res) => {
  const svc = await import('../services/live-help/help.service.js');
  res.json({ colleagues: await svc.invitableColleagues(req.firmId!, req.userId) });
});

firmsRouter.post('/:firmId/help/requests/:id/invite', requireFirmStaff, async (req, res) => {
  const { helpInviteSchema } = await import('@kis-books/shared');
  const input = helpInviteSchema.parse(req.body);
  const svc = await import('../services/live-help/help.service.js');
  res.json(await svc.invite(req.firmId!, req.userId, helpRequestIdOf(req.params['id']), input.userId));
});

firmsRouter.post('/:firmId/help/requests/:id/end', requireFirmStaff, async (req, res) => {
  const svc = await import('../services/live-help/help.service.js');
  res.json(await svc.staffEnd(req.firmId!, req.userId, helpRequestIdOf(req.params['id'])));
});

firmsRouter.post('/:firmId/help/requests/:id/callback-done', requireFirmStaff, async (req, res) => {
  const svc = await import('../services/live-help/help.service.js');
  await svc.markCallbackDone(req.firmId!, req.userId, helpRequestIdOf(req.params['id']));
  res.json({ done: true });
});

firmsRouter.get('/:firmId/help/log', async (req, res) => {
  const { helpLogQuerySchema } = await import('@kis-books/shared');
  const query = helpLogQuerySchema.parse(req.query);
  const svc = await import('../services/live-help/help.service.js');
  res.json(await svc.log(req.firmId!, query));
});

firmsRouter.get('/:firmId/help/log.csv', async (req, res) => {
  const { helpLogQuerySchema } = await import('@kis-books/shared');
  const { neutralizeCsvFormula } = await import('../services/export.service.js');
  const query = helpLogQuerySchema.parse({ ...req.query, limit: 200, offset: 0 });
  const svc = await import('../services/live-help/help.service.js');
  const esc = (v: unknown): string => {
    const s = neutralizeCsvFormula(v == null ? '' : String(v));
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = ['Started,Company,Asked by,Helped by,Colleague,Answered,Ended,Outcome,Reason,Callback note,Callback done'];
  for (let offset = 0; ; offset += 200) {
    const page = await svc.log(req.firmId!, { ...query, offset });
    for (const i of page.items) {
      lines.push([i.createdAt, i.companyName, i.requesterName, i.helperName, i.colleagueName, i.answeredAt, i.endedAt, i.status, i.endReason, i.callbackNote, i.callbackDoneAt].map(esc).join(','));
    }
    if (offset + 200 >= page.total || page.items.length === 0) break;
  }
  await auditLog(req.firmId!, 'create', 'help_log_export', req.firmId!, null, { rows: lines.length - 1, from: query.from ?? null, to: query.to ?? null }, req.userId);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="help-log.csv"');
  res.send(lines.join('\r\n') + '\r\n');
});

// ─── Suggested Global rules (owner Q&A 2026-12-03/04) ─────────
// How the firm's clients code the same bank payee. Staff read (only the
// clients they work); firm admins change the thresholds and dismiss.
// Agents are refused on all of /firms/** (route-classes).

firmsRouter.get('/:firmId/rule-suggestions', requireFirmStaff, async (req, res) => {
  const { globalRuleSuggestionsQuerySchema } = await import('@kis-books/shared');
  const query = globalRuleSuggestionsQuerySchema.parse(req.query);
  const svc = await import('../services/global-rule-suggestions.service.js');
  res.json(await svc.list({ userId: req.userId, firmId: req.firmId!, firmRole: req.firmRole ?? null, isSuperAdmin: !!req.isSuperAdmin }, query));
});

firmsRouter.put('/:firmId/rule-suggestions/settings', requireFirmAdmin, async (req, res) => {
  const { globalRuleSuggestionSettingsSchema } = await import('@kis-books/shared');
  const input = globalRuleSuggestionSettingsSchema.parse(req.body);
  const svc = await import('../services/global-rule-suggestions.service.js');
  res.json({ settings: await svc.saveSettings(req.firmId!, input, req.userId) });
});

firmsRouter.post('/:firmId/rule-suggestions/dismiss', requireFirmAdmin, async (req, res) => {
  const { globalRuleSuggestionDismissSchema } = await import('@kis-books/shared');
  const input = globalRuleSuggestionDismissSchema.parse(req.body);
  const svc = await import('../services/global-rule-suggestions.service.js');
  res.json(await svc.dismiss(req.firmId!, input, req.userId));
});

firmsRouter.delete('/:firmId/rule-suggestions/dismissals', requireFirmAdmin, async (req, res) => {
  const svc = await import('../services/global-rule-suggestions.service.js');
  res.json(await svc.clearDismissals(req.firmId!, req.userId));
});

// ─── Vibe Practice Management peer (docs/vibe-pm-integration.md) ──
// The trust root is firm ADMINISTRATION (it decides who may act as the
// firm's clients), so writes are requireFirmAdmin — which on the
// appliance firm means super admin only. Reads are staff-tier.

firmsRouter.get('/:firmId/integrations/vibe-pm', requireFirmStaff, async (req, res) => {
  const { getVibePmSettings } = await import('../services/firm-peers.service.js');
  res.json(await getVibePmSettings(req.firmId!));
});

firmsRouter.put('/:firmId/integrations/vibe-pm', requireFirmAdmin, async (req, res) => {
  const { vibePmSettingsSchema } = await import('@kis-books/shared');
  const parsed = vibePmSettingsSchema.parse(req.body);
  const { saveVibePmSettings } = await import('../services/firm-peers.service.js');
  res.json(await saveVibePmSettings(req.firmId!, parsed, req.userId));
});

// Verify a token PM minted, WITHOUT consuming its jti. Admin-only: the
// response reveals why a token fails, which is a probing aid.
firmsRouter.post('/:firmId/integrations/vibe-pm/test-token', requireFirmAdmin, async (req, res) => {
  const { peerTestTokenSchema } = await import('@kis-books/shared');
  const parsed = peerTestTokenSchema.parse(req.body);
  const { testPeerToken } = await import('../services/firm-peers.service.js');
  res.json(await testPeerToken(req.firmId!, parsed.token));
});

// Links: staff-tier, plus the caller must hold access on the target
// tenant (super admins exempt) — linking hands a peer that client's
// portal, so it is a per-tenant act, not a firm-wide one.
async function assertCallerTenantAccess(req: import('express').Request, tenantId: string): Promise<void> {
  if (req.isSuperAdmin) return;
  const access = await db.query.userTenantAccess.findFirst({
    where: and(
      eq(userTenantAccess.userId, req.userId),
      eq(userTenantAccess.tenantId, tenantId),
      eq(userTenantAccess.isActive, true),
    ),
  });
  if (!access) throw AppError.forbidden('You do not have access to that client', 'NO_TENANT_ACCESS');
}

firmsRouter.get('/:firmId/pm-links', requireFirmStaff, async (req, res) => {
  const { listLinks } = await import('../services/firm-peers.service.js');
  res.json({ links: await listLinks(req.firmId!) });
});

firmsRouter.get('/:firmId/pm-links/options', requireFirmStaff, async (req, res) => {
  const tenantId = String(req.query['tenantId'] ?? '');
  if (!/^[0-9a-fA-F-]{36}$/.test(tenantId)) throw AppError.badRequest('tenantId is required');
  await assertCallerTenantAccess(req, tenantId);
  const { listLinkOptions } = await import('../services/firm-peers.service.js');
  res.json(await listLinkOptions(req.firmId!, tenantId));
});

firmsRouter.post('/:firmId/pm-links', requireFirmStaff, async (req, res) => {
  const { createPmClientLinkSchema } = await import('@kis-books/shared');
  const parsed = createPmClientLinkSchema.parse(req.body);
  await assertCallerTenantAccess(req, parsed.tenantId);
  const { createLink } = await import('../services/firm-peers.service.js');
  res.status(201).json(await createLink(req.firmId!, parsed, req.userId));
});

firmsRouter.delete('/:firmId/pm-links/:linkId', requireFirmStaff, async (req, res) => {
  const { getLink, deleteLink } = await import('../services/firm-peers.service.js');
  const row = await getLink(req.firmId!, req.params['linkId']!);
  if (!row) throw AppError.notFound('Link not found');
  await assertCallerTenantAccess(req, row.tenantId);
  await deleteLink(req.firmId!, row.id, req.userId);
  res.status(204).end();
});

firmsRouter.patch(
  '/:firmId',
  requireFirmAdmin,
  validate(updateFirmSchema),
  async (req, res) => {
    const before = await firmsService.getById(req.firmId!);
    const after = await firmsService.update(req.firmId!, req.body);
    await auditLog(
      req.tenantId,
      'update',
      'firm',
      after.id,
      { name: before.name, slug: before.slug, isActive: before.isActive },
      { name: after.name, slug: after.slug, isActive: after.isActive },
      req.userId,
    );
    res.json(after);
  },
);

firmsRouter.delete('/:firmId', requireSuperAdmin, async (req, res) => {
  // Active tenant assignments would block the cascade (FK ON
  // DELETE RESTRICT); surface a 409 with the count so the admin
  // un-assigns first.
  const assignments = await tenantFirmAssignmentService.listForFirm(req.firmId!);
  const active = assignments.filter((a) => a.isActive);
  if (active.length > 0) {
    throw AppError.conflict(
      `Cannot delete firm: ${active.length} active tenant assignment(s) remain. Un-assign tenants first.`,
      'FIRM_HAS_ACTIVE_ASSIGNMENTS',
      { activeAssignments: active.length },
    );
  }
  const before = await firmsService.getById(req.firmId!);
  await firmsService.remove(req.firmId!);
  await auditLog(
    req.tenantId,
    'delete',
    'firm',
    before.id,
    { name: before.name },
    null,
    req.userId,
  );
  res.json({ deleted: true });
});

// ─── Firm staff management ───────────────────────────────────

// Roster (with emails) is staff-tier: firm_readonly observes firm rules
// but must not enumerate the practice's people. On the appliance firm
// this is every staff email on the box.
firmsRouter.get('/:firmId/users', requireFirmStaff, async (req, res) => {
  const users = await firmUsersService.listForFirm(req.firmId!);
  res.json({ users });
});

firmsRouter.post(
  '/:firmId/users',
  requireFirmAdmin,
  validate(inviteFirmUserSchema),
  async (req, res) => {
    const member = await firmUsersService.invite(req.firmId!, req.body);
    await auditLog(
      req.tenantId,
      'create',
      'firm_user',
      member.id,
      null,
      { firmId: req.firmId, userId: member.userId, firmRole: member.firmRole },
      req.userId,
    );
    res.status(201).json(member);
  },
);

firmsRouter.patch(
  '/:firmId/users/:firmUserId',
  requireFirmAdmin,
  validate(updateFirmUserSchema),
  async (req, res) => {
    const after = await firmUsersService.updateMembership(
      req.firmId!,
      req.params['firmUserId']!,
      req.body,
    );
    await auditLog(
      req.tenantId,
      'update',
      'firm_user',
      after.id,
      null,
      { firmRole: after.firmRole, isActive: after.isActive },
      req.userId,
    );
    res.json(after);
  },
);

firmsRouter.delete(
  '/:firmId/users/:firmUserId',
  requireFirmAdmin,
  async (req, res) => {
    await firmUsersService.remove(req.firmId!, req.params['firmUserId']!);
    await auditLog(
      req.tenantId,
      'delete',
      'firm_user',
      req.params['firmUserId']!,
      null,
      null,
      req.userId,
    );
    res.json({ deleted: true });
  },
);

// ─── Firm-staff per-tenant access ────────────────────────────
// The firm's managed tenants joined with a staffer's user_tenant_access, and
// a bulk grant/revoke across them. firm_admin only. The service rejects any
// tenant outside the firm, so this can't touch a user's direct tenant access.

firmsRouter.get(
  '/:firmId/users/:firmUserId/tenant-access',
  requireFirmAdmin,
  async (req, res) => {
    const access = await firmUsersService.listTenantAccessForStaff(
      req.firmId!,
      req.params['firmUserId']!,
    );
    res.json({ access });
  },
);

firmsRouter.put(
  '/:firmId/users/:firmUserId/tenant-access',
  requireFirmAdmin,
  validate(setStaffTenantAccessSchema),
  async (req, res) => {
    const access = await firmUsersService.setTenantAccessForStaff(
      req.firmId!,
      req.params['firmUserId']!,
      req.body,
    );
    await auditLog(
      req.tenantId,
      'update',
      'user_tenant_access',
      req.params['firmUserId']!,
      null,
      { firmId: req.firmId, access: req.body.access },
      req.userId,
    );
    res.json({ access });
  },
);

// ─── Member access rights (capabilities) ────────────────────
// Per-member boolean matrix (shared FIRM_CAPABILITIES). firm_admin only —
// requireFirmAdmin already refuses non-super-admins on the super-admin-
// managed appliance firm, so Default Practice members are configured by
// super admins alone. PUT with `capabilities: null` reverts to role
// defaults; firm_readonly members are ineligible (400 FIRM_ROLE_INELIGIBLE).

firmsRouter.get(
  '/:firmId/users/:firmUserId/capabilities',
  requireFirmAdmin,
  async (req, res) => {
    res.json(await firmCapabilitiesService.getForMember(req.firmId!, req.params['firmUserId']!));
  },
);

firmsRouter.put(
  '/:firmId/users/:firmUserId/capabilities',
  requireFirmAdmin,
  validate(setFirmUserCapabilitiesSchema),
  async (req, res) => {
    const { before, after } = await firmCapabilitiesService.setForMember(
      req.firmId!,
      req.params['firmUserId']!,
      req.body,
      req.userId,
    );
    await auditLog(
      req.tenantId,
      'update',
      'firm_user_capabilities',
      after.firmUserId,
      { capabilities: before.capabilities, customized: before.capabilitiesCustomized },
      {
        capabilities: after.capabilities,
        customized: after.capabilitiesCustomized,
        firmId: req.firmId,
        userId: after.userId,
      },
      req.userId,
    );
    res.json(after);
  },
);

// ─── Tenant assignment ──────────────────────────────────────

// Managed-tenant list is staff-tier for the same reason as the roster:
// on the appliance firm it is every tenant on the box.
firmsRouter.get('/:firmId/tenants', requireFirmStaff, async (req, res) => {
  const assignments = await tenantFirmAssignmentService.listForFirm(req.firmId!);
  res.json({ assignments });
});

// ─── MCP access of the managed clients (owner Q&A 2026-12-23) ──
// Firm admins of this firm and super admins, signed in as themselves. The
// service checks every client again (active assignment, access, company
// settings right). AI consent is shown and never changed here: the body is
// strict, so a request that tries to carry it is refused.

const mcpAccessQuerySchema = z.object({
  search: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});
const mcpAccessBodySchema = z.object({
  tenantIds: z.array(z.string().uuid()).min(1).max(MCP_ACCESS_MAX_CLIENTS),
  enabled: z.boolean(),
}).strict();

function requireOwnStaffSession(req: import('express').Request, _res: import('express').Response, next: import('express').NextFunction) {
  if (req.userType === 'client') throw AppError.forbidden('This page is for firm staff', 'STAFF_ONLY');
  if (req.impersonating) throw AppError.forbidden('Sign in as yourself to manage MCP access', 'IMPERSONATING');
  next();
}

firmsRouter.get('/:firmId/mcp-access', requireSessionAuth, requireOwnStaffSession, requireFirmAdmin, describe({
  summary: 'MCP and AI consent status of the firm\'s managed clients',
  description: 'Firm admin or super admin. Response {systemMcpEnabled, clients: [{tenantId, name, mcp: on | off | partly | no_company, '
    + 'companyCount, companies, hiddenCompanies, aiConsentOk, canOpen, blocked}], total, limit, offset}.',
  query: mcpAccessQuerySchema,
}), async (req, res) => {
  const query = mcpAccessQuerySchema.parse(req.query);
  res.json(await listFirmMcpAccess(req.firmId!, { userId: req.userId, isSuperAdmin: !!req.isSuperAdmin }, query));
});

firmsRouter.put('/:firmId/mcp-access', requireSessionAuth, requireOwnStaffSession, requireFirmAdmin, describe({
  summary: 'Switch MCP on or off for several managed clients',
  description: 'Changes every company of each client file; AI consent is not touched. Always 200 with one result per client: '
    + '{results: [{tenantId, name, status: changed | unchanged | failed, companiesChanged, code?, message?}]}.',
}), validate(mcpAccessBodySchema), async (req, res) => {
  const { tenantIds, enabled } = req.body as z.infer<typeof mcpAccessBodySchema>;
  res.json({ results: await setFirmMcpAccess(req.firmId!, { userId: req.userId, isSuperAdmin: !!req.isSuperAdmin }, tenantIds, enabled) });
});

// Tenants the caller may assign to this firm — powers a searchable picker in
// place of a raw Tenant-UUID field. Scoped to what the caller has authority to
// assign (super-admin sees all; others see tenants they own / are accountant
// on), minus tenants already assigned to this firm.
firmsRouter.get('/:firmId/assignable-tenants', requireFirmAdmin, async (req, res) => {
  const tenants = await tenantFirmAssignmentService.listAssignableTenants(
    req.firmId!,
    req.userId,
    req.isSuperAdmin,
  );
  res.json({ tenants });
});

// Assign a tenant to this firm. Requires:
//   - firm_admin on this firm (covered by requireFirmAdmin)
//   - accountant or owner role on the target tenant via
//     user_tenant_access (the caller must have authority to
//     "give" the tenant to the firm)
firmsRouter.post(
  '/:firmId/tenants',
  requireFirmAdmin,
  validate(assignTenantToFirmSchema),
  async (req, res) => {
    const callerTenantAccess = await db.query.userTenantAccess.findFirst({
      where: and(
        eq(userTenantAccess.userId, req.userId),
        eq(userTenantAccess.tenantId, req.body.tenantId),
        eq(userTenantAccess.isActive, true),
      ),
    });
    const isPrivilegedOnTarget =
      req.isSuperAdmin ||
      (callerTenantAccess !== undefined &&
        ['accountant', 'owner'].includes(callerTenantAccess.role));
    if (!isPrivilegedOnTarget) {
      throw AppError.forbidden(
        'You must be the owner or accountant on the target tenant to assign it to a firm',
        'INSUFFICIENT_TENANT_ROLE',
      );
    }
    const assignment = await tenantFirmAssignmentService.assignTenant(
      req.firmId!,
      req.body,
      req.userId,
    );
    await auditLog(
      req.body.tenantId,
      'create',
      'tenant_firm_assignment',
      assignment.id,
      null,
      { firmId: req.firmId, tenantId: assignment.tenantId, force: req.body.force },
      req.userId,
    );
    res.status(201).json(assignment);
  },
);

firmsRouter.delete(
  '/:firmId/tenants/:tenantId',
  requireFirmAdmin,
  async (req, res) => {
    await tenantFirmAssignmentService.unassignTenant(
      req.firmId!,
      req.params['tenantId']!,
    );
    await auditLog(
      req.params['tenantId']!,
      'delete',
      'tenant_firm_assignment',
      req.params['tenantId']!,
      null,
      null,
      req.userId,
    );
    res.json({ unassigned: true });
  },
);

// ─── Tag templates (Phase 7) ─────────────────────────────────
//
// Firm-level catalog of semantic tag keys + per-tenant bindings
// that map a key to a tenant-local tags.id. Read endpoints are
// open to any firm member; mutating endpoints require firm_admin.

firmsRouter.get('/:firmId/tag-templates', async (req, res) => {
  const templates = await tagTemplatesService.listTemplates(req.firmId!);
  res.json({ templates });
});

firmsRouter.post(
  '/:firmId/tag-templates',
  requireFirmStaff,
  validate(createFirmTagTemplateSchema),
  async (req, res) => {
    const tpl = await tagTemplatesService.createTemplate(req.firmId!, req.body);
    await auditLog(
      req.tenantId,
      'create',
      'firm_tag_template',
      tpl.id,
      null,
      { firmId: req.firmId, templateKey: tpl.templateKey, displayName: tpl.displayName },
      req.userId,
    );
    res.status(201).json(tpl);
  },
);

firmsRouter.get('/:firmId/tag-templates/:id', async (req, res) => {
  const tpl = await tagTemplatesService.getTemplate(req.firmId!, req.params['id']!);
  res.json(tpl);
});

firmsRouter.patch(
  '/:firmId/tag-templates/:id',
  requireFirmStaff,
  validate(updateFirmTagTemplateSchema),
  async (req, res) => {
    const tpl = await tagTemplatesService.updateTemplate(
      req.firmId!,
      req.params['id']!,
      req.body,
    );
    await auditLog(
      req.tenantId,
      'update',
      'firm_tag_template',
      tpl.id,
      null,
      { displayName: tpl.displayName },
      req.userId,
    );
    res.json(tpl);
  },
);

firmsRouter.delete(
  '/:firmId/tag-templates/:id',
  requireFirmStaff,
  async (req, res) => {
    const tpl = await tagTemplatesService.getTemplate(req.firmId!, req.params['id']!);
    await tagTemplatesService.deleteTemplate(req.firmId!, req.params['id']!);
    await auditLog(
      req.tenantId,
      'delete',
      'firm_tag_template',
      tpl.id,
      { templateKey: tpl.templateKey },
      null,
      req.userId,
    );
    res.json({ deleted: true });
  },
);

// Bindings — list, upsert (POST), delete one.
firmsRouter.get('/:firmId/tag-templates/:id/bindings', async (req, res) => {
  const bindings = await tagTemplatesService.listBindings(req.firmId!, req.params['id']!);
  res.json({ bindings });
});

firmsRouter.post(
  '/:firmId/tag-templates/:id/bindings',
  requireFirmStaff,
  validate(upsertTagBindingSchema),
  async (req, res) => {
    const binding = await tagTemplatesService.upsertBinding(
      req.firmId!,
      req.params['id']!,
      req.body,
    );
    await auditLog(
      req.body.tenantId,
      'update',
      'firm_tag_binding',
      binding.id,
      null,
      { templateKey: binding.templateKey, tagId: binding.tagId },
      req.userId,
    );
    res.status(201).json(binding);
  },
);

firmsRouter.delete(
  '/:firmId/tag-templates/:id/bindings/:tenantId',
  requireFirmStaff,
  async (req, res) => {
    await tagTemplatesService.deleteBinding(
      req.firmId!,
      req.params['id']!,
      req.params['tenantId']!,
    );
    await auditLog(
      req.params['tenantId']!,
      'delete',
      'firm_tag_binding',
      req.params['id']!,
      null,
      null,
      req.userId,
    );
    res.json({ deleted: true });
  },
);
