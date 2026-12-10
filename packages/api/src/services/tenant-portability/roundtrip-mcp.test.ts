// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// mcp-backup-v1 (ClientLedger P37, Q-SECe): a company backup carries the AI
// connection settings, connections and Activity; never a key. A restore
// beside the company it came from (the desktop keeps the old one) gets
// connections of its own, every one needing Confirm again; in-flight changes
// are interrupted and open proposals are hashed over their new ids. A
// transfer file leaves the AI tables out.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { accounts, companies } from '../../db/schema/index.js';
import * as authService from '../auth.service.js';
import { confirmAgentConnection, listAgentConnections, mintAgentPrincipal } from '../agent-principal.service.js';
import { loadConnection, sha256Hex } from '../mcp-store.service.js';
import { seedApplying } from '../../routes/mcp.test-support.js';
import { DESKTOP_CAPABILITIES } from '../../desktop/capabilities.js';
import { ArchiveReader } from './archive-reader.js';
import { runExport, type ExportResult } from './export.service.js';
import { runImport } from './import.service.js';
import { tablePartName } from './format.js';
import { EXCLUDED_TENANT_ARCHIVE_TABLES, OMITTABLE_TABLES, buildPortabilityPlan, scopeSql, type PortabilityPlan } from './plan.js';

const PASS = 'mcp backup round trip passphrase 2026!';
const MCP_TABLES = ['mcp_settings', 'mcp_connections', 'mcp_actions', 'mcp_action_steps', 'mcp_action_reversals'];
const stamp = crypto.randomUUID().slice(0, 8);
let plan: PortabilityPlan;
let archiveRoot = '';
const createdTenants: string[] = [];
const createdUsers: string[] = [];
let tenantId = '';
let companyId = '';
let ownerId = '';
let callerId = '';
let agentId = '';
let goneId = '';
let expenseId = '';
let archive: ExportResult;

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.execute(sql.raw(text.replace(/\$(\d+)/g, (_m, n) => {
    const v = params[Number(n) - 1];
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return `'${String(v).replace(/'/g, "''")}'`;
  })));
  return r.rows as T[];
}

/** The Activity of a tenant, ids replaced by what they mean. */
async function activity(tid: string) {
  return q<{ summary: string; status: string; classes: string[]; review_forced: string | null; steps: number; reversals: number; own_connection: boolean }>(`
    SELECT a.summary, a.status, a.classes, a.review_forced,
      (SELECT count(*)::int FROM mcp_action_steps s WHERE s.action_id = a.id) AS steps,
      (SELECT count(*)::int FROM mcp_action_reversals r WHERE r.action_id = a.id) AS reversals,
      EXISTS (SELECT 1 FROM mcp_connections c WHERE c.id = a.connection_id AND c.tenant_id = a.tenant_id) AS own_connection
    FROM mcp_actions a WHERE a.tenant_id = $1 ORDER BY a.summary`, [tid]);
}

beforeAll(async () => {
  plan = await buildPortabilityPlan(db);
  archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-archives-mcp-'));
  process.env['CL_ARCHIVE_DIR'] = archiveRoot;
  const reg = await authService.register({
    email: `rtm-${stamp}@example.test`, password: 'password123', displayName: 'Owner', companyName: `RTM ${stamp}`,
  });
  tenantId = reg.user.tenantId;
  ownerId = reg.user.id;
  createdTenants.push(tenantId);
  callerId = crypto.randomUUID();
  await q(`INSERT INTO users (id, tenant_id, email, password_hash, display_name, role, is_super_admin, is_active)
           VALUES ($1, $2, $3, $4, 'Caller', 'owner', true, true)`,
  [callerId, tenantId, `rtm-caller-${stamp}@example.test`, '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789']);
  createdUsers.push(callerId);

  const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  companyId = company!.id;
  expenseId = (await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'expense')) }))!.id;

  const minted = await mintAgentPrincipal(tenantId, { name: 'Claude', companyId, role: 'bookkeeper' }, ownerId);
  agentId = minted.connection.id;
  createdUsers.push(agentId);
  // The owner's switches: MCP on, Create and Edit on, Require review off for Create.
  await q(`INSERT INTO mcp_settings (company_id, tenant_id, enabled, create_on, edit_on, review_create, updated_by)
           VALUES ($1, $2, true, true, true, false, $3)
           ON CONFLICT (company_id) DO UPDATE SET enabled = true, create_on = true, edit_on = true, review_create = false, updated_by = $3`,
  [companyId, tenantId, ownerId]);

  const at = { tenantId, companyId, connectionId: agentId };
  const rename = { method: 'PUT', path: `/api/v1/accounts/${expenseId}`, body: JSON.stringify({ name: 'Office costs', accountId: expenseId }) };
  const done = await seedApplying(db, at, [rename], { status: 'done', summary: 'A done rename' });
  await q(`INSERT INTO mcp_action_steps (action_id, tenant_id, step, entity_type, entity_ids) VALUES ($1, $2, 0, 'account', ARRAY[$3]::uuid[])`, [done, tenantId, expenseId]);
  await q(`INSERT INTO mcp_action_reversals (action_id, tenant_id, step, entity_id, kind, route, reversed_by)
           VALUES ($1, $2, 0, $3, 'undo', 'PUT /api/v1/accounts/{id}', $4)`, [done, tenantId, expenseId, ownerId]);
  await q(`UPDATE mcp_actions SET status = 'undone', accepted_by = $2 WHERE id = $1`, [done, ownerId]);
  await seedApplying(db, at, [rename], { status: 'waiting', summary: 'B waiting rename' });
  await seedApplying(db, at, [rename], { status: 'accepted', summary: 'C accepted rename' });
  await seedApplying(db, at, [rename], { status: 'rejected', summary: 'D rejected rename' });
  // A waiting row whose stored payload no longer matches its steps (security review: never re-hash it as is).
  const tampered = await seedApplying(db, at, [rename], { status: 'waiting', summary: 'E tampered waiting' });
  await q(`UPDATE mcp_actions SET payload = replace(payload, 'Office costs', 'Something else') WHERE id = $1`, [tampered]);
  await seedApplying(db, at, [rename], { status: 'undoing', summary: 'F undoing rename' });
  // A second connection removed while a change was applying.
  const gone = await mintAgentPrincipal(tenantId, { name: 'Gone', companyId, role: 'readonly' }, ownerId);
  goneId = gone.connection.id;
  createdUsers.push(goneId);
  await q(`UPDATE mcp_connections SET revoking_at = now() WHERE id = $1`, [goneId]);

  archive = await runExport(tenantId, callerId, { passphrase: PASS, host: { app: 'ClientLedger', kind: 'backup' } });
}, 180_000);

afterAll(async () => {
  for (const id of createdTenants) {
    for (const t of [...plan.scoped].reverse()) {
      const where = scopeSql(plan, t, 'a').replace('$1', `'${id}'::uuid`);
      await q(`DELETE FROM "${t}" a WHERE ${where}`).catch(() => undefined);
    }
    await q(`DELETE FROM tenant_archive_imports WHERE tenant_id = $1`, [id]).catch(() => undefined);
    await q(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = $1)`, [id]).catch(() => undefined);
    await q(`DELETE FROM api_keys WHERE user_id IN (SELECT user_id FROM user_tenant_access WHERE tenant_id = $1)`, [id]).catch(() => undefined);
    await q(`DELETE FROM user_permissions WHERE tenant_id = $1`, [id]).catch(() => undefined);
    await q(`DELETE FROM users WHERE user_type = 'agent' AND id IN (SELECT user_id FROM user_tenant_access WHERE tenant_id = $1)`, [id]).catch(() => undefined);
    await q(`DELETE FROM user_tenant_access WHERE tenant_id = $1`, [id]).catch(() => undefined);
    await q(`DELETE FROM users WHERE tenant_id = $1`, [id]).catch(() => undefined);
  }
  for (const u of createdUsers) {
    await q(`DELETE FROM api_keys WHERE user_id = $1`, [u]).catch(() => undefined);
    await q(`DELETE FROM user_tenant_access WHERE user_id = $1`, [u]).catch(() => undefined);
    await q(`DELETE FROM users WHERE id = $1`, [u]).catch(() => undefined);
  }
  for (const id of createdTenants) await q(`DELETE FROM tenants WHERE id = $1`, [id]).catch(() => undefined);
  fs.rmSync(archiveRoot, { recursive: true, force: true });
  delete process.env['CL_ARCHIVE_DIR'];
});

describe('AI connection setup in company backups (mcp-backup-v1, Q-SECe)', () => {
  it('classifies the AI tables as archived, omitted from transfers, and keeps API keys out', () => {
    expect(DESKTOP_CAPABILITIES).toContain('mcp-backup-v1');
    for (const t of MCP_TABLES) {
      expect(plan.byName.has(t), t).toBe(true);
      expect(EXCLUDED_TENANT_ARCHIVE_TABLES[t], t).toBeUndefined();
      expect(OMITTABLE_TABLES[t], t).toEqual({ option: 'transfer' });
    }
    expect(EXCLUDED_TENANT_ARCHIVE_TABLES['api_keys']?.category).toBe('secret');
  });

  it('the backup carries the settings and Activity but no key', async () => {
    const reader = await ArchiveReader.open(archive.path!, PASS);
    await reader.verifyAll();
    const counts = Object.fromEntries(reader.manifest.tables.filter((t) => MCP_TABLES.includes(t.name)).map((t) => [t.name, t.rows]));
    expect(counts).toEqual({ mcp_settings: 1, mcp_connections: 2, mcp_actions: 6, mcp_action_steps: 1, mcp_action_reversals: 1 });
    expect(reader.manifest.tables.some((t) => t.name === 'api_keys')).toBe(false);
    // Neither the raw key nor its hash is anywhere in the file's rows.
    const keyHash = (await q<{ key_hash: string }>(`SELECT key_hash FROM api_keys WHERE user_id = $1`, [agentId]))[0]!.key_hash;
    for (const t of reader.manifest.tables) {
      for await (const line of reader.lines(tablePartName(t.name))) expect(line.includes(keyHash), t.name).toBe(false);
    }
    // Nor a key prefix in the AI tables (the audit rows of a mint name it; that predates mcp-backup-v1).
    const prefixes = (await q<{ key_prefix: string }>(`SELECT key_prefix FROM api_keys WHERE user_id IN ($1, $2)`, [agentId, goneId])).map((r) => r.key_prefix);
    expect(prefixes).toHaveLength(2);
    for (const t of MCP_TABLES) {
      for await (const line of reader.lines(tablePartName(t))) for (const pre of prefixes) expect(line.includes(pre), t).toBe(false);
    }
  }, 120_000);

  it('a restore beside the original keeps settings and history; its connections need confirming and confirm on their own', async () => {
    const before = await activity(tenantId);
    const imported = await runImport({ filePath: archive.path!, passphrase: PASS, callerUserId: callerId });
    createdTenants.push(imported.tenantId);
    expect(imported.verification).toMatchObject({ contentEqual: true, trialBalanceEqual: true });
    const nt = imported.tenantId;
    const [newCompany] = await db.select().from(companies).where(eq(companies.tenantId, nt)).limit(1);

    // Settings as the owner left them (generation raised).
    const [settings] = await q<{ enabled: boolean; create_on: boolean; edit_on: boolean; review_create: boolean; generation: string }>(
      `SELECT enabled, create_on, edit_on, review_create, generation::text FROM mcp_settings WHERE tenant_id = $1`, [nt]);
    expect(settings).toMatchObject({ enabled: true, create_on: true, edit_on: true, review_create: false });
    const [oldGen] = await q<{ generation: string }>(`SELECT generation::text FROM mcp_settings WHERE tenant_id = $1`, [tenantId]);
    expect(BigInt(settings!.generation)).toBeGreaterThan(BigInt(oldGen!.generation));

    // History: every row, the accepted one interrupted.
    const after = await activity(nt);
    expect(after.map((r) => [r.summary, r.status])).toEqual([
      ['A done rename', 'undone'], ['B waiting rename', 'waiting'], ['C accepted rename', 'interrupted'], ['D rejected rename', 'rejected'],
      ['E tampered waiting', 'rejected'], ['F undoing rename', 'undo_partial'],
    ]);
    expect(after.map(({ status: _s, ...r }) => r)).toEqual(before.map(({ status: _s, ...r }) => r));

    // Its own connection, a new agent user, not the kept company's.
    const conns = await listAgentConnections(nt);
    expect(conns).toHaveLength(2);
    const conn = conns.find((c) => c.name === 'Claude')!;
    // The removal pending at backup time finished on restore: off, and no longer marked revoking.
    expect(conns.find((c) => c.name === 'Gone')).toMatchObject({ isActive: false, revoking: false, needsConfirm: true });
    const [mismatch] = await q<{ reason: string }>(`SELECT reason FROM mcp_actions WHERE tenant_id = $1 AND summary = 'E tampered waiting'`, [nt]);
    expect(mismatch!.reason).toMatch(/no longer matches/);
    const mismatchAudit = await q<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND entity_type = 'mcp_action'
      AND ((after_data #>> '{}')::jsonb ->> 'reason') = 'restore_mismatch'`, [nt]);
    expect(mismatchAudit[0]!.n).toBe(1);
    expect(conn.id).not.toBe(agentId);
    expect(conn).toMatchObject({ name: 'Claude', companyId: newCompany!.id, needsConfirm: true, keyPrefix: null, isActive: false, revoking: false });
    expect((await loadConnection(db, nt, conn.id))).toMatchObject({ needsConfirm: true });
    const [agentRow] = await q<{ user_type: string; email: string }>(`SELECT user_type, email FROM users WHERE id = $1`, [conn.id]);
    expect(agentRow!.user_type).toBe('agent');
    expect(agentRow!.email).toMatch(/^agent-[0-9a-f-]{36}@agents\.invalid$/);
    const audit = await q<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND entity_type = 'mcp_connection'
      AND entity_id = $2 AND ((after_data #>> '{}')::jsonb ->> 'reason') = 'restore'`, [nt, conn.id]);
    expect(audit[0]!.n).toBe(1);

    // Open proposals now name the restored account, and their hashes match what they hold.
    const newExpense = (await q<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = $1 AND name = (SELECT name FROM accounts WHERE id = $2)`, [nt, expenseId]))[0]!.id;
    const open = await q<{ steps: Array<{ body: string; bodySha256: string }>; payload: string; payload_sha256: string; account_ids: string[] }>(
      `SELECT steps, payload, payload_sha256, account_ids::text[] AS account_ids FROM mcp_actions WHERE tenant_id = $1 AND status IN ('waiting', 'interrupted')`, [nt]);
    expect(open).toHaveLength(2);
    for (const a of open) {
      expect(a.payload).toContain(newExpense);
      expect(a.payload).not.toContain(expenseId);
      expect(a.payload_sha256).toBe(sha256Hex(Buffer.from(a.payload, 'utf8')));
      expect(a.steps[0]!.body).toContain(newExpense);
      expect(a.steps[0]!.bodySha256).toBe(sha256Hex(Buffer.from(a.steps[0]!.body, 'utf8')));
      expect(a.account_ids).toContain(newExpense);
    }

    // Confirm again: a new key for the restored connection only; the kept company's connection is untouched.
    const keptBefore = await q<{ n: number }>(`SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1 AND is_active`, [agentId]);
    const confirmed = await confirmAgentConnection(nt, conn.id, callerId);
    expect(confirmed.apiKey).toMatch(/^sk_live_/);
    expect(confirmed.connection).toMatchObject({ id: conn.id, needsConfirm: false, isActive: true });
    expect(await q<{ n: number }>(`SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1 AND is_active`, [agentId])).toEqual(keptBefore);
    expect((await listAgentConnections(tenantId)).find((c) => c.id === agentId)).toMatchObject({ needsConfirm: false, isActive: true });
  }, 600_000);

  it('a transfer file leaves the AI tables out', async () => {
    const xfer = await runExport(tenantId, callerId, { passphrase: PASS, transfer: true, host: { app: 'ClientLedger', kind: 'transfer' } });
    const reader = await ArchiveReader.open(xfer.path!, PASS);
    await reader.verifyAll();
    for (const t of MCP_TABLES) {
      expect(reader.manifest.omitted ?? [], t).toContain(t);
      expect(reader.manifest.tables.find((m) => m.name === t)?.rows ?? 0, t).toBe(0);
    }
  }, 300_000);
});
