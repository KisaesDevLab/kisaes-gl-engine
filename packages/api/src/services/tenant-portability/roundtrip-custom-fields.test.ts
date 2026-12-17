// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// custom-fields-v1 (ClientLedger U-338): custom field definitions and every
// value (contacts, items and journal lines, keyed by custom_fields ids) travel
// in every archive kind, with the definition ids remapped on import:
// - tenant archives (backup and transfer kinds): the id map rewrites the keys
//   of the custom_values jsonb; the import verifies;
// - the legacy .vmx tenant export, imported as a new tenant and merged into an
//   existing one (a field of the same record kind, name and kind is reused);
// - the tenant backup (backup.service): every tenant table, ids kept.
// Runs in server mode against the test database.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-cf-rt-'));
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

// Loaded inside the tests so BACKUP_DIR above is in effect when they read it at module load.
type ExportSvc = typeof import('../tenant-export.service.js');
type BackupSvc = typeof import('../backup.service.js');

const PASS = 'custom fields round trip passphrase 2026!';
const stamp = crypto.randomUUID().slice(0, 8);
let plan: PortabilityPlan;
const createdTenants: string[] = [];
const createdUsers: string[] = [];
let tenantId = '';
let callerId = '';
let txnId = '';
const f = { lot: '', crew: '', region: '', serial: '' };
const archives: Record<'backup' | 'transfer', ExportResult | null> = { backup: null, transfer: null };

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.execute(sql.raw(text.replace(/\$(\d+)/g, (_m, n) => {
    const v = params[Number(n) - 1];
    if (v === null || v === undefined) return 'NULL';
    return `'${String(v).replace(/'/g, "''")}'`;
  })));
  return r.rows as T[];
}

async function register(prefix: string): Promise<{ tenantId: string; companyId: string }> {
  const reg = await authService.register({
    email: `${prefix}-${stamp}@example.test`, password: 'password123', displayName: 'Owner', companyName: `${prefix.toUpperCase()} ${stamp}`,
  });
  createdTenants.push(reg.user.tenantId);
  const [company] = await db.select().from(companies).where(eq(companies.tenantId, reg.user.tenantId)).limit(1);
  return { tenantId: reg.user.tenantId, companyId: company!.id };
}

/** The tenant's values by field name: contacts and items by name, lines by account and amount. */
async function valuesByName(tid: string) {
  const fields = await q<{ id: string; name: string; applies_to: string; is_archived: boolean }>(
    `SELECT id::text AS id, name, applies_to, is_archived FROM custom_fields WHERE tenant_id = $1`, [tid]);
  const name = new Map(fields.map((x) => [x.id, x.name]));
  const named = (cv: Record<string, unknown> | null) => {
    if (!cv) return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(cv)) out[name.get(k) ?? `unknown:${k}`] = v;
    return out;
  };
  const contacts = await q<{ display_name: string; custom_values: Record<string, unknown> | null }>(
    `SELECT display_name, custom_values FROM contacts WHERE tenant_id = $1 AND custom_values IS NOT NULL`, [tid]);
  const items = await q<{ name: string; custom_values: Record<string, unknown> | null }>(
    `SELECT name, custom_values FROM items WHERE tenant_id = $1 AND custom_values IS NOT NULL`, [tid]);
  const lines = await q<{ debit: string; credit: string; custom_values: Record<string, unknown> | null }>(
    `SELECT debit::numeric(18,2)::text AS debit, credit::numeric(18,2)::text AS credit, custom_values FROM journal_lines
     WHERE tenant_id = $1 AND custom_values IS NOT NULL ORDER BY debit, credit`, [tid]);
  return {
    fields: fields.map((x) => `${x.applies_to}:${x.name}`).sort(),
    contacts: Object.fromEntries(contacts.map((r) => [r.display_name, named(r.custom_values)])),
    items: Object.fromEntries(items.map((r) => [r.name, named(r.custom_values)])),
    lines: lines.map((r) => [r.debit, r.credit, named(r.custom_values)]),
  };
}

const EXPECTED = {
  fields: ['customer:Region', 'item:Serial', 'line:Crew', 'line:Lot'],
  contacts: { [`Acme ${stamp}`]: { Region: 'East' } },
  items: { [`Mower ${stamp}`]: { Serial: 'SN-1' } },
  lines: [['0.00', '25.00', { Crew: 'B' }], ['25.00', '0.00', { Lot: 'L-7', Crew: 'A' }]],
};

beforeAll(async () => {
  plan = await buildPortabilityPlan(db);
  const src = await register('rtcf');
  tenantId = src.tenantId;
  const companyId = src.companyId;
  callerId = crypto.randomUUID();
  await q(`INSERT INTO users (id, tenant_id, email, password_hash, display_name, role, is_super_admin, is_active)
           VALUES ($1, $2, $3, $4, 'Caller', 'owner', true, true)`,
  [callerId, tenantId, `rtcf-caller-${stamp}@example.test`, '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789']);
  createdUsers.push(callerId);

  const mk = async (appliesTo: string, name: string, kind: string) => (await q<{ id: string }>(
    `INSERT INTO custom_fields (tenant_id, company_id, applies_to, name, kind) VALUES ($1, $2, $3, $4, $5) RETURNING id::text AS id`,
    [tenantId, companyId, appliesTo, name, kind]))[0]!.id;
  f.lot = await mk('line', 'Lot', 'text');
  f.crew = await mk('line', 'Crew', 'text');
  f.region = await mk('customer', 'Region', 'text');
  f.serial = await mk('item', 'Serial', 'text');

  await q(`INSERT INTO contacts (tenant_id, company_id, contact_type, display_name, custom_values) VALUES ($1, $2, 'customer', $3, $4::jsonb)`,
    [tenantId, companyId, `Acme ${stamp}`, JSON.stringify({ [f.region]: 'East' })]);
  const income = (await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'revenue')) }))!;
  await q(`INSERT INTO items (tenant_id, company_id, name, item_type, unit_price, income_account_id, custom_values) VALUES ($1, $2, $3, 'service', '0', $4, $5::jsonb)`,
    [tenantId, companyId, `Mower ${stamp}`, income.id, JSON.stringify({ [f.serial]: 'SN-1' })]);
  const bank = (await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.detailType, 'bank')) }))!;
  const expense = (await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'expense')) }))!;
  // Two keys in one map: remapped keys re-sort in jsonb.
  txnId = (await ledger.postTransaction(tenantId, {
    txnType: 'journal_entry', txnDate: '2026-06-14',
    lines: [
      { accountId: expense.id, debit: '25.0000', credit: '0', customValues: { [f.lot]: 'L-7', [f.crew]: 'A' } },
      { accountId: bank.id, debit: '0', credit: '25.0000', customValues: { [f.crew]: 'B' } },
    ],
  }, undefined, companyId)).id;
  expect(await valuesByName(tenantId)).toEqual(EXPECTED);

  archives.backup = await runExport(tenantId, callerId, { passphrase: PASS, host: { app: 'ClientLedger', kind: 'backup' } });
  archives.transfer = await runExport(tenantId, callerId, { passphrase: PASS, host: { app: 'ClientLedger', kind: 'transfer' } });
}, 300_000);

afterAll(async () => {
  for (const id of createdTenants) {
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

/** No value key names a field outside the tenant. */
async function keysResolve(tid: string) {
  const stray = await q<{ n: number }>(`
    SELECT count(*)::int AS n FROM (
      SELECT jsonb_object_keys(custom_values) AS k FROM contacts WHERE tenant_id = $1 AND custom_values IS NOT NULL
      UNION ALL SELECT jsonb_object_keys(custom_values) FROM items WHERE tenant_id = $1 AND custom_values IS NOT NULL
      UNION ALL SELECT jsonb_object_keys(custom_values) FROM journal_lines WHERE tenant_id = $1 AND custom_values IS NOT NULL
    ) v WHERE NOT EXISTS (SELECT 1 FROM custom_fields cf WHERE cf.tenant_id = $1 AND cf.id::text = v.k)`, [tid]);
  return stray[0]!.n;
}

describe('custom fields in every archive kind (custom-fields-v1)', () => {
  for (const kind of ['backup', 'transfer'] as const) {
    it(`a ${kind} tenant archive remaps definition ids in every value map`, async () => {
      const imported = await runImport({ filePath: archives[kind]!.path!, passphrase: PASS, callerUserId: callerId });
      createdTenants.push(imported.tenantId);
      expect(imported.verification).toMatchObject({ contentEqual: true });
      expect(await valuesByName(imported.tenantId)).toEqual(EXPECTED);
      expect(await keysResolve(imported.tenantId)).toBe(0);
      const ids = await q<{ id: string }>(`SELECT id::text AS id FROM custom_fields WHERE tenant_id = $1`, [imported.tenantId]);
      for (const old of Object.values(f)) expect(ids.map((r) => r.id)).not.toContain(old);
    }, 600_000);
  }

  it('a legacy .vmx export imports as a new tenant with fields and values', async () => {
    const svc: ExportSvc = await import('../tenant-export.service.js');
    const exp = await svc.exportTenant(tenantId, PASS, { includeAttachments: false });
    const buf = fs.readFileSync(path.join(process.env['BACKUP_DIR']!, tenantId, 'exports', exp.fileName));
    const result = await svc.importNewTenantFromFile(buf, PASS, `RTCF new ${stamp}`, []);
    createdTenants.push(result.tenant_id);
    const got = await valuesByName(result.tenant_id);
    expect(got.fields).toEqual(EXPECTED.fields);
    expect(got.contacts).toEqual(EXPECTED.contacts);
    expect(got.items).toEqual(EXPECTED.items);
    expect(got.lines).toEqual(EXPECTED.lines);
    expect(await keysResolve(result.tenant_id)).toBe(0);
  }, 300_000);

  it('a legacy .vmx export merges into a tenant, reusing a field of the same kind and name', async () => {
    const svc: ExportSvc = await import('../tenant-export.service.js');
    const exp = await svc.exportTenant(tenantId, PASS, { includeAttachments: false });
    const buf = fs.readFileSync(path.join(process.env['BACKUP_DIR']!, tenantId, 'exports', exp.fileName));
    const target = await register('rtcfm');
    const [own] = await q<{ id: string }>(
      `INSERT INTO custom_fields (tenant_id, company_id, applies_to, name, kind) VALUES ($1, $2, 'line', 'LOT', 'text') RETURNING id::text AS id`,
      [target.tenantId, target.companyId]);
    await svc.importMergeFromFile(buf, PASS, target.tenantId);
    const got = await valuesByName(target.tenantId);
    // "LOT" was reused (no second Lot field); the others came in.
    expect(got.fields).toEqual(['customer:Region', 'item:Serial', 'line:Crew', 'line:LOT']);
    expect(got.contacts).toEqual(EXPECTED.contacts);
    expect(got.items).toEqual(EXPECTED.items);
    expect(got.lines).toEqual([['0.00', '25.00', { Crew: 'B' }], ['25.00', '0.00', { LOT: 'L-7', Crew: 'A' }]]);
    const lot = await q<{ n: number }>(`SELECT count(*)::int AS n FROM journal_lines WHERE tenant_id = $1 AND custom_values ? $2`, [target.tenantId, own!.id]);
    expect(lot[0]!.n).toBe(1);
    expect(await keysResolve(target.tenantId)).toBe(0);
  }, 300_000);

  it('a tenant backup carries the definitions and every value map', async () => {
    const backup: BackupSvc = await import('../backup.service.js');
    const { decryptWithPassphrase } = await import('../portable-encryption.service.js');
    const made = await backup.createBackup(tenantId, PASS);
    const buf = fs.readFileSync(path.join(process.env['BACKUP_DIR']!, tenantId, made.fileName));
    const content = JSON.parse(decryptWithPassphrase(buf, PASS).toString('utf8')) as { tables: Record<string, Array<Record<string, unknown>>> };
    expect(content.tables['custom_fields']!.map((r) => r['id']).sort()).toEqual(Object.values(f).sort());
    expect(content.tables['contacts']!.some((r) => JSON.stringify(r['custom_values']) === JSON.stringify({ [f.region]: 'East' }))).toBe(true);
    expect(content.tables['items']!.some((r) => JSON.stringify(r['custom_values']) === JSON.stringify({ [f.serial]: 'SN-1' }))).toBe(true);
    const lineMaps = content.tables['journal_lines']!.filter((r) => r['transaction_id'] === txnId).map((r) => r['custom_values']);
    expect(lineMaps).toEqual(expect.arrayContaining([{ [f.lot]: 'L-7', [f.crew]: 'A' }, { [f.crew]: 'B' }]));
    const validated = await backup.restoreFromBackup(tenantId, path.join(process.env['BACKUP_DIR']!, tenantId, made.fileName), PASS);
    expect(validated.validated).toBe(true);
  }, 300_000);
});
