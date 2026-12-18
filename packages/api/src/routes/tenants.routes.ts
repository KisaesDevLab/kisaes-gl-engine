// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Tenant lifecycle routes (U-05), mounted at /api/v1/tenants in every mode.
 *
 *   GET    /               companies the user can access; on desktop a super admin sees every company
 *                           (Q-244). Never the workspace, never scratch copies.
 *   POST   /               create a company (createOwnedTenant; no firm join)
 *   PATCH  /:id            rename the tenant label (409 STALE on an expectedUpdatedAt mismatch)
 *   POST   /:id/archives   start an archive export job -> 202 {jobId, archiveId}
 *   GET    /:id/verification-totals   preview of the export's verification totals (U-283)
 *   POST   /:id/delete     safe delete against a fresh verified backup (U-05 E5b, tenant-delete-v1)
 *
 * Every endpoint that names a tenant answers 409 WORKSPACE_TENANT for the
 * desktop workspace. Writes need an interactive session and the owner
 * (or admin) role on the tenant; super admins pass.
 */

import { Router, type Request } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, userTenantAccess } from '../db/schema/index.js';
import { authenticate, requireSessionAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { AppError } from '../utils/errors.js';
import { assertNotWorkspace } from '../desktop/workspace.js';
import { desktopProfile, isDesktop } from '../desktop/profile.js';
import { resolveImportPath } from './tenant-archives.routes.js';
import { runSafeDelete } from '../services/tenant-portability/tenant-delete.service.js';
import { closingPasswordLimiter, countOnlyWrongClosingPassword } from '../middleware/closing-password-limiter.js';
import * as authService from '../services/auth.service.js';
import { previewVerificationTotals, runExport } from '../services/tenant-portability/export.service.js';
import { resolveAsOf } from '../services/tenant-portability/verification-totals.js';
import { runWithoutViewer } from '../services/visibility.js';
import { assertPassphraseStrong, registerPassphrase, releasePassphrase } from '../services/tenant-portability/archive-crypto.js';
import { assertArchiveJobAllowed, startJob } from '../services/tenant-portability/jobs.js';
import { HOST_MAX_BYTES } from '../services/tenant-portability/format.js';
import { agentNotAllowed, isAgentPrincipal } from '../services/principal-context.js';
import { assertTenantNotFenced } from '../services/tenant-portability/tenant-fence.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 403 unless the caller is a super admin or holds an active owner/admin (ownerOnly: owner) access row on the tenant. */
export async function assertTenantOwner(req: Request, tenantId: string, opts: { ownerOnly?: boolean } = {}): Promise<void> {
  if (!UUID_RE.test(tenantId)) throw AppError.notFound('Company not found');
  // U-05 E5b: a company being deleted (or deleted) refuses its lifecycle routes (export, rename, a second delete).
  assertTenantNotFenced(tenantId);
  // U-297 / Q-332: backup, restore and company changes are never an AI connection's.
  if (isAgentPrincipal(req)) throw agentNotAllowed();
  if (req.isSuperAdmin) return;
  const row = await db.query.userTenantAccess.findFirst({
    where: and(eq(userTenantAccess.userId, req.userId), eq(userTenantAccess.tenantId, tenantId), eq(userTenantAccess.isActive, true)),
  });
  // The safe delete (tenant-delete-v1) takes the owner role itself; an admin does not pass.
  if (!row || (row.role !== 'owner' && (opts.ownerOnly || row.role !== 'admin'))) {
    throw AppError.forbidden('Only the company owner can do this.', 'TENANT_OWNER_REQUIRED');
  }
}

export const tenantsRouter = Router();
tenantsRouter.use(authenticate);

const tenantView = z.object({
  id: z.string().uuid(),
  name: z.string(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  role: z.string(),
});

tenantsRouter.get('/', describe({
  summary: 'List the companies the current user can access (desktop: a super admin sees every company)',
  tags: ['tenants'],
  response: z.array(tenantView),
}), async (req, res) => {
  // Desktop: the owner (a super admin, decided from the caller's own row)
  // sees every company on the install, access row or not (owner decision
  // Q-244); switch-tenant already lets a super admin in and issues 'owner'
  // where there is no row, so the list reports the same role. A server keeps
  // the access-row list for everyone (super admins use the admin routes).
  const seeAll = isDesktop() && (await db.execute(sql`
    SELECT 1 FROM users WHERE id = ${req.userId} AND is_super_admin = true AND is_active = true
  `)).rows.length > 0;
  const rows = (await db.execute(sql`
    SELECT t.id, t.name, t.created_at AS "createdAt", t.updated_at AS "updatedAt", COALESCE(a.role, 'owner') AS role
    FROM tenants t
    LEFT JOIN user_tenant_access a ON a.tenant_id = t.id AND a.user_id = ${req.userId} AND a.is_active = true
    WHERE t.is_workspace = false
      AND (a.id IS NOT NULL OR ${seeAll}::boolean)
      AND NOT EXISTS (SELECT 1 FROM tenant_archive_imports i WHERE i.tenant_id = t.id AND i.scratch)
    ORDER BY t.name, t.id
  `)).rows as Array<{ id: string; name: string; createdAt: Date | null; updatedAt: Date | null; role: string }>;
  res.json(rows.map((r) => ({
    id: r.id, name: r.name, role: r.role,
    createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
    updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : null,
  })));
});

export const createTenantSchema = z.object({
  name: z.string().trim().min(1, 'Company name is required').max(255),
  businessType: z.string().trim().max(120).optional(),
  /** Alias of businessType (the chart-of-accounts template slug). */
  coaTemplate: z.string().trim().max(120).optional(),
  /** Seed only the required system accounts (same as auth/create-tenant), e.g. before importing a chart. */
  systemAccountsOnly: z.boolean().optional(),
});

tenantsRouter.post('/', requireSessionAuth, validate(createTenantSchema), describe({
  summary: 'Create a company (tenant + company row + chart of accounts) owned by the current user',
  tags: ['tenants'],
  response: z.object({ id: z.string().uuid(), name: z.string(), companyId: z.string() }),
}), async (req, res) => {
  const body = req.body as z.infer<typeof createTenantSchema>;
  const result = await authService.createOwnedTenant(req.userId, req.userRole, {
    companyName: body.name,
    businessType: body.businessType ?? body.coaTemplate,
    systemAccountsOnly: body.systemAccountsOnly,
  });
  res.status(201).json({ id: result.tenantId, name: result.tenantName, companyId: result.companyId });
});

export const renameTenantSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(255),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
});

tenantsRouter.patch('/:id', requireSessionAuth, validate(renameTenantSchema), describe({
  summary: 'Rename the company label (409 STALE when expectedUpdatedAt no longer matches)',
  tags: ['tenants'],
  params: z.object({ id: z.string().uuid() }),
  response: z.object({ id: z.string().uuid(), name: z.string(), updatedAt: z.string() }),
}), async (req, res) => {
  const tenantId = req.params['id']!;
  await assertTenantOwner(req, tenantId);
  await assertNotWorkspace(tenantId);
  const body = req.body as z.infer<typeof renameTenantSchema>;
  const current = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { id: true, updatedAt: true } });
  if (!current) throw AppError.notFound('Company not found');
  const expected = new Date(body.expectedUpdatedAt).getTime();
  if (!current.updatedAt || current.updatedAt.getTime() !== expected) {
    throw AppError.conflict('The company was changed by someone else. Reload and try again.', 'STALE', {
      updatedAt: current.updatedAt ? current.updatedAt.toISOString() : null,
    });
  }
  // updated_at carries microseconds; the client echoes milliseconds, so compare at that precision.
  const updated = (await db.execute(sql`
    UPDATE tenants SET name = ${body.name}, updated_at = now()
    WHERE id = ${tenantId} AND date_trunc('milliseconds', updated_at) = ${new Date(expected).toISOString()}::timestamptz
    RETURNING id, name, updated_at AS "updatedAt"
  `)).rows[0] as { id: string; name: string; updatedAt: Date } | undefined;
  if (!updated) throw AppError.conflict('The company was changed by someone else. Reload and try again.', 'STALE');
  res.json({ id: updated.id, name: updated.name, updatedAt: new Date(updated.updatedAt).toISOString() });
});

export const exportArchiveSchema = z.object({
  includeAttachments: z.boolean().optional().default(true),
  includeAudit: z.boolean().optional().default(true),
  /** Leave the company intake folders out (U-93, intake-settings-v1): the archive carries the column default (no folders). */
  omitIntakeSettings: z.boolean().optional().default(false),
  /**
   * Leave unconverted document drafts out (U-92, document-drafts-v1): converted drafts travel, other drafts and
   * their audit rows do not; vendor_layout_templates travels with no rows; live drafts' attachments and files are
   * left out unless another exported row references them (manifest `omitted`, `omittedRows`).
   */
  omitDocumentDrafts: z.boolean().optional().default(false)
    .describe('Leave unconverted document drafts (and their audit rows), vendor layouts and live drafts\' files out (document-drafts-v1); converted drafts and files other records use travel. ClientLedger sets it for transfer files.'),
  /** Opaque application metadata, stored in the manifest, never interpreted (<= 16 KiB). */
  host: z.record(z.unknown()).optional(),
  /** Date of the verification totals (U-283): the owner's local date; at most the server's tomorrow; default the server's today. */
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
    .describe('Date (YYYY-MM-DD) of the verification totals written to the manifest (archive-verification-totals-v1): the owner\'s local date, at most the server\'s tomorrow; default the server\'s today.'),
  /** A transfer file for the accountant's MyBooks Online (U-284, archive-transfer-v1): names only, transfer omissions. */
  transfer: z.boolean().optional().default(false)
    .describe('Make a transfer file for MyBooks Online (tenant-archive-transfer-v1): no users or access rows (names only), signatures, bank link key, AI chat and MCP logs, mail-server login and check bank numbers left out, user emails in audit images replaced by names; intake folders and unconverted drafts left out; every missing, changed or external file refused in one error. 409 TENANT_BUSY while another archive job runs.'),
  passphrase: z.string().min(1).max(1024),
});

const amount = z.string().regex(/^-?\d+\.\d{4}$/);
const vtCounts = z.object({
  accounts: z.number().int(), clients: z.number().int(), vendors: z.number().int(), items: z.number().int(),
  transactions: z.number().int(), postedTransactions: z.number().int(), attachments: z.number().int(),
  attachmentBytes: z.number().int(), auditEntries: z.number().int(),
});
/** Verification totals vt1 (U-283): money as exact decimal strings (4 places), counts as integers. */
export const verificationTotalsSchema = z.object({
  definition: z.literal('vt1'),
  basis: z.literal('accrual'),
  asOf: z.string(),
  companies: z.array(z.object({
    companyId: z.string().uuid(),
    name: z.string(),
    fiscalYearStart: z.string(),
    totalAssets: amount,
    totalLiabilities: amount,
    totalEquity: amount,
    netIncome: z.object({ from: z.string(), to: z.string(), amount }),
    accountsReceivable: amount,
    accountsPayable: amount,
    trialBalance: z.object({ debits: amount, credits: amount }),
    counts: vtCounts,
  })),
  counts: vtCounts,
});

export const verificationTotalsQuery = z.object({
  asOf: z.string().optional(),
  includeAudit: z.enum(['true', 'false']).optional(),
  omitDocumentDrafts: z.enum(['true', 'false']).optional(),
  transfer: z.enum(['true', 'false']).optional(),
});

tenantsRouter.get('/:id/verification-totals', requireSessionAuth, describe({
  summary: 'Preview the verification totals an archive export of the company would carry (archive-verification-totals-v1)',
  tags: ['tenant-archives'],
  params: z.object({ id: z.string().uuid() }),
  query: verificationTotalsQuery,
  response: verificationTotalsSchema,
}), async (req, res) => {
  const tenantId = req.params['id']!;
  await assertTenantOwner(req, tenantId);
  await assertNotWorkspace(tenantId);
  const query = verificationTotalsQuery.safeParse(req.query);
  if (!query.success) throw AppError.badRequest('Invalid query.', 'VALIDATION_ERROR');
  const asOf = resolveAsOf(query.data.asOf);
  const exists = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { id: true } });
  if (!exists) throw AppError.notFound('Company not found');
  const totals = await runWithoutViewer(() => previewVerificationTotals(tenantId, {
    asOf,
    includeAudit: query.data.includeAudit !== 'false',
    omitDocumentDrafts: query.data.omitDocumentDrafts === 'true',
    transfer: query.data.transfer === 'true',
  }));
  res.json(totals);
});

tenantsRouter.post('/:id/archives', requireSessionAuth, validate(exportArchiveSchema), describe({
  summary: 'Start an archive export of the company (202; poll /api/v1/tenant-archives/jobs/{jobId})',
  tags: ['tenant-archives'],
  params: z.object({ id: z.string().uuid() }),
  response: z.object({ jobId: z.string().uuid(), archiveId: z.string().uuid() }),
}), async (req, res) => {
  const tenantId = req.params['id']!;
  await assertTenantOwner(req, tenantId);
  await assertNotWorkspace(tenantId);
  const body = req.body as z.infer<typeof exportArchiveSchema>;
  assertPassphraseStrong(body.passphrase);
  if (body.host && Buffer.byteLength(JSON.stringify(body.host), 'utf8') > HOST_MAX_BYTES) {
    throw AppError.badRequest('host metadata is too large (16 KiB)', 'VALIDATION_ERROR');
  }
  const asOf = resolveAsOf(body.asOf);
  const exists = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { id: true } });
  if (!exists) throw AppError.notFound('Company not found');
  const archiveId = crypto.randomUUID();
  const { userId } = req;
  // 409 TENANT_BUSY (U-284, Q-P32u) before the passphrase is registered.
  assertArchiveJobAllowed(tenantId, body.transfer);
  // The passphrase is scrubbed from logs from here until the job ends.
  registerPassphrase(body.passphrase);
  const job = startJob('export', tenantId, userId, async (progress) => {
    try {
      return await runExport(tenantId, userId, {
        includeAttachments: body.includeAttachments,
        includeAudit: body.includeAudit,
        omitIntakeSettings: body.omitIntakeSettings,
        omitDocumentDrafts: body.omitDocumentDrafts,
        transfer: body.transfer,
        host: body.host,
        asOf,
        passphrase: body.passphrase,
        archiveId,
      }, progress);
    } finally {
      releasePassphrase(body.passphrase);
    }
  }, [archiveId], { transfer: body.transfer });
  res.status(202).json({ jobId: job.id, archiveId });
});

export const safeDeleteSchema = z.object({
  /** The company name exactly as the owner typed it (compared after trimming, case-sensitive). */
  confirmName: z.string().min(1).max(255)
    .describe('The company name as the owner typed it; compared with the company name after trimming, case-sensitive (422 CONFIRM_NAME_MISMATCH).'),
  archive: z.object({
    /** Desktop only (in LAN mode, the host app only): absolute path of a fresh backup of this company. */
    path: z.string().min(1).max(4096)
      .describe('Absolute path of a fresh backup (.clbackup/.zip) of this company, opened read-only. Desktop only; in LAN mode the host app only.'),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/)
      .describe('SHA-256 (hex) of the backup file, from the export job; the engine hashes the file again (422 ARCHIVE_HASH_MISMATCH).'),
  }),
  /** The passphrase the backup was written with. */
  passphrase: z.string().min(12).max(1024),
  /** Required when a company of the tenant has a closing-date password (U-15). */
  closingPassword: z.string().min(1).max(1024).optional(),
});

const safeDeleteReceipt = z.object({
  tenantId: z.string().uuid(),
  archiveId: z.string(),
  archiveSha256: z.string(),
  deletedAt: z.string(),
  deletedRows: z.record(z.number().int()),
  accessRowsRemoved: z.number().int(),
  filesPending: z.number().int(),
});

// H1: wrong closing-date passwords count toward the per-user closing-password limit every posting route shares
// (429 CLOSING_PASSWORD_RATE_LIMIT); no other refusal of the delete counts.
tenantsRouter.post('/:id/delete', requireSessionAuth, validate(safeDeleteSchema), closingPasswordLimiter, describe({
  summary: 'Safely delete a company against a fresh verified backup of it (tenant-delete-v1)',
  description: 'Needs the typed company name, a fresh backup of this company (absolute path, its SHA-256 and passphrase; '
    + 'the engine re-hashes, decrypts and verifies every part, and the backup\'s fingerprint, trial balance included, must equal '
    + 'the live company under table locks) and the closing-date password when one is set. Refuses the workspace (409 '
    + 'WORKSPACE_TENANT), the caller\'s own session company (409 SWITCH_TENANT_FIRST), the last company (409 LAST_COMPANY), '
    + 'a company with users homed in it (409 USERS_HOMED_IN_TENANT), a running import commit or undo (409 IMPORT_RUNNING), '
    + 'a backup job or in-flight changes (409 TENANT_BUSY), another session\'s maintenance hold (503 MAINTENANCE), a stale '
    + 'backup (409 ARCHIVE_STALE {reason, tables?}), a partial one or one saved in the company\'s own folder (409 '
    + 'ARCHIVE_NOT_ELIGIBLE {reasons}), a backup file changed or replaced during the delete (422 ARCHIVE_HASH_MISMATCH), '
    + 'busy tables (409 TENANT_BUSY {reason: \'locks\'}, never waiting) and a running background task (409 TENANT_BUSY '
    + '{reason: \'jobs-running\'}). Wrong closing-date passwords share the per-user limit of every posting route (429 '
    + 'CLOSING_PASSWORD_RATE_LIMIT after 10 in 15 minutes). One transaction: '
    + 'every table with tenant_id, child tables, cross-tenant columns and access rows; users are never deleted; a failure '
    + 'changes nothing (500 DELETE_INCOMPLETE; {reason: \'commit-unknown\'} when the commit could not be confirmed: the sweep '
    + 'finishes or undoes it). Files are removed after commit (filesPending: retried by the sweep). '
    + 'Owner of the company or super admin; never an AI connection. Audited as tenant_delete in the workspace (ids and '
    + 'counts only).',
  tags: ['tenants'],
  params: z.object({ id: z.string().uuid() }),
  response: safeDeleteReceipt,
}), async (req, res) => countOnlyWrongClosingPassword(res, async () => {
  const tenantId = req.params['id']!;
  await assertTenantOwner(req, tenantId, { ownerOnly: true });
  await assertNotWorkspace(tenantId);
  const body = req.body as z.infer<typeof safeDeleteSchema>;
  // A path names a file on the engine's own disk: desktop only, and in LAN mode the host app only (as path imports).
  if (!isDesktop() || (desktopProfile().lan && req.lanClass !== 'host')) {
    throw AppError.badRequest('Delete a company on the desktop app of the host computer.', 'VALIDATION_ERROR');
  }
  const archivePath = resolveImportPath(body.archive.path);
  registerPassphrase(body.passphrase);
  try {
    const receipt = await runSafeDelete({
      tenantId,
      confirmName: body.confirmName,
      archivePath,
      archiveSha256: body.archive.sha256,
      passphrase: body.passphrase,
      closingPassword: body.closingPassword,
    }, {
      userId: req.userId,
      isSuperAdmin: !!req.isSuperAdmin,
      sessionTenantId: req.tenantId,
      sessionChainId: req.sessionChainId,
    });
    res.json(receipt);
  } finally {
    releasePassphrase(body.passphrase);
  }
}));
