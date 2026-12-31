// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Safe company delete (U-05 E5b, tenant-delete-v1) in desktop mode: the
// happy path (backup, delete, every row and file of the company gone, other
// companies untouched, audited without names, the company refused after),
// every refusal, an interrupted purge (nothing changed), a crash after the
// commit (the sweep finishes the files), permissions, AI connections and LAN
// workstations refused.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Express, Request } from 'express';
import jwt from 'jsonwebtoken';
import { desktopToken } from '../desktop/session.test-support.js';

const TOKEN = 'tenantdelete_' + 't'.repeat(40);
let dataDir = '';
let app: Express;
let server: http.Server;
let port = 0;
let ownerJwt = '';
let workspaceId = '';
let ownerId = '';
let jwtSecret = '';
const extraUsers: string[] = [];
const stamp = crypto.randomUUID().slice(0, 8);
const PASS = 'tenant delete passphrase 2026';
const tenantsToClean: string[] = [];

type Db = typeof import('../db/index.js');
let dbm: Db;
type Del = typeof import('../services/tenant-portability/tenant-delete.service.js');
let del: Del;

async function call(method: string, p: string, body?: unknown, token = ownerJwt): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'x-cl-token': TOKEN, authorization: `Bearer ${token}` };
  let payload: string | undefined;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: payload });
  const ct = r.headers.get('content-type') ?? '';
  return { status: r.status, json: ct.includes('application/json') ? (await r.json()) as Record<string, unknown> : {} };
}

const codeOf = (r: { json: Record<string, unknown> }) => (r.json['error'] as { code?: string } | undefined)?.code;

async function waitJob(jobId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 2400; i++) {
    const r = await call('GET', `/api/v1/tenant-archives/jobs/${jobId}`);
    expect(r.status).toBe(200);
    if (r.json['status'] === 'succeeded' || r.json['status'] === 'failed') return r.json;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('job timeout');
}

async function q<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const { sql } = await import('drizzle-orm');
  const chunks = text.split(/\$(\d+)/);
  let query = sql.raw(chunks[0]!);
  for (let i = 1; i < chunks.length; i += 2) {
    query = sql`${query}${params[Number(chunks[i]) - 1]}${sql.raw(chunks[i + 1]!)}`;
  }
  return (await dbm.db.execute(query)).rows as T[];
}

function jwtFor(userId: string, tenantId: string, isSuperAdmin = true, role = 'owner'): Promise<string> {
  return desktopToken({ userId, tenantId, role, isSuperAdmin });
}

async function makeUser(role: 'admin' | 'owner', tenantId: string): Promise<string> {
  const [u] = await q<{ id: string }>(`INSERT INTO users (tenant_id, email, password_hash, display_name, role, is_super_admin)
    VALUES ($1, $2, 'x', 'Someone', 'admin', false) RETURNING id`, [workspaceId, `td-${role}-${crypto.randomUUID().slice(0, 6)}-${stamp}@example.test`]);
  extraUsers.push(u!.id);
  await q(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, $3)`, [u!.id, tenantId, role]);
  return u!.id;
}

/** Row counts of every table with tenant_id for one tenant (tables with rows only). */
async function tenantRowCounts(tenantId: string): Promise<Record<string, number>> {
  const { withArchiveConnection } = await import('../services/tenant-portability/session.js');
  return withArchiveConnection(async (c) => {
    const out: Record<string, number> = {};
    for (const t of await del.tenantIdTables(c)) {
      const n = Number(((await c.query(`SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id = $1`, [tenantId])).rows[0] as { n: number }).n);
      if (n > 0) out[t] = n;
    }
    return out;
  });
}

interface Company { id: string; name: string; companyId: string; attachmentFile: string }

/** A company with an entry, an attachment on disk, an import batch with external ids, a feed row and MCP settings. */
async function makeCompany(label: string): Promise<Company> {
  const name = `TD ${label} ${stamp}`;
  const created = await call('POST', '/api/v1/tenants', { name, businessType: 'default' });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const id = created.json['id'] as string;
  tenantsToClean.push(id);
  const [co] = await q<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1 LIMIT 1', [id]);
  const accts = await q<{ id: string }>('SELECT id FROM accounts WHERE tenant_id = $1 ORDER BY account_number LIMIT 2', [id]);
  const [txn] = await q<{ id: string }>(`INSERT INTO transactions (tenant_id, company_id, txn_type, txn_date, status, memo)
    VALUES ($1, $2, 'journal_entry', '2026-01-15', 'posted', 'td') RETURNING id`, [id, co!.id]);
  await q(`INSERT INTO journal_lines (tenant_id, company_id, transaction_id, account_id, debit, credit) VALUES
    ($1, $2, $3, $4, 987.6543, 0), ($1, $2, $3, $5, 0, 987.6543)`, [id, co!.id, txn!.id, accts[0]!.id, accts[1]!.id]);
  const uploads = process.env['UPLOAD_DIR']!;
  const attId = crypto.randomUUID();
  const key = `${id}/attachments/${attId}.bin`;
  const file = path.join(uploads, key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, crypto.randomBytes(321));
  await q(`INSERT INTO attachments (id, tenant_id, company_id, file_name, file_path, storage_key, file_size, attachable_type, attachable_id)
    VALUES ($1, $2, $3, 'a.bin', $4, $5, 321, 'transaction', $6)`, [attId, id, co!.id, `/uploads/${key}`, key, txn!.id]);
  const batchId = crypto.randomUUID();
  await q(`INSERT INTO import_batches (id, tenant_id, company_id, source_system, kind, status, created_by, committed_at, committed_by)
    VALUES ($1, $2, $3, 'quickbooks_desktop', 'qbd_sdk', 'committed', $4, now(), $4)`, [batchId, id, co!.id, ownerId]);
  await q(`INSERT INTO import_external_ids (tenant_id, company_id, source_system, source_scope, source_type, source_id, entity_kind, entity_id, import_batch_id)
    VALUES ($1, $2, 'quickbooks_desktop', 'qbw-td', 'Account', 'A1', 'account', $3, $4)`, [id, co!.id, accts[0]!.id, batchId]);
  await q(`INSERT INTO change_feed (tenant_id, company_id, kind, entity_id, op) VALUES ($1, $2, 'account', $3, 'upsert')`, [id, co!.id, accts[0]!.id]);
  await q(`INSERT INTO mcp_settings (company_id, tenant_id, generation) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING`, [co!.id, id]);
  return { id, name, companyId: co!.id, attachmentFile: file };
}

async function backup(tenantId: string): Promise<{ path: string; sha256: string; archiveId: string }> {
  const started = await call('POST', `/api/v1/tenants/${tenantId}/archives`, { passphrase: PASS });
  expect(started.status, JSON.stringify(started.json)).toBe(202);
  const job = await waitJob(started.json['jobId'] as string);
  expect(job['status'], JSON.stringify(job['error'])).toBe('succeeded');
  const result = job['result'] as Record<string, unknown>;
  expect(result['warnings'], 'a delete needs a backup without warnings').toEqual([]);
  const file = result['path'] as string;
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return { path: file, sha256, archiveId: result['archiveId'] as string };
}

function body(c: Company, b: { path: string; sha256: string }, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { confirmName: c.name, archive: { path: b.path, sha256: b.sha256 }, passphrase: PASS, ...over };
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-tenant-delete-'));
  process.env['CL_ARCHIVE_DIR'] = path.join(dataDir, 'archives');
  vi.resetModules();
  const profile = await import('../desktop/profile.js');
  profile.loadDesktopProfile({ CL_MODE: 'desktop', CL_TOKEN: TOKEN, CL_BIND: '127.0.0.1:0', CL_DATA_DIR: dataDir });
  ({ app } = await import('../app.js'));
  dbm = await import('../db/index.js');
  del = await import('../services/tenant-portability/tenant-delete.service.js');
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  const { setDesktopBoundAddress } = await import('../middleware/desktop-gate.js');
  setDesktopBoundAddress('127.0.0.1', port);
  const ws = await import('../desktop/workspace.js');
  ws._resetWorkspaceCacheForTests();
  const created = await ws.createWorkspaceWithOwner({ email: `td-owner-${stamp}@example.test`, displayName: 'Owner', password: 'owner password 1234' });
  workspaceId = created.workspaceTenantId;
  ownerId = created.userId;
  const { env } = await import('../config/env.js');
  jwtSecret = env.JWT_SECRET;
  ownerJwt = await jwtFor(ownerId, workspaceId);
}, 120_000);

afterEach(() => {
  for (const k of Object.keys(del?._deleteTestHooks ?? {})) delete (del._deleteTestHooks as unknown as Record<string, unknown>)[k];
});

afterAll(async () => {
  server?.closeAllConnections();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  const { sql } = await import('drizzle-orm');
  const { buildPortabilityPlan, scopeSql } = await import('../services/tenant-portability/plan.js');
  const plan = await buildPortabilityPlan(dbm.db);
  for (const id of tenantsToClean) {
    const exists = (await dbm.db.execute(sql`SELECT 1 FROM tenants WHERE id = ${id}`)).rows.length > 0;
    if (!exists) continue;
    for (const t of [...plan.scoped].reverse()) {
      const where = scopeSql(plan, t, 'a').replace('$1', `'${id}'::uuid`);
      await dbm.db.execute(sql.raw(`DELETE FROM "${t}" a WHERE ${where}`)).catch(() => undefined);
    }
    await dbm.db.execute(sql`DELETE FROM change_feed WHERE tenant_id = ${id}`).catch(() => undefined);
    await dbm.db.execute(sql`DELETE FROM user_tenant_access WHERE tenant_id = ${id}`);
    await dbm.db.execute(sql`DELETE FROM tenants WHERE id = ${id}`);
  }
  for (const u of [...extraUsers, ownerId]) {
    await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id = ${u}`);
    await dbm.db.execute(sql`DELETE FROM user_tenant_access WHERE user_id = ${u}`);
  }
  await dbm.db.execute(sql`DELETE FROM audit_log WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM user_tenant_access WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${workspaceId})`);
  await dbm.db.execute(sql`DELETE FROM users WHERE tenant_id = ${workspaceId}`);
  await dbm.db.execute(sql`DELETE FROM tenants WHERE id = ${workspaceId}`);
  const ws = await import('../desktop/workspace.js');
  ws._resetWorkspaceCacheForTests();
  (await import('../desktop/profile.js'))._resetDesktopProfileForTests();
  delete process.env['CL_ARCHIVE_DIR'];
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('safe company delete (tenant-delete-v1)', () => {
  let a: Company;
  let b: Company;
  let backupA: { path: string; sha256: string; archiveId: string };

  it('is advertised, host-only on a LAN and refused to AI connections', async () => {
    const info = await call('GET', '/api/v1/desktop/info');
    expect(info.json['capabilities']).toEqual(expect.arrayContaining(['tenant-delete-v1']));
    const rc = await import('../desktop/route-classes.js');
    expect(rc.lanClassOf('POST', '/api/v1/tenants/{id}/delete')).toBe('host');
    expect(rc.mcpAgentRuleOf('POST', '/api/v1/tenants/{id}/delete', { template: true })).toBeNull();
    expect(rc.mcpAgentClassification('POST', '/api/v1/tenants/{id}/delete').refused.length).toBeGreaterThan(0);
    const { assertTenantOwner } = await import('./tenants.routes.js');
    await expect(assertTenantOwner({ userId: ownerId, isSuperAdmin: true, principalKind: 'agent' } as unknown as Request, crypto.randomUUID()))
      .rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
  });

  it('refuses before anything is changed', async () => {
    a = await makeCompany('A');
    b = await makeCompany('B');
    backupA = await backup(a.id);
    const before = await tenantRowCounts(a.id);
    const url = `/api/v1/tenants/${a.id}/delete`;

    // The typed name (trimmed, case-sensitive).
    let r = await call('POST', url, body(a, backupA, { confirmName: a.name.toLowerCase() }));
    expect([r.status, codeOf(r)]).toEqual([422, 'CONFIRM_NAME_MISMATCH']);
    // A relative path, a wrong hash, a wrong passphrase.
    r = await call('POST', url, body(a, { path: 'relative.clbackup', sha256: backupA.sha256 }));
    expect(r.status).toBe(400);
    r = await call('POST', url, body(a, { path: backupA.path, sha256: '0'.repeat(64) }));
    expect([r.status, codeOf(r)]).toEqual([422, 'ARCHIVE_HASH_MISMATCH']);
    r = await call('POST', url, body(a, backupA, { passphrase: 'not the passphrase at all' }));
    expect([r.status, codeOf(r)]).toEqual([422, 'ARCHIVE_PASSPHRASE_INVALID']);
    // Another company's backup.
    r = await call('POST', `/api/v1/tenants/${b.id}/delete`, body(b, backupA));
    expect([r.status, codeOf(r)]).toEqual([409, 'ARCHIVE_NOT_ELIGIBLE']);
    // L1: a backup saved in the company's own folder (the delete would remove it with the company).
    const insideCopy = path.join(process.env['UPLOAD_DIR']!, a.id, 'backups', 'inside.clbackup');
    fs.mkdirSync(path.dirname(insideCopy), { recursive: true });
    fs.copyFileSync(backupA.path, insideCopy);
    try {
      r = await call('POST', url, body(a, { path: insideCopy, sha256: backupA.sha256 }));
      expect([r.status, codeOf(r)]).toEqual([409, 'ARCHIVE_NOT_ELIGIBLE']);
      expect((r.json['error'] as { details: { reasons: string[] } }).details.reasons).toEqual(['archive-in-company-folder']);
    } finally {
      fs.rmSync(path.dirname(insideCopy), { recursive: true, force: true });
    }
    // The workspace; the caller's own session company.
    r = await call('POST', `/api/v1/tenants/${workspaceId}/delete`, body(a, backupA));
    expect([r.status, codeOf(r)]).toEqual([409, 'WORKSPACE_TENANT']);
    r = await call('POST', url, body(a, backupA), await jwtFor(ownerId, a.id));
    expect([r.status, codeOf(r)]).toEqual([409, 'SWITCH_TENANT_FIRST']);
    // Permission: an admin of the company is not its owner; a stranger has no access.
    const admin = await makeUser('admin', a.id);
    r = await call('POST', url, body(a, backupA), await jwtFor(admin, workspaceId, false, 'admin'));
    expect([r.status, codeOf(r)]).toEqual([403, 'TENANT_OWNER_REQUIRED']);
    const stranger = await makeUser('owner', b.id);
    r = await call('POST', url, body(a, backupA), await jwtFor(stranger, workspaceId, false, 'owner'));
    expect([r.status, codeOf(r)]).toEqual([403, 'TENANT_OWNER_REQUIRED']);
    // A user homed in the company.
    const [homed] = await q<{ id: string }>(`INSERT INTO users (tenant_id, email, password_hash, display_name, role) VALUES ($1, $2, 'x', 'H', 'admin') RETURNING id`,
      [a.id, `td-homed-${stamp}@example.test`]);
    r = await call('POST', url, body(a, backupA));
    expect([r.status, codeOf(r)]).toEqual([409, 'USERS_HOMED_IN_TENANT']);
    await q('DELETE FROM users WHERE id = $1', [homed!.id]);
    // An import committing.
    await q(`UPDATE import_batches SET status = 'committing' WHERE tenant_id = $1`, [a.id]);
    r = await call('POST', url, body(a, backupA));
    expect([r.status, codeOf(r)]).toEqual([409, 'IMPORT_RUNNING']);
    await q(`UPDATE import_batches SET status = 'committed' WHERE tenant_id = $1`, [a.id]);
    // Another session's maintenance hold (the gate answers before the route).
    const chain = crypto.randomUUID();
    await q(`INSERT INTO sessions (user_id, refresh_token_hash, expires_at, chain_id) VALUES ($1, $2, now() + interval '1 hour', $3)`, [ownerId, crypto.randomUUID(), chain]);
    await q(`INSERT INTO desktop_maintenance (id, holder_session, holder_user) VALUES (1, $1, $2)`, [chain, ownerId]);
    const m = await import('../desktop/maintenance.js');
    m.forgetMaintenanceCache();
    try {
      r = await call('POST', url, body(a, backupA));
      expect([r.status, codeOf(r)]).toEqual([503, 'MAINTENANCE']);
    } finally {
      await q('DELETE FROM desktop_maintenance');
      await q('DELETE FROM sessions WHERE chain_id = $1', [chain]);
      m.forgetMaintenanceCache();
    }
    // The last company (the other companies hidden by a temporary tenants table in this transaction).
    const { withArchiveConnection } = await import('../services/tenant-portability/session.js');
    await withArchiveConnection(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('CREATE TEMP TABLE tenants ON COMMIT DROP AS SELECT * FROM public.tenants WHERE id = $1 OR is_workspace', [a.id]);
        await expect(del._checkTargetRules(c, a.id, a.name, false)).rejects.toMatchObject({ code: 'LAST_COMPANY' });
      } finally {
        await c.query('ROLLBACK');
      }
    });

    // Nothing changed (the access rows this test granted aside).
    const { user_tenant_access: _granted, sessions: _ownerThere, ...after } = await tenantRowCounts(a.id);
    const { user_tenant_access: _had, ...was } = before;
    expect(after).toEqual(was);
    expect(fs.existsSync(a.attachmentFile)).toBe(true);
    // Refusals are never audited in the company (that would make the backup stale).
  }, 300_000);

  it('refuses a stale backup, a partial one and a missing closing-date password', async () => {
    const url = `/api/v1/tenants/${a.id}/delete`;
    // A partial backup (no attachments).
    const started = await call('POST', `/api/v1/tenants/${a.id}/archives`, { passphrase: PASS, includeAttachments: false });
    const job = await waitJob(started.json['jobId'] as string);
    const partial = (job['result'] as Record<string, unknown>)['path'] as string;
    const partialSha = crypto.createHash('sha256').update(fs.readFileSync(partial)).digest('hex');
    let r = await call('POST', url, body(a, { path: partial, sha256: partialSha }));
    expect([r.status, codeOf(r)]).toEqual([409, 'ARCHIVE_NOT_ELIGIBLE']);
    expect((r.json['error'] as { details: { reasons: string[] } }).details.reasons).toContain('attachments-not-included');
    // A change after the backup.
    await q(`UPDATE accounts SET name = name || ' (changed)' WHERE id = (SELECT id FROM accounts WHERE tenant_id = $1 ORDER BY id LIMIT 1)`, [a.id]);
    r = await call('POST', url, body(a, backupA));
    expect([r.status, codeOf(r)]).toEqual([409, 'ARCHIVE_STALE']);
    expect((r.json['error'] as { details: { tables: string[] } }).details.tables).toContain('accounts');
    // A closing-date password.
    const { hashClosingPassword } = await import('../services/closing-password.service.js');
    await q('UPDATE companies SET closing_password_hash = $2, lock_date = $3 WHERE id = $1', [a.companyId, await hashClosingPassword('closing pass 1'), '2025-12-31']);
    backupA = await backup(a.id);
    r = await call('POST', url, body(a, backupA));
    expect([r.status, codeOf(r)]).toEqual([403, 'CLOSING_PASSWORD_REQUIRED']);
    r = await call('POST', url, body(a, backupA, { closingPassword: 'wrong password' }));
    expect([r.status, codeOf(r)]).toEqual([403, 'CLOSING_PASSWORD_INVALID']);
    const failed = await q<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND entity_type = 'closing_password_failed' AND entity_id = $2`, [workspaceId, a.id]);
    expect(failed[0]!.n).toBe(1);
  }, 300_000);

  it('H1: ten wrong closing-date passwords lock the user out (429); other refusals never count', async () => {
    const url = `/api/v1/tenants/${a.id}/delete`;
    const guesser = await makeUser('owner', a.id);
    const tok = await jwtFor(guesser, workspaceId, false, 'owner');
    for (let i = 0; i < 12; i++) {
      const r = await call('POST', url, body(a, backupA, { confirmName: 'not the name', closingPassword: 'whatever it is' }), tok);
      expect([r.status, codeOf(r)]).toEqual([422, 'CONFIRM_NAME_MISMATCH']);
    }
    for (let i = 0; i < 10; i++) {
      const r = await call('POST', url, body(a, backupA, { closingPassword: `guess number ${i}` }), tok);
      expect([r.status, codeOf(r)]).toEqual([403, 'CLOSING_PASSWORD_INVALID']);
    }
    // The eleventh is refused before the password is tried, the right one included.
    const limited = await call('POST', url, body(a, backupA, { closingPassword: 'closing pass 1' }), tok);
    expect([limited.status, codeOf(limited)]).toEqual([429, 'CLOSING_PASSWORD_RATE_LIMIT']);
    expect((await q('SELECT 1 FROM tenants WHERE id = $1', [a.id])).length).toBe(1);
  }, 300_000);

  it('deletes the company, all of its rows and files, and nothing else', async () => {
    const otherBefore = await tenantRowCounts(b.id);
    const usersBefore = (await q<{ n: number }>('SELECT count(*)::int AS n FROM users'))[0]!.n;
    const r = await call('POST', `/api/v1/tenants/${a.id}/delete`, body(a, backupA, { closingPassword: 'closing pass 1', confirmName: ` ${a.name} ` }));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ tenantId: a.id, archiveId: backupA.archiveId, archiveSha256: backupA.sha256, filesPending: 0 });
    expect(typeof r.json['deletedAt']).toBe('string');
    const rows = r.json['deletedRows'] as Record<string, number>;
    expect(rows['journal_lines']).toBe(2);
    expect(rows['attachments']).toBe(1);
    expect(rows['import_external_ids']).toBe(1);
    expect(rows['import_batches']).toBe(1);

    // Gone: the tenant, every tenant_id row, the files; the backup stays.
    expect((await q('SELECT 1 FROM tenants WHERE id = $1', [a.id])).length).toBe(0);
    expect(await tenantRowCounts(a.id)).toEqual({});
    expect((await q('SELECT 1 FROM change_feed WHERE tenant_id = $1', [a.id])).length).toBe(0);
    expect(fs.existsSync(a.attachmentFile)).toBe(false);
    expect(fs.existsSync(path.join(process.env['UPLOAD_DIR']!, a.id))).toBe(false);
    expect(fs.existsSync(path.join(process.env['UPLOAD_DIR']!, '.tenant-deletes', `${a.id}.json`))).toBe(false);
    expect(fs.existsSync(backupA.path)).toBe(true);
    // Untouched: the other company, every user.
    expect(await tenantRowCounts(b.id)).toEqual(otherBefore);
    expect(fs.existsSync(b.attachmentFile)).toBe(true);
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM users'))[0]!.n).toBe(usersBefore);

    // Audited in the workspace with ids and counts only.
    const audit = await q<{ after_data: unknown; user_id: string }>(`SELECT after_data, user_id FROM audit_log WHERE tenant_id = $1 AND entity_type = 'tenant_delete' AND entity_id = $2`, [workspaceId, a.id]);
    expect(audit.length).toBe(1);
    const text = typeof audit[0]!.after_data === 'string' ? audit[0]!.after_data as string : JSON.stringify(audit[0]!.after_data);
    expect(text).not.toContain(a.name);
    expect(text).not.toContain('987.6543');
    expect(JSON.parse(text)).toMatchObject({ tenantId: a.id, archiveId: backupA.archiveId });
    expect(audit[0]!.user_id).toBe(ownerId);

    // A session left in the deleted company is refused; it can still switch away.
    const left = await jwtFor(ownerId, a.id);
    const after = await call('GET', '/api/v1/accounts', undefined, left);
    expect([after.status, codeOf(after)]).toEqual([409, 'TENANT_DELETED']);
    const again = await call('POST', `/api/v1/tenants/${a.id}/delete`, body(a, backupA));
    expect(again.status).toBeGreaterThanOrEqual(400);
    const companies = await call('GET', '/api/v1/tenants');
    expect((companies.json as unknown as Array<{ id: string }>).some((t) => t.id === a.id)).toBe(false);

    // L5: after a restart (the in-memory sets gone) the token is still refused: the deleted set is kept on disk,
    // and the boot sweep keeps the id (its row is gone).
    const fence = await import('../services/tenant-portability/tenant-fence.js');
    fence._simulateRestartForTests();
    await del.sweepTenantDeleteMarkers();
    const restarted = await call('GET', '/api/v1/accounts', undefined, left);
    expect([restarted.status, codeOf(restarted)]).toEqual([409, 'TENANT_DELETED']);
    const switched = await call('POST', '/api/v1/auth/switch-tenant', { tenantId: a.id }, left);
    expect(switched.status).toBeGreaterThanOrEqual(400);
  }, 300_000);

  it('an interrupted purge changes nothing, and the delete then succeeds under a shuffled order', async () => {
    const c = await makeCompany('C');
    const bk = await backup(c.id);
    const before = await tenantRowCounts(c.id);
    del._deleteTestHooks.afterStep = (_step, index) => {
      if (index === 5) throw new Error('power cut');
    };
    let r = await call('POST', `/api/v1/tenants/${c.id}/delete`, body(c, bk));
    expect([r.status, codeOf(r)]).toEqual([500, 'DELETE_INCOMPLETE']);
    expect(await tenantRowCounts(c.id)).toEqual(before);
    expect(fs.existsSync(c.attachmentFile)).toBe(true);
    expect(fs.existsSync(path.join(process.env['UPLOAD_DIR']!, '.tenant-deletes', `${c.id}.json`))).toBe(false);
    // The fence was lifted: the company is usable again.
    const open = await call('GET', '/api/v1/accounts', undefined, await jwtFor(ownerId, c.id));
    expect(open.status).toBe(200);

    delete del._deleteTestHooks.afterStep;
    del._deleteTestHooks.shuffleTies = (ready) => ready.reverse();
    del._deleteTestHooks.trace = [];
    r = await call('POST', `/api/v1/tenants/${c.id}/delete`, body(c, bk));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    // The completeness scan ran after DELETE FROM tenants (MT18).
    expect(del._deleteTestHooks.trace).toEqual(['locked', 'purged', 'tenant-deleted', 'verified']);
    expect(await tenantRowCounts(c.id)).toEqual({});
    expect((await q('SELECT 1 FROM gl_version_stamps WHERE tenant_id = $1', [c.id])).length).toBe(0);
  }, 300_000);

  it('a crash after the commit leaves a marker the sweep finishes', async () => {
    const d = await makeCompany('D');
    const bk = await backup(d.id);
    del._deleteTestHooks.afterCommit = () => {
      throw new Error('crash after commit');
    };
    // M1: the company is gone, so the delete reports it (the files are pending for the sweep), never a 500.
    const r = await call('POST', `/api/v1/tenants/${d.id}/delete`, body(d, bk));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json['filesPending'] as number).toBeGreaterThan(0);
    expect((await q('SELECT 1 FROM tenants WHERE id = $1', [d.id])).length).toBe(0);
    const marker = path.join(process.env['UPLOAD_DIR']!, '.tenant-deletes', `${d.id}.json`);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.existsSync(d.attachmentFile)).toBe(true);
    // A marker of a company that still exists (a rolled-back delete) is only dropped.
    const kept = path.join(process.env['UPLOAD_DIR']!, '.tenant-deletes', `${b.id}.json`);
    fs.writeFileSync(kept, JSON.stringify({ tenantId: b.id, keys: [path.relative(process.env['UPLOAD_DIR']!, b.attachmentFile).split(path.sep).join('/')], local: [], logos: [] }));
    delete del._deleteTestHooks.afterCommit;
    expect(await del.sweepTenantDeleteMarkers()).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(d.attachmentFile)).toBe(false);
    expect(fs.existsSync(kept)).toBe(false);
    expect(fs.existsSync(b.attachmentFile)).toBe(true);
  }, 300_000);

  it('never removes a file outside the deleted company\'s own folders, whatever its rows say', async () => {
    const uploads = process.env['UPLOAD_DIR']!;
    const bRel = path.relative(uploads, b.attachmentFile).split(path.sep).join('/');
    expect(del.isOwnedUploadPath(bRel, b.id)).toBe(true);
    const dead = crypto.randomUUID();
    expect(del.isOwnedUploadPath(bRel, dead)).toBe(false);
    expect(del.isOwnedUploadPath(`${dead}/../${bRel}`, dead)).toBe(false);
    expect(del.isOwnedUploadPath(`signatures/${dead}/x.enc`, dead)).toBe(true);
    expect(del.isOwnedUploadPath(`attachments/${dead}/x.bin`, dead)).toBe(true);
    // A marker of a deleted company whose rows named another company's file.
    const marker = path.join(uploads, '.tenant-deletes', `${dead}.json`);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ tenantId: dead, keys: [bRel], local: [bRel, `../${bRel}`], logos: [] }));
    await del.sweepTenantDeleteMarkers();
    expect(fs.existsSync(b.attachmentFile)).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('L4: never follows a symlink or junction out of the company\'s folders (L3: legacy folders go)', async () => {
    const uploads = process.env['UPLOAD_DIR']!;
    const dead = crypto.randomUUID();
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const out1 = path.join(dataDir, `outside-1-${dead}`);
    const out2 = path.join(dataDir, `outside-2-${dead}`);
    fs.mkdirSync(out1, { recursive: true });
    fs.mkdirSync(out2, { recursive: true });
    fs.writeFileSync(path.join(out1, 'a.txt'), 'keep');
    fs.writeFileSync(path.join(out2, 'b.txt'), 'keep');
    // A link inside the company folder, and a row key that goes through it.
    fs.mkdirSync(path.join(uploads, dead), { recursive: true });
    fs.symlinkSync(out1, path.join(uploads, dead, 'linked'), linkType);
    // The company's signatures folder is itself a link.
    fs.mkdirSync(path.join(uploads, 'signatures'), { recursive: true });
    fs.symlinkSync(out2, path.join(uploads, 'signatures', dead), linkType);
    // L3: a legacy <domain>/<id>/ folder.
    const legacy = path.join(uploads, 'receipts', dead);
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'r.bin'), 'x');
    const marker = path.join(uploads, '.tenant-deletes', `${dead}.json`);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ tenantId: dead, keys: [`${dead}/linked/a.txt`], local: [`signatures/${dead}/b.txt`], logos: [] }));
    await del.sweepTenantDeleteMarkers();
    // The files the links pointed at are untouched; the links and the company's folders are gone.
    expect(fs.readFileSync(path.join(out1, 'a.txt'), 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(out2, 'b.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(uploads, dead))).toBe(false);
    expect(() => fs.lstatSync(path.join(uploads, 'signatures', dead))).toThrow();
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('L4: a file symlink in the company folder is removed as a link, its target kept', async (ctx) => {
    const uploads = process.env['UPLOAD_DIR']!;
    const dead = crypto.randomUUID();
    const target = path.join(dataDir, `outside-file-${dead}.txt`);
    fs.writeFileSync(target, 'keep');
    const link = path.join(uploads, dead, 'evil.bin');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try {
      fs.symlinkSync(target, link, 'file');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        console.warn('skipped: this Windows account can not create file symlinks (needs Developer Mode or admin); the junction cases cover links');
        fs.rmSync(path.dirname(link), { recursive: true, force: true });
        ctx.skip();
        return;
      }
      throw err;
    }
    const marker = path.join(uploads, '.tenant-deletes', `${dead}.json`);
    fs.writeFileSync(marker, JSON.stringify({ tenantId: dead, keys: [], local: [`${dead}/evil.bin`], logos: [] }));
    await del.sweepTenantDeleteMarkers();
    expect(fs.readFileSync(target, 'utf8')).toBe('keep');
    expect(() => fs.lstatSync(link)).toThrow();
    expect(fs.existsSync(path.join(uploads, dead))).toBe(false);
  });

  it('M1: an error reported by COMMIT after it applied is a finished delete, not "nothing changed"', async () => {
    const f = await makeCompany('F');
    const bk = await backup(f.id);
    del._deleteTestHooks.afterCommitStatement = () => {
      throw new Error('connection reset after commit');
    };
    const r = await call('POST', `/api/v1/tenants/${f.id}/delete`, body(f, bk));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ tenantId: f.id, filesPending: 0 });
    expect((await q('SELECT 1 FROM tenants WHERE id = $1', [f.id])).length).toBe(0);
    expect(await tenantRowCounts(f.id)).toEqual({});
    expect(fs.existsSync(f.attachmentFile)).toBe(false);
    expect(fs.existsSync(path.join(process.env['UPLOAD_DIR']!, '.tenant-deletes', `${f.id}.json`))).toBe(false);
    const left = await call('GET', '/api/v1/accounts', undefined, await jwtFor(ownerId, f.id));
    expect([left.status, codeOf(left)]).toEqual([409, 'TENANT_DELETED']);
  }, 300_000);

  it('M2: a running background job blocks the delete, or is waited for when it finishes', async () => {
    const g = await makeCompany('G');
    const bk = await backup(g.id);
    const url = `/api/v1/tenants/${g.id}/delete`;
    const fence = await import('../services/tenant-portability/tenant-fence.js');
    const before = await tenantRowCounts(g.id);
    let release: () => void = () => undefined;
    try {
      // A job that outlasts the drain window: 409 TENANT_BUSY {reason: 'jobs-running'}, nothing changed.
      fence.tenantFenceLimits.drainMs = 200;
      let job = fence.runTenantJob(g.id, () => new Promise<void>((res) => { release = res; }));
      let r = await call('POST', url, body(g, bk));
      expect([r.status, codeOf(r)]).toEqual([409, 'TENANT_BUSY']);
      expect((r.json['error'] as { details: { reason: string } }).details.reason).toBe('jobs-running');
      expect(await tenantRowCounts(g.id)).toEqual(before);
      release();
      await job;

      // A job that ends while the fence waits: the delete goes ahead after it, and new jobs are refused meanwhile.
      fence.tenantFenceLimits.drainMs = 60_000;
      job = fence.runTenantJob(g.id, () => new Promise<void>((res) => { release = res; }));
      const pending = call('POST', url, body(g, bk));
      for (let i = 0; i < 2400 && !fence.isTenantFenced(g.id); i++) await new Promise((res) => setTimeout(res, 25));
      expect(fence.isTenantFenced(g.id)).toBe(true);
      await expect(fence.runTenantJob(g.id, async () => undefined)).rejects.toMatchObject({ code: 'TENANT_BUSY' });
      expect((await q('SELECT 1 FROM tenants WHERE id = $1', [g.id])).length).toBe(1);
      release();
      await job;
      r = await pending;
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(await tenantRowCounts(g.id)).toEqual({});
    } finally {
      release();
      fence.tenantFenceLimits.drainMs = 5_000;
    }
  }, 300_000);

  it('M2: on a desktop a report-pack job resolves its company from the run and goes through the fence', async () => {
    const { JOB_HANDLERS } = await import('../queue/handlers.js');
    const fence = await import('../services/tenant-portability/tenant-fence.js');
    // An unknown run: the lookup finds no company and the service skips it, as before.
    await expect(JOB_HANDLERS['report-pack']({ runId: crypto.randomUUID() } as never, {} as never)).resolves.toBeUndefined();
    // A run of a company being deleted fails the attempt (the lookup ran: TENANT_BUSY comes from the run's company).
    const runTenant = b.id;
    const [pack] = await q<{ id: string }>(`INSERT INTO report_packs (tenant_id, company_id, name, created_by) VALUES ($1, (SELECT id FROM companies WHERE tenant_id = $1 LIMIT 1), 'td pack', $2) RETURNING id`, [runTenant, ownerId]);
    const [run] = await q<{ id: string }>(`INSERT INTO report_pack_runs (pack_id, tenant_id, company_id) VALUES ($1, $2, (SELECT id FROM companies WHERE tenant_id = $2 LIMIT 1)) RETURNING id`, [pack!.id, runTenant]);
    try {
      await fence.raiseFence(runTenant);
      await expect(JOB_HANDLERS['report-pack']({ runId: run!.id } as never, {} as never)).rejects.toMatchObject({ code: 'TENANT_BUSY' });
    } finally {
      fence.liftFence(runTenant);
      await q('DELETE FROM report_pack_runs WHERE id = $1', [run!.id]);
      await q('DELETE FROM report_packs WHERE id = $1', [pack!.id]);
    }
  });

  it('M3: a busy table gives TENANT_BUSY at once instead of waiting on the lock', async () => {
    const h = await makeCompany('H');
    const bk = await backup(h.id);
    const url = `/api/v1/tenants/${h.id}/delete`;
    const before = await tenantRowCounts(h.id);
    const { withArchiveConnection } = await import('../services/tenant-portability/session.js');
    // Another company's writer holds a row lock mode on a table the delete locks.
    let release: () => void = () => undefined;
    const hold = new Promise<void>((res) => { release = res; });
    let lockedNow: () => void = () => undefined;
    const locked = new Promise<void>((res) => { lockedNow = res; });
    const holder = withArchiveConnection(async (c) => {
      await c.query('BEGIN');
      await c.query('LOCK TABLE accounts IN ROW EXCLUSIVE MODE');
      lockedNow();
      await hold;
      await c.query('ROLLBACK');
    });
    await locked;
    const limits = { ...del.tenantDeleteLimits };
    del.tenantDeleteLimits.lockAttempts = 3;
    del.tenantDeleteLimits.lockRetryMs = 50;
    const attempts: number[] = [];
    del._deleteTestHooks.beforeLockAttempt = () => { attempts.push(Date.now()); };
    try {
      const r = await call('POST', url, body(h, bk));
      const done = Date.now();
      expect([r.status, codeOf(r)]).toEqual([409, 'TENANT_BUSY']);
      expect((r.json['error'] as { details: { reason: string } }).details.reason).toBe('locks');
      expect(attempts.length).toBe(3);
      // lock_timeout is 5 s: a waiting lock would take that long per attempt.
      expect(done - attempts[0]!).toBeLessThan(2_000);
      expect(await tenantRowCounts(h.id)).toEqual(before);
    } finally {
      release();
      await holder;
      Object.assign(del.tenantDeleteLimits, limits);
    }
    // The fence was lifted; with the table free the delete succeeds.
    const ok = await call('POST', url, body(h, bk));
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  }, 300_000);

  it('the session holding maintenance may delete (Discard runs under the restore hold)', async () => {
    const e = await makeCompany('E');
    const bk = await backup(e.id);
    const chain = crypto.randomUUID();
    await q(`INSERT INTO sessions (user_id, refresh_token_hash, expires_at, chain_id) VALUES ($1, $2, now() + interval '1 hour', $3)`, [ownerId, crypto.randomUUID(), chain]);
    await q(`INSERT INTO desktop_maintenance (id, holder_session, holder_user) VALUES (1, $1, $2)`, [chain, ownerId]);
    const m = await import('../desktop/maintenance.js');
    m.forgetMaintenanceCache();
    try {
      const holder = jwt.sign({ userId: ownerId, tenantId: workspaceId, role: 'owner', isSuperAdmin: true, sid: chain }, jwtSecret, { expiresIn: '30m' });
      const r = await call('POST', `/api/v1/tenants/${e.id}/delete`, body(e, bk), holder);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(await tenantRowCounts(e.id)).toEqual({});
    } finally {
      await q('DELETE FROM desktop_maintenance');
      await q('DELETE FROM sessions WHERE chain_id = $1', [chain]);
      m.forgetMaintenanceCache();
    }
  }, 300_000);
});
