// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The main Admins of a desktop install (main-admin-list-v1): every main Admin
 * sees who they are, and the first one may take the right away from another.
 * That person is then an ordinary user with the companies they belong to.
 *
 * The first main Admin is the one made at first run (mainAdminsInOrder). They
 * cannot be removed or deactivated, so there is always one who can.
 */

import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../db/index.js';
import { apiKeys, sessions, tenants, userTenantAccess, users } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { auditActorIn, auditTenantsForUser, requireWorkspaceTenantId } from '../desktop/workspace.js';
import { firstMainAdminOnly, mainAdminsInOrder } from '../desktop/main-admin-account.js';
import { removePortalResetLink } from '../desktop/portal-reset-request.js';
import { revokeConnectionsOf } from './agent-principal.service.js';
import { assertCurrentPassword, wrongPassword } from './desktop-recovery-key.service.js';
import { notMainAdmin } from './desktop-portal-reset.service.js';

export interface MainAdminList {
  mainAdmins: Array<{
    id: string;
    email: string;
    displayName: string | null;
    isActive: boolean;
    createdAt: string;
    isFirst: boolean;
    /** What they belong to, and keep without the right. */
    companies: Array<{ id: string; name: string; role: string }>;
  }>;
  /** Whether the caller may remove one: they are the first main Admin. */
  canRemove: boolean;
}

type User = typeof users.$inferSelect;

export async function listMainAdmins(callerId: string): Promise<MainAdminList> {
  const all = await mainAdminsInOrder(db);
  const memberships = await db.select({
    userId: userTenantAccess.userId, id: tenants.id, name: tenants.name, role: sql<string>`COALESCE(${userTenantAccess.role}, ${users.role})`,
  }).from(userTenantAccess)
    .innerJoin(tenants, eq(tenants.id, userTenantAccess.tenantId))
    .innerJoin(users, eq(users.id, userTenantAccess.userId))
    .where(and(eq(users.isSuperAdmin, true), eq(userTenantAccess.isActive, true), eq(tenants.isWorkspace, false)))
    .orderBy(sql`lower(${tenants.name})`, asc(tenants.id));
  return {
    mainAdmins: all.map((u, i) => ({
      id: u.id, email: u.email, displayName: u.displayName, isActive: u.isActive === true,
      createdAt: (u.createdAt ?? new Date(0)).toISOString(), isFirst: i === 0,
      companies: memberships.filter((m) => m.userId === u.id).map(({ id, name, role }) => ({ id, name, role })),
    })),
    canRemove: all[0]?.id === callerId,
  };
}

/** The caller and the target, when the caller may take the right from the target; else the refusal. */
async function assertMayRemove(exec: DbOrTx, caller: User | undefined, target: User | undefined): Promise<{ caller: User; target: User }> {
  if (!caller?.isActive || !caller.isSuperAdmin) throw notMainAdmin();
  if ((await mainAdminsInOrder(exec))[0]?.id !== caller.id) {
    throw AppError.forbidden('Only the first main Admin can do this', 'FIRST_MAIN_ADMIN_REQUIRED');
  }
  if (!target) throw AppError.notFound('User not found');
  if (target.id === caller.id) throw firstMainAdminOnly('The first main Admin cannot be removed');
  if (!target.isSuperAdmin) throw AppError.conflict('This person is not a main Admin', 'NOT_MAIN_ADMIN');
  return { caller, target };
}

/**
 * Takes the main Admin right from `targetId`, with the caller's password. One
 * transaction, under both users rows (locked in id order, so two removals
 * never wait for each other): the right, their role in the workspace (an
 * invited person's), their sessions, API keys and AI connections, their link
 * to a firm with any open request, and the audit rows. A sign-in of theirs
 * that is under way is before it (and ended here) or refused
 * (issueSignInSession).
 */
export async function removeMainAdmin(
  targetId: string, password: string, by: { userId: string; tenantId: string },
): Promise<MainAdminList> {
  const find = (id: string) => db.query.users.findFirst({ where: eq(users.id, id) });
  const { caller, target } = await assertMayRemove(db, await find(by.userId), await find(targetId));
  await assertCurrentPassword(caller, password, 'user_main_admin_removal_failed', by.tenantId);

  const workspaceId = await requireWorkspaceTenantId();
  await db.transaction(async (tx) => {
    const rows = await tx.select().from(users).where(inArray(users.id, [caller.id, target.id])).orderBy(asc(users.id)).for('update');
    const now = await assertMayRemove(tx, rows.find((u) => u.id === caller.id), rows.find((u) => u.id === target.id));
    if (now.caller.passwordHash !== caller.passwordHash) throw wrongPassword();

    await tx.update(users).set({ isSuperAdmin: false, updatedAt: new Date() }).where(eq(users.id, target.id));
    await tx.update(userTenantAccess).set({ role: 'readonly' })
      .where(and(eq(userTenantAccess.userId, target.id), eq(userTenantAccess.tenantId, workspaceId)));
    const ended = await tx.delete(sessions).where(eq(sessions.userId, target.id)).returning({ id: sessions.id });
    const revoked = await tx.update(apiKeys).set({ isActive: false })
      .where(and(eq(apiKeys.userId, target.id), eq(apiKeys.isActive, true))).returning({ id: apiKeys.id });
    const link = await removePortalResetLink(tx, target.id);
    const aiConnectionsEnded = await revokeConnectionsOf(tx, target.id, caller);

    // For the companies of both: neither need belong to the other's.
    const companies = new Set([
      ...await auditTenantsForUser(caller.tenantId, caller.id, by.tenantId, tx),
      ...await auditTenantsForUser(target.tenantId, target.id, null, tx),
    ]);
    for (const t of companies) {
      const { userId, ...by } = await auditActorIn(t, caller, tx);
      if (link) {
        await auditLog(t, 'update', 'user_portal_reset_link', target.id, null,
          { linked: false, ...link, reason: 'main_admin_removed', ...by }, userId, tx);
      }
      await auditLog(t, 'update', 'user_super_admin', target.id, { isSuperAdmin: true },
        { isSuperAdmin: false, sessionsEnded: ended.length, keysRevoked: revoked.length, aiConnectionsEnded, ...by }, userId, tx);
    }
  });
  return listMainAdmins(caller.id);
}
