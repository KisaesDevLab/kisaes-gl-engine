// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// projects-v1 (ClientLedger U-35): project types, projects and every
// project_id (transaction headers, journal lines, template lines) travel in
// the tenant archives (backup and transfer kinds) with their ids remapped,
// and the tenant backup (backup.service) carries them with ids kept.
// The legacy .vmx export does not carry projects (U-35 deviation noted in
// UPSTREAM.md); its import must still succeed with no project ids.
// Runs in server mode against the test database.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-pj-rt-'));
process.env['BACKUP_DIR'] = path.join(TMP, 'backups');
process.env['CL_ARCHIVE_DIR'] = path.join(TMP, 'archives');
fs.mkdirSync(process.env['CL_ARCHIVE_DIR'], { recursive: true });

import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { accounts, companies } from '../../db/schema/index.js';
import * as authService from '../auth.service.js';
import * as ledger from '../ledger.service.js';
import { runExport, type ExportResult } from './export.service.js';
import { runImport } from './import.service.js';
import { buildPortabilityPlan, scopeSql, type PortabilityPlan } from './plan.js';

type ExportSvc = typeof import('../tenant-export.service.js');
type BackupSvc = typeof import('../backup.service.js');

const PASS = 'projects round trip passphrase 2026!';
const stamp = crypto.randomUUID().slice(0, 8);
let plan: PortabilityPlan;
const createdTenants: string[] = [];
const createdUsers: string[] = [];
let tenantId = '';
let callerId = '';
let projectId = '';
const archives: Record<'backup' | 'transfer', ExportResult | null> = { backup: null, transfer: null };

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.execute(sql.raw(text.replace(/\$(\d+)/g, (_m, n) => {
    const v = params[Number(n) - 1];
    if (v === null || v === undefined) return 'NULL';
    return `'${String(v).replace(/'/g, "''")}'`;
  })));
  return r.rows as T[];
}

/** The tenant's projects by name: type, customer, and where they are used. */
async function projectsByName(tid: string) {
  const projects = await q<{ name: string; type: string | null; customer: string; status: string }>(`
    SELECT p.name, t.name AS type, c.display_name AS customer, p.status FROM projects p
    JOIN contacts c ON c.id = p.customer_id LEFT JOIN project_types t ON t.id = p.project_type_id
    WHERE p.tenant_id = $1 ORDER BY p.name`, [tid]);
  const lines = await q<{ debit: string; credit: string; project: string | null }>(`
    SELECT jl.debit::numeric(18,2)::text AS debit, jl.credit::numeric(18,2)::text AS credit, p.name AS project
    FROM journal_lines jl LEFT JOIN projects p ON p.id = jl.project_id
    WHERE jl.tenant_id = $1 ORDER BY jl.debit, jl.credit`, [tid]);
  const headers = await q<{ project: string | null }>(`
    SELECT p.name AS project FROM transactions t JOIN projects p ON p.id = t.project_id WHERE t.tenant_id = $1`, [tid]);
  const stray = await q<{ n: number }>(`
    SELECT count(*)::int AS n FROM journal_lines jl WHERE jl.tenant_id = $1 AND jl.project_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = jl.project_id AND p.tenant_id = $1)`, [tid]);
  return { projects, lines: lines.map((l) => [l.debit, l.credit, l.project]), headers: headers.map((h) => h.project), stray: stray[0]!.n };
}

const EXPECTED = {
  projects: [{ name: 'Kitchen', type: 'Remodel', customer: `Acme ${stamp}`, status: 'in_progress' }],
  lines: [['0.00', '80.00', 'Kitchen'], ['80.00', '0.00', 'Kitchen']],
  headers: ['Kitchen'],
  stray: 0,
};

beforeAll(async () => {
  plan = await buildPortabilityPlan(db);
  const reg = await authService.register({
    email: `rtpj-${stamp}@example.test`, password: 'password123', displayName: 'Owner', companyName: `RTPJ ${stamp}`,
  });
  tenantId = reg.user.tenantId;
  createdTenants.push(tenantId);
  const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  const companyId = company!.id;
  callerId = crypto.randomUUID();
  await q(`INSERT INTO users (id, tenant_id, email, password_hash, display_name, role, is_super_admin, is_active)
           VALUES ($1, $2, $3, $4, 'Caller', 'owner', true, true)`,
  [callerId, tenantId, `rtpj-caller-${stamp}@example.test`, '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789']);
  createdUsers.push(callerId);

  const [customer] = await q<{ id: string }>(
    `INSERT INTO contacts (tenant_id, company_id, contact_type, display_name) VALUES ($1, $2, 'customer', $3) RETURNING id::text AS id`,
    [tenantId, companyId, `Acme ${stamp}`]);
  const [type] = await q<{ id: string }>(
    `INSERT INTO project_types (tenant_id, company_id, name) VALUES ($1, $2, 'Remodel') RETURNING id::text AS id`, [tenantId, companyId]);
  projectId = (await q<{ id: string }>(
    `INSERT INTO projects (tenant_id, company_id, customer_id, name, project_type_id) VALUES ($1, $2, $3, 'Kitchen', $4) RETURNING id::text AS id`,
    [tenantId, companyId, customer!.id, type!.id]))[0]!.id;
  const bank = (await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.detailType, 'bank')) }))!;
  const income = (await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'revenue')) }))!;
  await ledger.postTransaction(tenantId, {
    txnType: 'cash_sale', txnDate: '2026-06-14', contactId: customer!.id, total: '80.0000', projectId,
    lines: [
      { accountId: bank.id, debit: '80.0000', credit: '0' },
      { accountId: income.id, debit: '0', credit: '80.0000' },
    ],
  } as never, undefined, companyId);
  expect(await projectsByName(tenantId)).toEqual(EXPECTED);

  archives.backup = await runExport(tenantId, callerId, { passphrase: PASS, host: { app: 'ClientLedger', kind: 'backup' } });
  archives.transfer = await runExport(tenantId, callerId, { passphrase: PASS, host: { app: 'ClientLedger', kind: 'transfer' } });
}, 300_000);

afterAll(async () => {
  for (const id of createdTenants) {
    // Project references first (RESTRICT foreign keys), then the generic scoped delete.
    for (const t of ['journal_lines', 'transactions', 'template_transaction_lines']) {
      await q(`UPDATE ${t} SET project_id = NULL WHERE tenant_id = $1 AND project_id IS NOT NULL`, [id]).catch(() => undefined);
    }
    await q(`DELETE FROM projects WHERE tenant_id = $1`, [id]).catch(() => undefined);
    await q(`DELETE FROM project_types WHERE tenant_id = $1`, [id]).catch(() => undefined);
    for (const t of [...plan.scoped].reverse()) {
      const where = scopeSql(plan, t, 'a').replace('$1', `'${id}'::uuid`);
      await q(`DELETE FROM "${t}" a WHERE ${where}`).catch(() => undefined);
    }
    await q(`DELETE FROM tenant_archive_imports WHERE tenant_id = $1`, [id]).catch(() => undefined);
    await q(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = $1)`, [id]).catch(() => undefined);
    await q(`DELETE FROM user_tenant_access WHERE tenant_id = $1`, [id]).catch(() => undefined);
    await q(`DELETE FROM users WHERE tenant_id = $1`, [id]).catch(() => undefined);
  }
  for (const u of createdUsers) await q(`DELETE FROM users WHERE id = $1`, [u]).catch(() => undefined);
  for (const id of createdTenants) await q(`DELETE FROM tenants WHERE id = $1`, [id]).catch(() => undefined);
  fs.rmSync(TMP, { recursive: true, force: true });
  delete process.env['CL_ARCHIVE_DIR'];
});

describe('projects in every archive kind (projects-v1)', () => {
  for (const kind of ['backup', 'transfer'] as const) {
    it(`a ${kind} tenant archive carries projects, types and every project id`, async () => {
      const imported = await runImport({ filePath: archives[kind]!.path!, passphrase: PASS, callerUserId: callerId });
      createdTenants.push(imported.tenantId);
      expect(imported.verification).toMatchObject({ contentEqual: true });
      expect(await projectsByName(imported.tenantId)).toEqual(EXPECTED);
      const ids = await q<{ id: string }>(`SELECT id::text AS id FROM projects WHERE tenant_id = $1`, [imported.tenantId]);
      expect(ids.map((r) => r.id)).not.toContain(projectId);
    }, 600_000);
  }

  it('a legacy .vmx export still imports (without projects)', async () => {
    const svc: ExportSvc = await import('../tenant-export.service.js');
    const exp = await svc.exportTenant(tenantId, PASS, { includeAttachments: false });
    const buf = fs.readFileSync(path.join(process.env['BACKUP_DIR']!, tenantId, 'exports', exp.fileName));
    const result = await svc.importNewTenantFromFile(buf, PASS, `RTPJ new ${stamp}`, []);
    createdTenants.push(result.tenant_id);
    const got = await projectsByName(result.tenant_id);
    expect(got.stray).toBe(0);
    expect(got.lines.map((l) => l.slice(0, 2))).toEqual(EXPECTED.lines.map((l) => l.slice(0, 2)));
  }, 300_000);

  it('a tenant backup carries the projects with ids kept', async () => {
    const backup: BackupSvc = await import('../backup.service.js');
    const { decryptWithPassphrase } = await import('../portable-encryption.service.js');
    const made = await backup.createBackup(tenantId, PASS);
    const buf = fs.readFileSync(path.join(process.env['BACKUP_DIR']!, tenantId, made.fileName));
    const content = JSON.parse(decryptWithPassphrase(buf, PASS).toString('utf8')) as { tables: Record<string, Array<Record<string, unknown>>> };
    expect((content.tables['projects'] ?? []).map((r) => r['id'])).toEqual([projectId]);
    expect((content.tables['journal_lines'] ?? []).filter((r) => r['project_id'] === projectId)).toHaveLength(2);
    const validated = await backup.restoreFromBackup(tenantId, path.join(process.env['BACKUP_DIR']!, tenantId, made.fileName), PASS);
    expect(validated.validated).toBe(true);
  }, 300_000);
});
