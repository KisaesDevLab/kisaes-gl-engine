// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Who may be reached over MCP: the per-company switch (companies.mcp_enabled)
// as a firm sees and changes it for its managed clients, and as an owner
// changes it for one company. A client file is open to MCP only while every
// company in it has the switch on (mcp/context.ts getUserCompanies).
//
// AI consent is only ever read here. Nothing in this file writes it.

import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { can } from '@kis-books/shared';
import { db, type DbOrTx } from '../db/index.js';
import {
  accountantCompanyExclusions, companies, tenantFirmAssignments, tenants, userTenantAccess,
} from '../db/schema/index.js';
import { auditLog } from '../middleware/audit.js';
import { AppError } from '../utils/errors.js';
import { escapeLike } from '../utils/sql-like.js';
import { companyAiOptIn, type ConsentCheckResult } from './ai-consent.service.js';
import * as firmsService from './firms.service.js';
import { getEffectivePermissionsForUser } from './permission.service.js';

/** Clients one bulk change may name. */
export const MCP_ACCESS_MAX_CLIENTS = 100;

export type ClientMcpState = 'on' | 'off' | 'partly' | 'no_company';
export type ConsentReason = NonNullable<ConsentCheckResult['reason']>;

export interface FirmMcpClientRow {
  tenantId: string;
  name: string;
  mcp: ClientMcpState;
  companyCount: number;
  /** Companies of the file the caller may see; a company they are excluded from is only counted. */
  companies: Array<{ id: string; name: string; mcpEnabled: boolean; aiConsent: 'ok' | ConsentReason }>;
  hiddenCompanies: number;
  /** Companies whose AI consent is in order (the same test Practice tools make). */
  aiConsentOk: number;
  /** The caller may open this client (for the link to its AI settings). */
  canOpen: boolean;
  /** Why the caller cannot change this client; null when they can. */
  blocked: McpChangeRefusal | null;
}

export interface McpChangeRefusal { code: string; message: string }

export interface McpChangeResult {
  tenantId: string;
  /** Null when the client is not one of this firm's: it is not named. */
  name: string | null;
  status: 'changed' | 'unchanged' | 'failed';
  companiesChanged: number;
  code?: string;
  message?: string;
}

export interface FirmActor { userId: string; isSuperAdmin: boolean }

/** A scratch copy made by a test restore can never be opened, so it is not a client here. */
const NOT_SCRATCH = sql`NOT EXISTS (SELECT 1 FROM tenant_archive_imports tai WHERE tai.tenant_id = ${tenants.id} AND tai.scratch = true)`;

function managedBy(firmId: string): SQL[] {
  return [eq(tenantFirmAssignments.firmId, firmId), eq(tenantFirmAssignments.isActive, true), NOT_SCRATCH];
}

/**
 * The per-client half of the rule; the firm half (firm admin of this firm,
 * or super admin) is requireFirmAdmin on the route. A firm admin whose
 * access to one client was taken away, or who may not change that client's
 * company settings, or who is excluded from one of its companies, may not
 * open that client to MCP either.
 */
async function changeRefusal(actor: FirmActor, tenantId: string, companyIds: string[], exec: DbOrTx = db): Promise<McpChangeRefusal | null> {
  if (companyIds.length === 0) return { code: 'NO_COMPANY', message: 'This client has no company yet.' };
  if (actor.isSuperAdmin) return null;
  const [access] = await exec.select({ id: userTenantAccess.id }).from(userTenantAccess).where(and(
    eq(userTenantAccess.userId, actor.userId), eq(userTenantAccess.tenantId, tenantId), eq(userTenantAccess.isActive, true),
  )).limit(1);
  if (!access) return { code: 'NO_TENANT_ACCESS', message: 'You do not have access to this client.' };
  const permissions = await getEffectivePermissionsForUser(tenantId, actor.userId);
  if (!permissions || !can(permissions, 'company_settings', 'update')) {
    return { code: 'PERMISSION_DENIED', message: 'Your role in this client does not allow changing its company settings.' };
  }
  const [excluded] = await exec.select({ id: accountantCompanyExclusions.companyId }).from(accountantCompanyExclusions).where(and(
    eq(accountantCompanyExclusions.userId, actor.userId), inArray(accountantCompanyExclusions.companyId, companyIds),
  )).limit(1);
  if (excluded) return { code: 'COMPANY_EXCLUDED', message: 'You are excluded from a company in this client file, and MCP covers the whole file.' };
  return null;
}

function stateOf(rows: Array<{ mcpEnabled: boolean | null }>): ClientMcpState {
  if (rows.length === 0) return 'no_company';
  const on = rows.filter((r) => r.mcpEnabled === true).length;
  return on === rows.length ? 'on' : on === 0 ? 'off' : 'partly';
}

/** The firm's managed clients with their MCP and AI consent status, one page. */
export async function listFirmMcpAccess(firmId: string, actor: FirmActor, opts: { search?: string; limit: number; offset: number }) {
  await firmsService.getById(firmId); // 404 for a firm that does not exist (a super admin passes the resolver)
  const where = managedBy(firmId);
  const search = opts.search?.trim();
  if (search) {
    const like = `%${escapeLike(search)}%`;
    where.push(sql`(${tenants.name} ILIKE ${like} OR EXISTS (
      SELECT 1 FROM companies c WHERE c.tenant_id = ${tenants.id} AND c.business_name ILIKE ${like}
        AND (${actor.isSuperAdmin} OR NOT EXISTS (
          SELECT 1 FROM accountant_company_exclusions x WHERE x.company_id = c.id AND x.user_id = ${actor.userId}))))`);
  }
  const base = () => db.select({ tenantId: tenants.id, name: tenants.name }).from(tenantFirmAssignments)
    .innerJoin(tenants, eq(tenants.id, tenantFirmAssignments.tenantId)).where(and(...where));
  const [page, [counted], system, aiCfg] = await Promise.all([
    base().orderBy(asc(tenants.name), asc(tenants.id)).limit(opts.limit).offset(opts.offset),
    db.select({ n: sql<number>`count(*)::int` }).from(tenantFirmAssignments)
      .innerJoin(tenants, eq(tenants.id, tenantFirmAssignments.tenantId)).where(and(...where)),
    db.query.mcpConfig.findFirst(),
    db.query.aiConfig.findFirst(),
  ]);

  const ids = page.map((p) => p.tenantId);
  const files = ids.length === 0 ? [] : await db.select({
    id: companies.id, tenantId: companies.tenantId, name: companies.businessName, mcpEnabled: companies.mcpEnabled,
    aiEnabled: companies.aiEnabled, version: companies.aiDisclosureVersion,
  }).from(companies).where(inArray(companies.tenantId, ids)).orderBy(asc(companies.businessName), asc(companies.id));
  const excluded = new Set(actor.isSuperAdmin ? [] : (await db.select({ id: accountantCompanyExclusions.companyId })
    .from(accountantCompanyExclusions).where(eq(accountantCompanyExclusions.userId, actor.userId))).map((e) => e.id));

  const clients: FirmMcpClientRow[] = [];
  for (const p of page) {
    const file = files.filter((c) => c.tenantId === p.tenantId);
    const blocked = await changeRefusal(actor, p.tenantId, file.map((c) => c.id));
    const canOpen = file.length > 0 && blocked?.code !== 'NO_TENANT_ACCESS';
    const withConsent = file.map((c) => ({ ...c, consent: companyAiOptIn(aiCfg, c) }));
    const shown = canOpen ? withConsent.filter((c) => !excluded.has(c.id)) : [];
    clients.push({
      tenantId: p.tenantId,
      name: p.name,
      mcp: stateOf(file),
      companyCount: file.length,
      companies: shown.map((c) => ({
        id: c.id, name: c.name, mcpEnabled: c.mcpEnabled === true,
        aiConsent: c.consent.allowed ? 'ok' : c.consent.reason ?? 'company_not_opted_in',
      })),
      hiddenCompanies: file.length - shown.length,
      aiConsentOk: withConsent.filter((c) => c.consent.allowed).length,
      canOpen,
      blocked,
    });
  }
  return {
    /** Admin > MCP / API. While off, no client can be reached whatever its own switch says. */
    systemMcpEnabled: system?.isEnabled === true,
    clients,
    total: counted?.n ?? 0,
    limit: opts.limit,
    offset: opts.offset,
  };
}

/**
 * Switches MCP on or off for every company of each named client. Each client
 * is checked and changed in its own transaction, with one audit row in that
 * client's log, so one refusal or failure leaves the others done.
 */
export async function setFirmMcpAccess(firmId: string, actor: FirmActor, tenantIds: string[], enabled: boolean): Promise<McpChangeResult[]> {
  await firmsService.getById(firmId);
  const results: McpChangeResult[] = [];
  for (const tenantId of new Set(tenantIds)) {
    try {
      results.push(await setOneClient(firmId, actor, tenantId, enabled));
    } catch (err) {
      console.error(`[mcp-access] client ${tenantId} failed`, err);
      results.push({ tenantId, name: null, status: 'failed', companiesChanged: 0, code: 'FAILED', message: 'Something went wrong; nothing was changed for this client.' });
    }
  }
  return results;
}

async function setOneClient(firmId: string, actor: FirmActor, tenantId: string, enabled: boolean): Promise<McpChangeResult> {
  return db.transaction(async (tx) => {
    // Locked, so a client that is being un-assigned right now is either
    // still this firm's until we commit, or already not.
    const [client] = await tx.select({ name: tenants.name }).from(tenantFirmAssignments)
      .innerJoin(tenants, eq(tenants.id, tenantFirmAssignments.tenantId))
      .where(and(eq(tenants.id, tenantId), ...managedBy(firmId)))
      .for('share', { of: tenantFirmAssignments });
    if (!client) {
      return { tenantId, name: null, status: 'failed', companiesChanged: 0, code: 'NOT_MANAGED', message: 'This is not a client of this firm.' };
    }
    const file = await tx.select({ id: companies.id, name: companies.businessName, mcpEnabled: companies.mcpEnabled })
      .from(companies).where(eq(companies.tenantId, tenantId)).orderBy(asc(companies.id)).for('update');
    const refusal = await changeRefusal(actor, tenantId, file.map((c) => c.id), tx);
    if (refusal) return { tenantId, name: client.name, status: 'failed', companiesChanged: 0, ...refusal };

    const toChange = file.filter((c) => (c.mcpEnabled === true) !== enabled);
    if (toChange.length === 0) return { tenantId, name: client.name, status: 'unchanged', companiesChanged: 0 };
    await tx.update(companies).set({ mcpEnabled: enabled, updatedAt: new Date() })
      .where(and(eq(companies.tenantId, tenantId), inArray(companies.id, toChange.map((c) => c.id))));
    const image = (value: (c: { mcpEnabled: boolean | null }) => boolean) =>
      file.map((c) => ({ id: c.id, name: c.name, mcpEnabled: value(c) }));
    await auditLog(tenantId, 'update', 'mcp_access', tenantId,
      { companies: image((c) => c.mcpEnabled === true) },
      { companies: image(() => enabled), source: 'firm', firmId },
      actor.userId, tx);
    return { tenantId, name: client.name, status: 'changed', companiesChanged: toChange.length };
  });
}

/** The switch of one company (Settings > Company Profile). The route checks who asks. */
export async function setCompanyMcpAccess(tenantId: string, companyId: string, enabled: boolean, userId: string): Promise<{ mcpEnabled: boolean }> {
  return db.transaction(async (tx) => {
    const [before] = await tx.select({ mcpEnabled: companies.mcpEnabled }).from(companies)
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId))).for('update');
    if (!before) throw AppError.notFound('Company not found');
    if ((before.mcpEnabled === true) !== enabled) {
      await tx.update(companies).set({ mcpEnabled: enabled, updatedAt: new Date() })
        .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
      await auditLog(tenantId, 'update', 'mcp_access', companyId,
        { mcpEnabled: before.mcpEnabled === true }, { mcpEnabled: enabled, source: 'company' }, userId, tx);
    }
    return { mcpEnabled: enabled };
  });
}
