// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Agent principals (U-297, agent-principal-v1): one MCP connection is one
 * agent user (users.user_type 'agent') plus its one API key, minted together
 * here, server-side, in one transaction, for a signed-in human with
 * team_management on the company. The connection id IS the agent user id
 * (audit origin 'mcp:<id>').
 *
 * An agent user has no usable password (a random one is hashed and thrown
 * away), never holds a session, and its email is a non-routable
 * `@agents.invalid` address. Its role lives on its access row like any
 * team member's, so Team role and permission-template changes apply on the
 * agent's next request (api-key-auth.ts reads it live; the key's stored role
 * is 'readonly' and never used). Desktop: homed in the workspace with a
 * readonly workspace row, like an invited user (auth.service inviteUser).
 */

import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import { and, eq, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../db/index.js';
import { apiKeys, permissionTemplates, userPermissions, users, userTenantAccess } from '../db/schema/index.js';
import { env } from '../config/env.js';
import { auditLog } from '../middleware/audit.js';
import { AppError } from '../utils/errors.js';
import { isDesktop } from '../desktop/profile.js';
import { assertSessionLiveInTx, lockUserForSession } from '../desktop/main-admin-account.js';
import { assertNotWorkspace, auditActorIn, requireWorkspaceTenantId, type AuditActor } from '../desktop/workspace.js';
import { bumpGeneration, revokeConnectionActions } from './mcp-store.service.js';

export const AGENT_ROLES = ['owner', 'accountant', 'bookkeeper', 'readonly'] as const;
export type AgentRole = typeof AGENT_ROLES[number];

/**
 * A11 security review 2 (M6): an AI connection is never an owner, at create
 * or at a role change (400 AGENT_ROLE_OWNER). 'owner' stays in AGENT_ROLES
 * only so the request schema is unchanged; an agent given it before is
 * checked as an accountant (middleware/api-key-auth.ts).
 */
export function agentOwnerRefused(): AppError {
  return AppError.badRequest('An AI connection cannot be an owner. Choose Accountant, Bookkeeper or View only.', 'AGENT_ROLE_OWNER');
}

export interface MintAgentInput {
  name: string;
  /** U-299 (S10): the one company the connection works in (the minting Admin's current company). */
  companyId: string;
  role: AgentRole;
  /** A permission template of this company; needs role 'bookkeeper' (the template-driven role). */
  templateId?: string | null;
}

export interface AgentConnection {
  id: string;
  name: string;
  /** U-299: the company the connection is bound to; null for one minted before (403 MCP_OFF unbound). */
  companyId: string | null;
  role: string;
  templateId: string | null;
  isActive: boolean;
  keyPrefix: string | null;
  lastUsedAt: string | null;
  createdAt: string | null;
  /** U-300: after a restore the connection must be confirmed again (POST /mcp-connections/{id}/confirm). */
  needsConfirm: boolean;
  /** U-300: removed while a change was applying; the key turns off when it finishes. */
  revoking: boolean;
}

const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

function generateAgentKey(): string {
  return 'sk_live_' + crypto.randomBytes(32).toString('hex');
}

/**
 * Mints the agent user and its API key in one transaction and returns the
 * raw key once (it is never stored or shown again). `createdBy` is the
 * signed-in human; the route has checked session auth and team_management.
 * Desktop: `chainId` is their sign-in, which must still be live.
 */
export async function mintAgentPrincipal(
  tenantId: string,
  input: MintAgentInput,
  createdBy: string,
  chainId?: string,
): Promise<{ connection: AgentConnection; apiKey: string }> {
  if (isDesktop()) await assertNotWorkspace(tenantId);
  if (!(AGENT_ROLES as readonly string[]).includes(input.role)) {
    throw AppError.badRequest(`Role must be one of: ${AGENT_ROLES.join(', ')}`, 'AGENT_ROLE_INVALID');
  }
  if (input.role === 'owner') throw agentOwnerRefused();
  if (input.templateId) {
    if (input.role !== 'bookkeeper') {
      throw AppError.badRequest('A permission template needs the bookkeeper role.', 'AGENT_TEMPLATE_ROLE');
    }
    const [tpl] = await db.select({ id: permissionTemplates.id }).from(permissionTemplates)
      .where(and(eq(permissionTemplates.tenantId, tenantId), eq(permissionTemplates.id, input.templateId))).limit(1);
    if (!tpl) throw AppError.notFound('Permission template not found');
  }

  const workspaceId = isDesktop() ? await requireWorkspaceTenantId() : null;
  // Nobody ever learns this password; the agent cannot sign in with it.
  const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), env.BCRYPT_ROUNDS);
  const rawKey = generateAgentKey();
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const keyPrefix = rawKey.slice(0, 12);

  const result = await db.transaction(async (tx) => {
    // Desktop: in turn with whatever ends the maker's sign-ins and connections.
    await lockUserForSession(tx, createdBy);
    await assertSessionLiveInTx(tx, createdBy, chainId);
    const [user] = await tx.insert(users).values({
      tenantId: workspaceId ?? tenantId,
      email: `agent-${crypto.randomUUID()}@agents.invalid`,
      passwordHash,
      displayName: input.name,
      role: input.role,
      userType: 'agent',
      isSuperAdmin: false,
      passwordChangeRequired: false,
    }).returning();
    if (!user) throw AppError.internal('Failed to create the AI connection');
    await tx.insert(userTenantAccess).values(workspaceId
      ? [{ userId: user.id, tenantId: workspaceId, role: 'readonly' }, { userId: user.id, tenantId, role: input.role }]
      : [{ userId: user.id, tenantId, role: input.role }]);
    if (input.templateId) {
      await tx.insert(userPermissions).values({ tenantId, userId: user.id, templateId: input.templateId, overrides: {} });
    }
    const [key] = await tx.insert(apiKeys).values({
      tenantId,
      userId: user.id,
      name: input.name,
      keyPrefix,
      keyHash,
      // Never replayed for an agent (the role is read live); fail closed if anything ever does.
      role: 'readonly',
      scopes: 'read',
      // U-299 (S10): every request of the connection runs in this company (services/agent-gate.ts).
      allowedCompanies: input.companyId,
    }).returning();
    if (!key) throw AppError.internal('Failed to create the AI connection');
    // U-300 (mcp-store-v1): the connection's state row; confirmed at birth.
    await tx.execute(sql`INSERT INTO mcp_connections (id, tenant_id, company_id, needs_confirm, confirmed_at)
      VALUES (${user.id}, ${tenantId}, ${input.companyId}, false, now())`);
    await bumpGeneration(tx, tenantId, input.companyId);
    await auditLog(tenantId, 'create', 'mcp_connection', user.id, null,
      { name: input.name, role: input.role, templateId: input.templateId ?? null, keyPrefix }, createdBy, tx);
    return { user, key };
  });

  return {
    connection: {
      id: result.user.id,
      name: input.name,
      companyId: input.companyId,
      role: input.role,
      templateId: input.templateId ?? null,
      isActive: true,
      keyPrefix,
      lastUsedAt: null,
      createdAt: iso(result.user.createdAt),
      needsConfirm: false,
      revoking: false,
    },
    apiKey: rawKey,
  };
}

/** The company's AI connections (agent users with an access row here), oldest first. */
export async function listAgentConnections(tenantId: string): Promise<AgentConnection[]> {
  const rows = await db.execute<{
    id: string; name: string | null; role: string; template_id: string | null; is_active: boolean;
    key_prefix: string | null; last_used_at: Date | null; created_at: Date | null; company_id: string | null;
    needs_confirm: boolean | null; revoking: boolean | null;
  }>(sql`
    SELECT u.id, u.display_name AS name, COALESCE(uta.role, u.role) AS role, up.template_id,
      (uta.is_active AND COALESCE(u.is_active, true) AND COALESCE(k.is_active, false)) AS is_active,
      k.key_prefix, k.last_used_at, u.created_at,
      -- mcp-backup-v1: a restored connection has no key yet; its state row names the company.
      COALESCE(k.allowed_companies, mc.company_id::text) AS company_id,
      mc.needs_confirm, (mc.revoking_at IS NOT NULL) AS revoking
    FROM user_tenant_access uta
    JOIN users u ON u.id = uta.user_id AND u.user_type = 'agent'
    LEFT JOIN user_permissions up ON up.tenant_id = uta.tenant_id AND up.user_id = u.id
    LEFT JOIN LATERAL (
      SELECT key_prefix, last_used_at, is_active, allowed_companies FROM api_keys
      WHERE user_id = u.id AND tenant_id = uta.tenant_id ORDER BY created_at DESC LIMIT 1
    ) k ON true
    LEFT JOIN mcp_connections mc ON mc.id = u.id AND mc.tenant_id = uta.tenant_id
    WHERE uta.tenant_id = ${tenantId}
    ORDER BY u.created_at, u.id`);
  return rows.rows.map((r) => ({
    id: r.id,
    name: r.name ?? '',
    companyId: r.company_id ?? null,
    role: r.role,
    templateId: r.template_id ?? null,
    isActive: r.is_active === true,
    keyPrefix: r.key_prefix ?? null,
    lastUsedAt: iso(r.last_used_at),
    createdAt: iso(r.created_at),
    // No state row (made before U-300 and never bound): needs confirming, as the gate treats it.
    needsConfirm: r.needs_confirm !== false,
    revoking: r.revoking === true,
  }));
}

/**
 * Removes an AI connection: its keys, its access here and the agent user are
 * turned off in one transaction, so its next request is refused (401). Rows
 * stay for the audit trail. Idempotent; 404 for an id that is not an agent of
 * this company. `actor` is how the audit rows name `revokedBy`.
 */
export async function revokeAgentConnection(
  tenantId: string, agentUserId: string, revokedBy: string, exec: DbOrTx = db, actor: AuditActor = { userId: revokedBy },
): Promise<{ pendingApplying: number }> {
  const { userId, ...by } = actor;
  return exec.transaction(async (tx) => {
    const [row] = await tx.select({ id: users.id, isActive: users.isActive }).from(users)
      .innerJoin(userTenantAccess, and(eq(userTenantAccess.userId, users.id), eq(userTenantAccess.tenantId, tenantId)))
      .where(and(eq(users.id, agentUserId), eq(users.userType, 'agent')))
      .for('update', { of: users })
      .limit(1);
    if (!row) throw AppError.notFound('AI connection not found');
    // U-300: waiting | claimed | accepted | interrupted -> rejected. A change still applying finishes (or
    // compensates) first; the key turns off when the last one leaves applying (mcp-store.service.ts).
    const pendingApplying = await revokeConnectionActions(tx, tenantId, agentUserId, actor);
    const [conn] = (await tx.execute<{ company_id: string }>(sql`SELECT company_id FROM mcp_connections WHERE id = ${agentUserId} AND tenant_id = ${tenantId}`)).rows;
    if (conn) await bumpGeneration(tx, tenantId, conn.company_id);
    if (pendingApplying > 0) {
      await auditLog(tenantId, 'update', 'mcp_connection', agentUserId, { isActive: true }, { action: 'revoke_pending', pendingApplying, ...by }, userId, tx);
      return { pendingApplying };
    }
    const keys = await tx.update(apiKeys).set({ isActive: false, revokedAt: new Date(), revokedBy })
      .where(and(eq(apiKeys.userId, agentUserId), eq(apiKeys.isActive, true)))
      .returning({ id: apiKeys.id });
    await tx.update(userTenantAccess).set({ isActive: false }).where(eq(userTenantAccess.userId, agentUserId));
    await tx.update(users).set({ isActive: false, updatedAt: new Date() }).where(eq(users.id, agentUserId));
    if (row.isActive !== false || keys.length > 0) {
      await auditLog(tenantId, 'update', 'mcp_connection', agentUserId, { isActive: true }, { isActive: false, action: 'revoke', ...by }, userId, tx);
    }
    return { pendingApplying: 0 };
  });
}

/**
 * Turns off every AI connection with a key that this person made, or holds
 * the current key of (they were the last to confirm it), in every company,
 * also one that is switched off; how many. For the transaction that takes the
 * main Admin right from them, after their users row (mintAgentPrincipal and
 * confirmAgentConnection take it too). The audit trail says who made or
 * confirmed one: its after_data is an object, or JSON as text, and is matched
 * as text, since a restored row's may be anything.
 */
export async function revokeConnectionsOf(tx: DbOrTx, userId: string, revokedBy: typeof users.$inferSelect): Promise<number> {
  const { rows } = await tx.execute<{ id: string; tenant_id: string }>(sql`
    SELECT u.id, uta.tenant_id
    FROM users u
    JOIN user_tenant_access uta ON uta.user_id = u.id
    LEFT JOIN mcp_connections mc ON mc.id = u.id AND mc.tenant_id = uta.tenant_id
    WHERE u.user_type = 'agent' AND mc.revoking_at IS NULL
      AND EXISTS (SELECT 1 FROM api_keys k WHERE k.user_id = u.id AND k.is_active) AND (
      EXISTS (SELECT 1 FROM audit_log a WHERE a.tenant_id = uta.tenant_id AND a.entity_type = 'mcp_connection'
        AND a.entity_id = u.id AND a.action = 'create' AND a.user_id = ${userId})
      OR ${userId} = (SELECT a.user_id FROM audit_log a WHERE a.tenant_id = uta.tenant_id AND a.entity_type = 'mcp_connection'
        AND a.entity_id = u.id AND a.action = 'update'
        AND (a.after_data #>> '{}') ~ '"action": *"confirm"'
        ORDER BY a.id DESC LIMIT 1))
    ORDER BY u.id, uta.tenant_id`);
  for (const c of rows) {
    await revokeAgentConnection(c.tenant_id, c.id, revokedBy.id, tx, await auditActorIn(c.tenant_id, revokedBy, tx));
  }
  return rows.length;
}

/**
 * "Confirm again" (U-300, Q-A11k): after a restore, a person with
 * team_management re-mints the connection's key. Every older key of the
 * agent turns off; the new key is returned once. 404 for an id that is not
 * a live agent of this company.
 */
export async function confirmAgentConnection(
  tenantId: string,
  agentUserId: string,
  confirmedBy: string,
  chainId?: string,
): Promise<{ connection: AgentConnection; apiKey: string }> {
  const rawKey = generateAgentKey();
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const keyPrefix = rawKey.slice(0, 12);
  await db.transaction(async (tx) => {
    await lockUserForSession(tx, confirmedBy);
    await assertSessionLiveInTx(tx, confirmedBy, chainId);
    const [row] = (await tx.execute<{ id: string; is_active: boolean; name: string | null; company_id: string | null; revoking: boolean }>(sql`
      SELECT u.id, (COALESCE(u.is_active, true) AND uta.is_active) AS is_active, u.display_name AS name, mc.company_id,
        (mc.revoking_at IS NOT NULL) AS revoking
      FROM users u
      JOIN user_tenant_access uta ON uta.user_id = u.id AND uta.tenant_id = ${tenantId}
      LEFT JOIN mcp_connections mc ON mc.id = u.id AND mc.tenant_id = ${tenantId}
      WHERE u.id = ${agentUserId} AND u.user_type = 'agent'
      FOR UPDATE OF u`)).rows;
    if (!row || row.is_active !== true || row.revoking) throw AppError.notFound('AI connection not found');
    if (!row.company_id) {
      throw AppError.conflict('This AI connection was made before it could be confirmed. Remove it and connect again.', 'MCP_CONNECTION_UNBOUND');
    }
    await tx.update(apiKeys).set({ isActive: false, revokedAt: new Date(), revokedBy: confirmedBy })
      .where(and(eq(apiKeys.userId, agentUserId), eq(apiKeys.isActive, true)));
    await tx.insert(apiKeys).values({
      tenantId,
      userId: agentUserId,
      name: row.name ?? 'AI connection',
      keyPrefix,
      keyHash,
      role: 'readonly',
      scopes: 'read',
      allowedCompanies: row.company_id,
    });
    await tx.execute(sql`UPDATE mcp_connections SET needs_confirm = false, confirmed_at = now()
      WHERE id = ${agentUserId} AND tenant_id = ${tenantId}`);
    await bumpGeneration(tx, tenantId, row.company_id);
    await auditLog(tenantId, 'update', 'mcp_connection', agentUserId, { needsConfirm: true },
      { needsConfirm: false, action: 'confirm', keyPrefix }, confirmedBy, tx);
  });
  const connection = (await listAgentConnections(tenantId)).find((c) => c.id === agentUserId);
  if (!connection) throw AppError.notFound('AI connection not found');
  return { connection, apiKey: rawKey };
}

