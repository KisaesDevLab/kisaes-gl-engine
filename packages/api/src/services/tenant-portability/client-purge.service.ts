// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Delete client completely (super admin, server only).
 *
 * The admin counterpart of the safe delete (tenant-delete.service.ts), built
 * from its parts: the same plan and order, locks, fence, leftover scan, file
 * marker and sweep. It differs on purpose:
 *   - no archive is asked for (the operator is told to make one first);
 *   - firm data of the client (assignments, mappings, invites) goes too;
 *   - logins: whoever only had this client is deleted with everything keyed
 *     to the login. Firm staff, super admins and anyone with an access row
 *     elsewhere are kept, and moved when this client was their home;
 *   - Plaid: the bank login STAYS CONNECTED. Mappings go, plaid_items and
 *     plaid_accounts stay, itemRemove is never called. The sync cursor of an
 *     item no other client uses is cleared, so the client it is mapped to
 *     next can download the available history again;
 *   - portal logins (portal_identities) left with no contact go.
 *
 * Every decision about a login is made inside the transaction, under the
 * locks; the preview is information only.
 */

import { AppError } from '../../utils/errors.js';
import type { ClientDeletionLogin, ClientDeletionPreview, ClientDeletionResult } from '@kis-books/shared';
import { isDesktop } from '../../desktop/profile.js';
import { clearAccessCache } from '../access-cache.js';
import { getProviderForTenant } from '../storage/storage-provider.factory.js';
import { activeJobResources } from './jobs.js';
import { CHILD_TABLES, CROSS_TENANT_COLUMNS, getPortabilityPlan, type PortabilityPlan } from './plan.js';
import { applyArchiveSession, TENANT_LOCK_NAMESPACE, withArchiveConnection, xactLockTenantExclusive, type ArchiveClient } from './session.js';
import { jobsInFlightFor, liftFence, markTenantDeleted, raiseFence, tenantBusy } from './tenant-fence.js';
import {
  collectFiles, countOf, deleteIncomplete, deletePlanFor, deletesRunning, isLockFailure, removeFiles, removeMarker, removeStragglers,
  scopeOf, tenantDeleteLimits, tenantIdTables, tenantRowGone, writeMarker, type DeletePlan, type FileMarker,
} from './tenant-delete.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClientPurgeCaller {
  userId: string;
  /** The caller's session client (req.tenantId). */
  sessionTenantId: string;
}

/** Test hooks (an interrupted purge must change nothing). */
export const _purgeTestHooks: { beforeCommit?: () => void | Promise<void> } = {};

/**
 * Rows keyed to a login, in tables without a tenant_id. client-purge.test.ts
 * fails when a table with a user_id column and no tenant_id is in neither
 * this list nor LOGIN_TABLES_COVERED.
 */
export const LOGIN_TABLES: readonly string[] = [
  'password_reset_tokens', 'magic_links', 'tfa_codes', 'tfa_trusted_devices', 'passkeys',
  'auth_identities', 'auth_sessions_oidc', 'oauth_authorization_codes', 'oauth_tokens',
  'mcp_request_log', 'accountant_company_exclusions', 'tax_est_taxpayer_staff',
];

/** user_id tables without tenant_id that need no statement of their own, and why. */
export const LOGIN_TABLES_COVERED: Record<string, string> = {
  firm_users: 'a login with a firm_users row is never deleted',
  finding_events: 'goes with the client\'s findings; an event on another client\'s finding is that client\'s history',
};

/** Tenant tables whose rows for a deleted login go in EVERY client: live credentials and grants, never history. */
const LOGIN_TENANT_TABLES: readonly string[] = ['sessions', 'api_keys', 'user_permissions'];

interface LoginRow {
  id: string;
  email: string;
  display_name: string | null;
  is_active: boolean;
  is_super_admin: boolean;
  is_firm: boolean;
  is_home: boolean;
  new_home: string | null;
  new_home_name: string | null;
}

interface LoginPlan {
  remove: LoginRow[];
  move: LoginRow[];
  keep: LoginRow[];
  /** Firm staff or super admins homed here with no other client to move to. */
  stuck: LoginRow[];
}

/**
 * Everybody homed in the client or with an access row on it, sorted into what
 * happens to them. A login is deleted only when it is not a super admin, was
 * never firm staff and has no access row for any other client, on or off, and
 * no other home.
 */
async function planLogins(client: ArchiveClient, tenantId: string): Promise<LoginPlan> {
  const r = await client.query(`
    SELECT u.id::text AS id, u.email, u.display_name,
           COALESCE(u.is_active, true) AS is_active,
           COALESCE(u.is_super_admin, false) AS is_super_admin,
           EXISTS (SELECT 1 FROM firm_users f WHERE f.user_id = u.id) AS is_firm,
           u.tenant_id = $1 AS is_home,
           o.tenant_id::text AS new_home, o.name AS new_home_name
    FROM users u
    LEFT JOIN LATERAL (
      SELECT a.tenant_id, t.name FROM user_tenant_access a JOIN tenants t ON t.id = a.tenant_id
      WHERE a.user_id = u.id AND a.tenant_id <> $1
      ORDER BY (a.is_active IS TRUE) DESC, a.last_accessed_at DESC NULLS LAST, t.name, t.id
      LIMIT 1
    ) o ON true
    WHERE u.tenant_id = $1 OR EXISTS (SELECT 1 FROM user_tenant_access a WHERE a.user_id = u.id AND a.tenant_id = $1)
    ORDER BY u.email, u.id`, [tenantId]);
  const out: LoginPlan = { remove: [], move: [], keep: [], stuck: [] };
  for (const u of r.rows as LoginRow[]) {
    if (!u.is_home) out.keep.push(u);
    else if (u.new_home) out.move.push(u);
    else if (u.is_super_admin || u.is_firm) out.stuck.push(u);
    else out.remove.push(u);
  }
  return out;
}

interface PlaidPlanRow {
  id: string;
  institution_name: string | null;
  shared: boolean;
  syncing: boolean;
  accounts: Array<{ name: string | null; mask: string | null }>;
}

/**
 * The live bank logins connected to this client: through a mapping, or (when
 * nothing is mapped) through the activity log or the invite that made them.
 * `shared`: another client uses an account of the same login.
 * `syncing`: a sync claimed it and has not written its result (plaid-sync.service.ts).
 */
async function planPlaid(client: ArchiveClient, tenantId: string, lock: boolean): Promise<PlaidPlanRow[]> {
  const ids = (await client.query(`
    SELECT i.id::text AS id FROM plaid_items i
    WHERE i.removed_at IS NULL AND i.id IN (
      SELECT pa.plaid_item_id FROM plaid_account_mappings m JOIN plaid_accounts pa ON pa.id = m.plaid_account_id WHERE m.tenant_id = $1
      UNION SELECT plaid_item_id FROM plaid_item_activity WHERE tenant_id = $1 AND action = 'item_created'
      UNION SELECT connected_plaid_item_id FROM bank_connect_invites WHERE tenant_id = $1 AND connected_plaid_item_id IS NOT NULL
    ) ORDER BY i.id${lock ? ' FOR UPDATE OF i' : ''}`, [tenantId])).rows as Array<{ id: string }>;
  if (ids.length === 0) return [];
  const r = await client.query(`
    SELECT i.id::text AS id, i.institution_name,
      EXISTS (SELECT 1 FROM plaid_account_mappings m JOIN plaid_accounts pa ON pa.id = m.plaid_account_id
              WHERE pa.plaid_item_id = i.id AND m.tenant_id <> $1) AS shared,
      COALESCE(i.last_sync_at > now() - interval '2 minutes' AND i.updated_at < i.last_sync_at, false) AS syncing,
      COALESCE((SELECT json_agg(json_build_object('name', pa.name, 'mask', pa.mask) ORDER BY pa.name, pa.id)
                FROM plaid_accounts pa WHERE pa.plaid_item_id = i.id AND pa.is_active IS NOT FALSE
                  AND NOT EXISTS (SELECT 1 FROM plaid_account_mappings m WHERE m.plaid_account_id = pa.id AND m.tenant_id <> $1)), '[]'::json) AS accounts
    FROM plaid_items i WHERE i.id::text = ANY($2::text[]) ORDER BY i.institution_name NULLS LAST, i.id`, [tenantId, ids.map((x) => x.id)]);
  // An unmapped login that another client has since taken over is not this client's any more.
  return (r.rows as PlaidPlanRow[]).filter((x) => !x.shared || x.accounts.length > 0);
}

const label = (u: LoginRow) => (u.display_name ? `${u.display_name} (${u.email})` : u.email);

function stuckMessage(stuck: readonly LoginRow[]): string {
  return `Firm staff and administrators are never deleted, but this is the only client these people can open: ${stuck.map(label).join(', ')}. Give them access to another client first.`;
}

function assertTargetAllowed(tenantId: string, caller: ClientPurgeCaller): void {
  if (isDesktop()) throw AppError.conflict('Delete companies with the desktop app\'s Delete Company command, which takes a backup first.', 'USE_SAFE_DELETE');
  if (!UUID_RE.test(tenantId)) throw AppError.badRequest('Invalid tenant id format');
  if (caller.sessionTenantId.toLowerCase() === tenantId) {
    throw AppError.conflict('You have this client open. Switch to another client, then delete it.', 'SWITCH_TENANT_FIRST');
  }
}

const toLogin = (u: LoginRow): ClientDeletionLogin => ({
  id: u.id, email: u.email, displayName: u.display_name, isActive: u.is_active, movesTo: u.is_home ? u.new_home_name : null,
});

/** What "Delete client completely" would do right now. Changes nothing. */
export async function previewClientDeletion(tenantIdIn: string, caller: ClientPurgeCaller): Promise<ClientDeletionPreview> {
  const tenantId = tenantIdIn.toLowerCase();
  const blockers: ClientDeletionPreview['blockers'] = [];
  try {
    assertTargetAllowed(tenantId, caller);
  } catch (err) {
    if (!(err instanceof AppError) || err.code !== 'SWITCH_TENANT_FIRST') throw err;
    blockers.push({ code: err.code, message: err.message });
  }
  return withArchiveConnection(async (client) => {
    const t = (await client.query('SELECT name FROM tenants WHERE id = $1', [tenantId])).rows[0] as { name: string } | undefined;
    if (!t) throw AppError.notFound('Tenant not found');
    const n = (table: string) => countOf(client, `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    const logins = await planLogins(client, tenantId);
    const plaid = await planPlaid(client, tenantId, false);
    if (logins.stuck.length > 0) blockers.push({ code: 'STAFF_WITHOUT_OTHER_CLIENT', message: stuckMessage(logins.stuck) });
    return {
      tenantId,
      tenantName: t.name,
      counts: {
        companies: await n('companies'), transactions: await n('transactions'), contacts: await n('contacts'), attachments: await n('attachments'),
      },
      loginsDeleted: logins.remove.map(toLogin),
      loginsMoved: logins.move.map(toLogin),
      loginsKept: logins.keep.map(toLogin),
      bankLoginsKept: plaid.map((p) => ({ id: p.id, institutionName: p.institution_name, sharedWithAnotherClient: p.shared, accounts: p.accounts })),
      taxEstimatesDeleted: await countOf(client, 'SELECT count(*)::int AS n FROM tax_est_snapshots WHERE $1::uuid = ANY(tenant_ids)', [tenantId]),
      blockers,
    };
  });
}

/** Takes every lock of the purge in one transaction (left open), retrying a busy table as the safe delete does. */
async function beginLocked(client: ArchiveClient, plan: PortabilityPlan, tenantId: string): Promise<DeletePlan> {
  for (let attempt = 1; ; attempt++) {
    await client.query('BEGIN');
    await applyArchiveSession(client);
    await client.query("SET LOCAL mybooks.desktop = 'off'");
    await client.query("SET LOCAL mybooks.share_audit_retention = 'on'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [TENANT_LOCK_NAMESPACE, 'tenant-delete']);
    await xactLockTenantExclusive(client, tenantId);
    const companies = (await client.query('SELECT id::text AS id FROM companies WHERE tenant_id = $1', [tenantId])).rows as Array<{ id: string }>;
    for (const c of companies) {
      for (const k of [`import-batch:${c.id}`, `import-fence:${c.id}`]) {
        const got = (await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok', [k])).rows[0] as { ok: boolean };
        if (!got.ok) throw AppError.conflict('An import is running for this client. Try again when it has finished.', 'IMPORT_RUNNING');
      }
    }
    const dp = deletePlanFor(plan, await tenantIdTables(client));
    try {
      // `users` and `firm_users` too: nobody becomes staff, gets access or signs up here while logins are decided.
      const tables = [...new Set([...dp.lockTables, 'users', 'firm_users', 'plaid_accounts'])].sort();
      await client.query(`LOCK TABLE ${tables.map((t) => `"${t}"`).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
      return dp;
    } catch (err) {
      if (!isLockFailure(err)) throw err;
      await client.query('ROLLBACK');
      if (attempt >= tenantDeleteLimits.lockAttempts) throw err;
      await new Promise((r) => setTimeout(r, tenantDeleteLimits.lockRetryMs));
    }
  }
}

/** Deletes the logins and everything keyed to them. Their rows in this client are gone already. */
async function deleteLogins(client: ArchiveClient, plan: PortabilityPlan, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const p = [ids];
  const live = (t: string) => plan.live.tables.has(t);
  for (const t of [...LOGIN_TABLES, ...LOGIN_TENANT_TABLES]) {
    if (live(t)) await client.query(`DELETE FROM "${t}" WHERE user_id::text = ANY($1::text[])`, p);
  }
  await client.query('DELETE FROM share_session_participants WHERE viewer_user_id::text = ANY($1::text[])', p);
  await client.query('DELETE FROM share_sessions WHERE sharer_user_id::text = ANY($1::text[])', p);
  // Names and addresses kept beside the login on install-wide rows.
  await client.query(`UPDATE plaid_items SET created_by = NULL, created_by_name = NULL, created_by_email = NULL WHERE created_by::text = ANY($1::text[])`, p);
  await client.query(`UPDATE plaid_items SET removed_by = NULL, removed_by_name = NULL WHERE removed_by::text = ANY($1::text[])`, p);
  await client.query(`UPDATE plaid_item_activity SET performed_by = NULL, performed_by_name = NULL WHERE performed_by::text = ANY($1::text[])`, p);
  // Any other foreign key to users that does not clean up after itself (from the catalog, so a new one is covered).
  const fks = (await client.query(`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col, a.attnotnull AS required
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass AND c.confdeltype NOT IN ('c', 'n') ORDER BY 1, 2`)).rows as Array<{ tbl: string; col: string; required: boolean }>;
  for (const f of fks) {
    if (f.required) await client.query(`DELETE FROM ${f.tbl} WHERE "${f.col}"::text = ANY($1::text[])`, p);
    else await client.query(`UPDATE ${f.tbl} SET "${f.col}" = NULL WHERE "${f.col}"::text = ANY($1::text[])`, p);
  }
  const gone = (await client.query('DELETE FROM users WHERE id::text = ANY($1::text[])', p)).rowCount ?? 0;
  if (gone !== ids.length) throw deleteIncomplete('logins');
}

/** The client exists and the typed name is its name (case-sensitive, trimmed). Returns the name. */
async function assertName(client: ArchiveClient, tenantId: string, confirmName: string, lockRow: boolean): Promise<string> {
  const t = (await client.query(`SELECT name FROM tenants WHERE id = $1${lockRow ? ' FOR UPDATE' : ''}`, [tenantId])).rows[0] as { name: string } | undefined;
  if (!t) throw AppError.notFound('Tenant not found');
  if (confirmName.trim() === '' || confirmName.trim() !== t.name.trim()) {
    throw new AppError(422, 'The name typed does not match the client name.', 'CONFIRM_NAME_MISMATCH');
  }
  return t.name;
}

/** Which table refused, for the message and the log: names from the schema only, never a value. */
function refusedBy(err: unknown): { table?: string; constraint?: string } {
  const e = (err ?? {}) as { table?: unknown; constraint?: unknown };
  return {
    ...(typeof e.table === 'string' ? { table: e.table } : {}),
    ...(typeof e.constraint === 'string' ? { constraint: e.constraint } : {}),
  };
}

/** Deletes a client, its files and the logins that only had it. Keeps its bank logins connected. */
export async function purgeClient(tenantIdIn: string, confirmName: string, caller: ClientPurgeCaller): Promise<ClientDeletionResult> {
  const tenantId = tenantIdIn.toLowerCase();
  assertTargetAllowed(tenantId, caller);
  // The name first, before anything is fenced or locked; it is read again under the locks.
  await withArchiveConnection((c) => assertName(c, tenantId, confirmName, false));
  const plan = await getPortabilityPlan();
  // Resolved before the rows go: the storage settings of a deleted client can't be looked up afterwards.
  const provider = await getProviderForTenant(tenantId).catch(() => null);
  if (deletesRunning.has(tenantId)) throw tenantBusy();
  deletesRunning.add(tenantId);
  let marker = null as FileMarker | null;
  let result = null as ClientDeletionResult | null;
  let commitSent = false;
  try {
    await raiseFence(tenantId);
    try {
      await withArchiveConnection(async (client) => {
        try {
          const dp = await beginLocked(client, plan, tenantId);
          const t = { name: await assertName(client, tenantId, confirmName, true) };
          if (activeJobResources().has(tenantId) || jobsInFlightFor(tenantId) > 0) {
            throw AppError.conflict('A backup or background task of this client is running. Try again when it is done.', 'TENANT_BUSY');
          }
          if (await countOf(client, `SELECT count(*)::int AS n FROM import_batches WHERE tenant_id = $1 AND status IN ('committing', 'undoing')`, [tenantId]) > 0) {
            throw AppError.conflict('An import is running for this client. Try again when it has finished.', 'IMPORT_RUNNING');
          }
          const logins = await planLogins(client, tenantId);
          if (logins.stuck.length > 0) throw AppError.conflict(stuckMessage(logins.stuck), 'STAFF_WITHOUT_OTHER_CLIENT');
          const plaid = await planPlaid(client, tenantId, true);
          if (plaid.some((x) => x.syncing)) {
            throw AppError.conflict('Bank transactions are being downloaded for this client. Try again in two minutes.', 'TENANT_BUSY', { reason: 'bank-sync' });
          }
          marker = await collectFiles(client, plan, tenantId);
          const portalIds = ((await client.query(`
            SELECT identity_id::text AS id FROM portal_contacts WHERE tenant_id = $1 AND identity_id IS NOT NULL
            UNION SELECT identity_id::text FROM portal_contact_sessions WHERE tenant_id = $1 AND identity_id IS NOT NULL`, [tenantId])).rows as Array<{ id: string }>).map((x) => x.id);

          // Parents of the child tables, recorded for the leftover scan.
          await client.query('CREATE TEMP TABLE cl_purge_parents (tbl text NOT NULL, id text NOT NULL) ON COMMIT DROP');
          for (const parent of [...new Set(dp.childTables.map((c) => CHILD_TABLES[c]!.parent))].sort()) {
            await client.query(`INSERT INTO cl_purge_parents (tbl, id) SELECT $2, p."id"::text FROM "${parent}" p WHERE ${scopeOf(plan, parent, 'p')}`, [tenantId, parent]);
          }

          // Install-wide rows made from this client's data. Before the plan, which only blanks the source client.
          await client.query('DELETE FROM global_rule_submissions WHERE source_tenant_id = $1', [tenantId]);
          await client.query('DELETE FROM tax_est_dashboard_summaries WHERE $1::uuid = ANY(tenant_ids)', [tenantId]);
          // A saved estimate opens only for someone who can reach every client in it (estimate-snapshots.service.ts),
          // so keeping these would leave the client's figures where nobody can see or remove them.
          await client.query('DELETE FROM tax_est_snapshots WHERE $1::uuid = ANY(tenant_ids)', [tenantId]);

          let rowsDeleted = 0;
          for (const step of dp.steps) {
            if (step.kind === 'null-deferred') {
              await client.query(`UPDATE "${step.table}" a SET ${step.columns.map((c) => `"${c}" = NULL`).join(', ')} WHERE ${scopeOf(plan, step.table, 'a')}`, [tenantId]);
            } else {
              rowsDeleted += (await client.query(`DELETE FROM "${step.table}" a WHERE ${scopeOf(plan, step.table, 'a')}`, [tenantId])).rowCount ?? 0;
            }
          }
          for (const c of dp.crossTenant) {
            await client.query(c.action === 'set-null'
              ? `UPDATE "${c.table}" SET "${c.column}" = NULL WHERE "${c.column}" = $1`
              : `DELETE FROM "${c.table}" WHERE "${c.column}" = $1`, [tenantId]);
          }

          // Logins: move, take the access rows away, delete.
          for (const u of logins.move) {
            await client.query('UPDATE users SET tenant_id = $2, updated_at = now() WHERE id = $1', [u.id, u.new_home]);
          }
          await client.query('DELETE FROM user_tenant_access WHERE tenant_id = $1', [tenantId]);
          await deleteLogins(client, plan, logins.remove.map((u) => u.id));

          // Portal logins nobody uses any more (one address can be a contact of several clients).
          if (portalIds.length > 0) {
            await client.query(`DELETE FROM portal_identities i WHERE i.id::text = ANY($1::text[])
              AND NOT EXISTS (SELECT 1 FROM portal_contacts c WHERE c.identity_id = i.id OR lower(c.email) = lower(i.email))`, [portalIds]);
          }

          // Bank logins: still connected, unassigned. A shared one keeps its cursor: it is the other client's too.
          const resettable = plaid.filter((x) => !x.shared).map((x) => x.id);
          if (resettable.length > 0) {
            await client.query('UPDATE plaid_items SET sync_cursor = NULL, last_sync_at = NULL, updated_at = now() WHERE id::text = ANY($1::text[])', [resettable]);
          }

          if ((await client.query('DELETE FROM tenants WHERE id = $1', [tenantId])).rowCount !== 1) throw deleteIncomplete('tenant row');

          // Leftover scan, after the tenants row and its cascades.
          const left: string[] = [];
          for (const table of await tenantIdTables(client)) {
            if (CROSS_TENANT_COLUMNS[`${table}.tenant_id`] === 'keep') continue;
            if (await countOf(client, `SELECT count(*)::int AS n FROM "${table}" WHERE tenant_id = $1`, [tenantId]) > 0) left.push(table);
          }
          for (const c of dp.crossTenant) {
            if (await countOf(client, `SELECT count(*)::int AS n FROM "${c.table}" WHERE "${c.column}" = $1`, [tenantId]) > 0) left.push(`${c.table}.${c.column}`);
          }
          for (const child of dp.childTables) {
            const v = CHILD_TABLES[child]!;
            if (await countOf(client, `SELECT count(*)::int AS n FROM "${child}" c WHERE c."${v.column}"::text IN (SELECT id FROM cl_purge_parents WHERE tbl = $1)`, [v.parent]) > 0) left.push(child);
          }
          if (left.length > 0) throw deleteIncomplete('rows left', { tables: left.sort() });

          result = {
            tenantId, tenantName: t.name, rowsDeleted, filesPending: 0,
            loginsDeleted: logins.remove.length, loginsMoved: logins.move.length, bankLoginsKept: plaid.length,
          };
          // The one record that is kept: who deleted which client and when, in the deleter's own home client.
          // JSON as a string, like every auditLog() entry: the Audit Log screen parses that.
          const audited = await client.query(`
            INSERT INTO audit_log (tenant_id, user_id, action, entity_type, entity_id, before_data, after_data)
            SELECT u.tenant_id, u.id, 'delete', 'tenant', $2, to_jsonb($3::text), to_jsonb($4::text) FROM users u WHERE u.id = $1`, [
            caller.userId, tenantId, JSON.stringify({ id: tenantId, name: t.name }),
            JSON.stringify({ rowsDeleted, loginsDeleted: result.loginsDeleted, loginsMoved: result.loginsMoved, bankLoginsKept: result.bankLoginsKept }),
          ]);
          if (audited.rowCount !== 1) throw deleteIncomplete('audit');
          writeMarker(marker);
          await _purgeTestHooks.beforeCommit?.();
          commitSent = true;
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      });
    } catch (err) {
      // An error reported by COMMIT may come after it applied: the tenants row tells.
      const gone = commitSent ? await tenantRowGone(tenantId) : false;
      if (gone === null) {
        // Undecided: the fence and the marker stay; the hourly sweep finishes or undoes it.
        console.error(`[client-purge] tenant ${tenantId}: the commit could not be confirmed; the sweep will settle it`);
        throw new AppError(500, 'The delete could not be confirmed. Check the client list again in a few minutes.', 'DELETE_INCOMPLETE', { reason: 'commit-unknown' });
      }
      if (!gone) {
        if (marker) removeMarker(tenantId);
        liftFence(tenantId);
        if (isLockFailure(err)) throw AppError.conflict('Someone is saving work right now, so nothing was deleted. Try again in a moment.', 'TENANT_BUSY', { reason: 'locks' });
        if (err instanceof AppError) throw err;
        console.error(`[client-purge] tenant ${tenantId}: rolled back:`, err);
        const by = refusedBy(err);
        throw deleteIncomplete(by.table ? `refused by ${by.table}${by.constraint ? `, ${by.constraint}` : ''}` : 'unexpected', { ...by });
      }
    }

    // Committed. Nothing throws from here: what is left, the sweep finishes.
    markTenantDeleted(tenantId);
    clearAccessCache();
    await removeStragglers(tenantId).catch(() => undefined);
    const m = marker as FileMarker | null;
    const done = result as ClientDeletionResult | null;
    if (!done) throw deleteIncomplete('unexpected');
    done.filesPending = m ? await removeFiles(m, provider).catch(() => Math.max(1, m.keys.length + m.local.length + m.logos.length)) : 0;
    if (done.filesPending === 0) removeMarker(tenantId);
    console.log(`[client-purge] tenant ${tenantId} deleted: ${done.rowsDeleted} rows, ${done.loginsDeleted} logins deleted, ${done.bankLoginsKept} bank logins kept`);
    return done;
  } finally {
    deletesRunning.delete(tenantId);
  }
}
