// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Delete client completely (client-purge.service.ts) in server mode.
//
// The client is filled from the live schema: one linked row in every table
// that holds client data, every foreign key set, and a marker in every text
// column. After the delete the whole database is searched for the marker and
// for every id of the client and of the deleted login, so a new table or
// column that keeps a trace fails here without anyone listing it.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { users } from '../../db/schema/index.js';
import { encrypt } from '../../utils/encryption.js';
import { enableTenant } from '../admin.service.js';
import { refresh, resolveSignInContext } from '../auth.service.js';
import { getEffectivePermissions, getEffectivePermissionsForUser } from '../permission.service.js';
import { assignAccountToCompany } from '../plaid-mapping.service.js';
import { syncItem } from '../plaid-sync.service.js';
import { LOGIN_TABLES, LOGIN_TABLES_COVERED, _purgeTestHooks, previewClientDeletion, purgeClient, purgeLimits } from './client-purge.service.js';
import { CHILD_TABLES, CROSS_TENANT_COLUMNS, getPortabilityPlan, type PortabilityPlan } from './plan.js';
import { acquireSharedTenantLock, releaseSharedTenantLock, withArchiveConnection, type ArchiveClient } from './session.js';
import { deletePlanFor, sweepTenantDeleteMarkers, tenantIdTables } from './tenant-delete.service.js';
import { isTenantFenced, runTenantJob } from './tenant-fence.js';

const plaidMocks = vi.hoisted(() => ({ removeItem: vi.fn(), syncTransactions: vi.fn() }));
vi.mock('../plaid-client.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../plaid-client.service.js')>();
  return {
    ...actual,
    removeItem: (...a: unknown[]) => plaidMocks.removeItem(...a),
    syncTransactions: (...a: unknown[]) => plaidMocks.syncTransactions(...a),
  };
});

/** Stands in for a client's Dropbox: which files it holds, and whether it answers. */
const cloud = vi.hoisted(() => ({ files: new Set<string>(), up: true, failDeletes: false }));
vi.mock('../storage/dropbox.provider.js', () => ({
  DropboxProvider: class {
    readonly name = 'dropbox';
    readonly requiresOAuth = true;
    async checkHealth() { return cloud.up ? { status: 'healthy' } : { status: 'error', error: 'expired' }; }
    async delete(key: string) {
      if (!cloud.up || cloud.failDeletes) throw new Error('Dropbox API error: 503');
      cloud.files.delete(key);
    }
  },
}));

const run = crypto.randomUUID().slice(0, 6);
const uuid = () => crypto.randomUUID();
let plan: PortabilityPlan;
let uploadDir = '';
let oldUploadDir: string | undefined;
let adminId = '';
let adminTenant = '';
const madeTenants: string[] = [];
const madeUsers: string[] = [];
const madeItems: string[] = [];

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return withArchiveConnection(async (c) => (await c.query(text, params)).rows as T[]);
}

async function makeTenant(name: string): Promise<string> {
  const id = uuid();
  await q('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $3)', [id, name, `cp-${id}`]);
  madeTenants.push(id);
  return id;
}

interface UserOpts { superAdmin?: boolean; active?: boolean; access?: Array<[tenantId: string, role: string, active: boolean]> }
async function makeUser(home: string, label: string, o: UserOpts = {}): Promise<{ id: string; email: string }> {
  const id = uuid();
  const email = `${label}-${run}-${id.slice(0, 6)}@example.test`;
  await q(`INSERT INTO users (id, tenant_id, email, password_hash, display_name, role, is_active, is_super_admin) VALUES ($1, $2, $3, 'x', $4, 'owner', $5, $6)`,
    [id, home, email, label, o.active ?? true, o.superAdmin ?? false]);
  madeUsers.push(id);
  for (const [t, role, active] of o.access ?? [[home, 'owner', true]]) {
    await q('INSERT INTO user_tenant_access (user_id, tenant_id, role, is_active) VALUES ($1, $2, $3, $4)', [id, t, role, active]);
  }
  return { id, email };
}

async function makeFirmStaff(userId: string): Promise<string> {
  const firmId = uuid();
  await q('INSERT INTO firms (id, name, slug) VALUES ($1, $2, $3)', [firmId, `Firm ${firmId}`, `f-${firmId}`]);
  await q(`INSERT INTO firm_users (firm_id, user_id, firm_role) VALUES ($1, $2, 'firm_staff')`, [firmId, userId]);
  return firmId;
}

/** A bank login with one account per entry, each mapped to the given client (null: unassigned). */
async function makeItem(mapped: Array<string | null>, by: string): Promise<{ id: string; accounts: string[]; plaidAccountIds: string[] }> {
  const id = uuid();
  await q(`INSERT INTO plaid_items (id, plaid_item_id, access_token_encrypted, institution_name, sync_cursor, item_status, created_by, created_by_name, created_by_email)
    VALUES ($1, $2, $3, 'Test Bank', 'cursor-far-ahead', 'active', $4, 'Creator', 'creator@example.test')`, [id, `item-${id}`, encrypt('token'), by]);
  madeItems.push(id);
  const accounts: string[] = [];
  const plaidAccountIds: string[] = [];
  for (const t of mapped) {
    const a = uuid();
    accounts.push(a);
    plaidAccountIds.push(`acct-${a}`);
    await q(`INSERT INTO plaid_accounts (id, plaid_item_id, plaid_account_id, account_type, name, mask) VALUES ($1, $2, $3, 'depository', 'Checking', '0000')`, [a, id, `acct-${a}`]);
    if (t) await q('INSERT INTO plaid_account_mappings (plaid_account_id, tenant_id, mapped_account_id, mapped_by) VALUES ($1, $2, $3, $4)', [a, t, uuid(), by]);
  }
  return { id, accounts, plaidAccountIds };
}

const caller = () => ({ userId: adminId, sessionTenantId: adminTenant });
const codeOf = (p: Promise<unknown>) => p.then(() => 'no error', (e: { code?: string }) => e.code);

// ── Filling a client from the schema ─────────────────────────────

interface Col { name: string; type: string; required: boolean; hasDefault: boolean; generated: boolean; maxLen: number | null }

/** Values the generator can't guess: rules that span columns, formats and keys that are not ids. */
function overridesFor(ids: Map<string, string>, checkKey: string): Record<string, Record<string, unknown>> {
  const year = { tax_year: 2026 };
  return {
    account_tax_assignments: { firm_code_id: null },
    bill_captures: { source: 'staff', uploaded_by_user_id: ids.get('users') },
    check_params_overrides: { check_key: checkKey },
    check_suppressions: { check_key: checkKey },
    conditional_rules: { scope: 'tenant_user', owner_user_id: ids.get('users'), owner_firm_id: null },
    document_drafts: { content_sha256: 'a'.repeat(64) },
    findings: { check_key: checkKey },
    firm_tax_codes: { firm_id: null },
    fs_cash_flow_overrides: { account_id: ids.get('accounts'), grouping_id: null },
    sales_tax_items: { kind: 'item', rate: 0.05 },
    tax_est_account_treatments: { treatment: null, non_recurring: true, payment_jurisdiction: null, payment_taxpayer_id: null, payment_person_id: null },
    tax_est_account_treatment_splits: { pct: 50, amount: null, tax_year: null },
    tax_est_adjustments: { gl_linked: true, company_id: ids.get('companies'), account_id: ids.get('accounts'), start_month: 1, end_month: 12 },
    tax_est_entity_year_inputs: year,
    tax_est_dashboard_summaries: { ...year, tenant_ids: `{${ids.get('tenants')}}` },
    tax_est_scenarios: year,
    tax_est_snapshots: { ...year, tenant_ids: `{${ids.get('tenants')}}`, reason: 'finalize', payload_bytes: 1 },
    tax_est_payments: { ...year, source: 'manual', jurisdiction: 'federal', payment_date: '2026-06-15', amount: 5 },
    tax_est_sch_ai_snapshots: { ...year, figures: '{}', period_index: 0 },
    template_transaction_lines: { account_id: ids.get('accounts') },
  };
}

/** Rows of the firm the client's rows point at. They are not the client's, so they carry no marker. */
const FIRM_TABLES = ['firms', 'tax_est_taxpayers', 'tax_est_persons', 'tax_est_scenarios'];

/** Install-wide tables that can hold a client's data without a tenant_id column. */
const SHARED_TABLES = ['global_rule_submissions', 'tax_est_snapshots', 'tax_est_dashboard_summaries', 'tax_est_taxpayer_contacts'];

/** One row per client table, parents first, every foreign key between them set. Returns the tables filled and the ones refused. */
async function fillClient(tenantId: string, userId: string, marker: string): Promise<{ filled: string[]; refused: Record<string, string> }> {
  return withArchiveConnection(async (c) => {
    const dp = deletePlanFor(plan, await tenantIdTables(c));
    // The delete order reversed is parents first.
    const order = dp.steps.filter((s) => s.kind === 'delete').map((s) => s.table).reverse();
    const extra = [...LOGIN_TABLES, ...SHARED_TABLES].filter((t) => !order.includes(t));
    const ids = new Map<string, string>([['tenants', tenantId], ['users', userId]]);
    const checks = new Map<string, string[]>();
    for (const r of (await c.query(`SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace`)).rows as Array<{ t: string; d: string }>) {
      checks.set(r.t, [...(checks.get(r.t) ?? []), r.d]);
    }
    const cols = new Map<string, Col[]>();
    for (const r of (await c.query(`SELECT table_name AS t, column_name AS name, udt_name AS type, is_nullable = 'NO' AS required, column_default IS NOT NULL OR is_identity = 'YES' AS "hasDefault",
      is_generated = 'ALWAYS' AS generated, character_maximum_length AS "maxLen" FROM information_schema.columns WHERE table_schema = 'public' ORDER BY ordinal_position`)).rows as Array<Col & { t: string }>) {
      cols.set(r.t, [...(cols.get(r.t) ?? []), r]);
    }
    const fkOf = new Map<string, string>();
    for (const r of (await c.query(`SELECT k.conrelid::regclass::text AS t, a.attname AS col, k.confrelid::regclass::text AS ref FROM pg_constraint k
      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey) JOIN pg_attribute b ON b.attrelid = k.confrelid AND b.attnum = k.confkey[array_position(k.conkey, a.attnum)]
      WHERE k.contype = 'f' AND k.connamespace = 'public'::regnamespace AND b.attname = 'id'`)).rows as Array<{ t: string; col: string; ref: string }>) fkOf.set(`${r.t}.${r.col}`, r.ref);

    const filled: string[] = [];
    const refused: Record<string, string> = {};
    const [check] = (await c.query('SELECT check_key AS k FROM check_registry ORDER BY 1 LIMIT 1')).rows as Array<{ k: string }>;
    for (const table of [...FIRM_TABLES, ...order, ...extra]) {
      const text = FIRM_TABLES.includes(table) ? `F${uuid().slice(0, 7)}` : marker;
      const defs = checks.get(table) ?? [];
      const row: Record<string, unknown> = {};
      for (const col of cols.get(table) ?? []) {
        if (col.generated) continue;
        const def = defs.find((d) => new RegExp(`\\b${col.name}\\b`).test(d));
        const ref = fkOf.get(`${table}.${col.name}`);
        if (col.name === 'tenant_id' || col.name === 'source_tenant_id' || col.name === 'viewer_tenant_id') row[col.name] = tenantId;
        else if (col.name === 'user_id' || ref === 'users') row[col.name] = userId;
        else if (CHILD_TABLES[table]?.column === col.name) row[col.name] = ids.get(CHILD_TABLES[table]!.parent);
        else if (ref && ref !== table) { if (ids.has(ref)) row[col.name] = ids.get(ref); }
        else if (col.name === 'id' && col.type === 'uuid') row[col.name] = uuid();
        else if (def) {
          // A checked column: its first allowed literal when it needs a value, else left alone.
          if (col.required && !col.hasDefault) row[col.name] = /'([^']+)'::/.exec(def)?.[1] ?? (/char|text/.test(col.type) ? 'a'.repeat(Math.min(col.maxLen ?? 64, 64)) : 1);
        } else if (/^(varchar|bpchar|text)$/.test(col.type) && col.name !== 'system_tag') {
          if (col.maxLen === null || col.maxLen >= text.length) row[col.name] = text;
          else if (col.required && !col.hasDefault) row[col.name] = 'x'.repeat(col.maxLen);
        } else if (col.type === 'jsonb' || col.type === 'json') row[col.name] = JSON.stringify({ m: text });
        else if (col.required && !col.hasDefault) {
          row[col.name] = col.type === 'uuid' ? uuid() : /date|timestamp/.test(col.type) ? '2026-06-15' : col.type === 'bool' ? false
            : col.type === 'bytea' ? Buffer.from('x') : col.type.startsWith('_') ? '{}' : 1;
        }
      }
      Object.assign(row, overridesFor(ids, check!.k)[table]);
      const names = Object.keys(row);
      await c.query('BEGIN');
      try {
        // Triggers of the app (stamps, feeds, append-only rules) are not under test here; foreign keys stay on.
        await c.query(`ALTER TABLE "${table}" DISABLE TRIGGER USER`);
        const r = await c.query(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map((_n, i) => `$${i + 1}`).join(', ')}) RETURNING *`, names.map((n) => row[n]));
        await c.query(`ALTER TABLE "${table}" ENABLE TRIGGER USER`);
        await c.query('COMMIT');
        const id = (r.rows[0] as { id?: unknown }).id;
        if (typeof id === 'string') ids.set(table, id);
        if (!FIRM_TABLES.includes(table)) filled.push(table);
      } catch (err) {
        await c.query('ROLLBACK');
        refused[table] = (err as Error).message;
      }
    }
    return { filled, refused };
  });
}

/** Every column of the database that holds one of `needles` (text, json, uuid and arrays). */
async function findTraces(needles: string[]): Promise<string[]> {
  return withArchiveConnection(async (c) => {
    const tables = (await c.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`)).rows as Array<{ t: string }>;
    const hits: string[] = [];
    for (const { t } of tables) {
      const r = await c.query(`SELECT e.key AS k FROM "${t}" x CROSS JOIN LATERAL jsonb_each_text(to_jsonb(x)) e WHERE e.value ILIKE ANY($1::text[]) GROUP BY 1`, [needles.map((n) => `%${n}%`)]);
      for (const row of r.rows as Array<{ k: string }>) hits.push(`${t}.${row.k}`);
    }
    return hits.sort();
  });
}

async function rowCounts(tenantId: string): Promise<Record<string, number>> {
  return withArchiveConnection(async (c: ArchiveClient) => {
    const out: Record<string, number> = {};
    for (const t of await tenantIdTables(c)) out[t] = Number(((await c.query(`SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id = $1`, [tenantId])).rows[0] as { n: number }).n);
    return out;
  });
}

beforeAll(async () => {
  oldUploadDir = process.env['UPLOAD_DIR'];
  uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-purge-'));
  process.env['UPLOAD_DIR'] = uploadDir;
  plan = await getPortabilityPlan();
  adminTenant = await makeTenant(`Admin home ${run}`);
  adminId = (await makeUser(adminTenant, 'admin', { superAdmin: true })).id;
});

afterEach(() => {
  delete _purgeTestHooks.beforeCommit;
  delete _purgeTestHooks.betweenPasses;
  Object.assign(cloud, { up: true, failDeletes: false });
  cloud.files.clear();
  plaidMocks.removeItem.mockReset();
  plaidMocks.syncTransactions.mockReset();
});

afterAll(async () => {
  // What is still there goes the way under test, people included.
  await q('DELETE FROM firm_users WHERE user_id::text = ANY($1::text[])', [madeUsers]);
  for (const t of madeTenants.filter((x) => x !== adminTenant)) {
    const [row] = await q<{ name: string }>('SELECT name FROM tenants WHERE id = $1', [t]);
    if (row) await purgeClient(t, row.name, caller());
  }
  for (const i of madeItems) await q('DELETE FROM plaid_items WHERE id = $1', [i]);
  await q('DELETE FROM audit_log WHERE tenant_id = $1', [adminTenant]);
  await q('DELETE FROM user_tenant_access WHERE tenant_id = $1', [adminTenant]);
  await q('DELETE FROM users WHERE tenant_id = $1', [adminTenant]);
  await q('DELETE FROM tenants WHERE id = $1', [adminTenant]);
  if (oldUploadDir === undefined) delete process.env['UPLOAD_DIR']; else process.env['UPLOAD_DIR'] = oldUploadDir;
  fs.rmSync(uploadDir, { recursive: true, force: true });
});

describe('delete client completely', () => {
  it('leaves no trace of the client or its login anywhere, and does not touch another client', async () => {
    const mark = `PM${run}`;
    const doomed = await makeTenant(`Doomed ${mark}`);
    const other = await makeTenant(`Other ${run}`);
    const owner = await makeUser(doomed, `owner-${mark}`);
    const otherOwner = await makeUser(other, 'other-owner');
    const seeded = await fillClient(doomed, owner.id, mark);
    await fillClient(other, otherOwner.id, `OT${run}`);
    // The tables whose order broke the old delete must really be filled, and nearly all others too.
    for (const t of ['accounts', 'transactions', 'journal_lines', 'projects', 'bill_captures', 'budget_periods', 'bank_statements', 'payroll_import_rows', 'portal_contacts', 'findings', 'tenant_firm_assignments', 'sessions', 'passkeys', ...SHARED_TABLES]) {
      expect(seeded.filled, `${t}: ${seeded.refused[t]}`).toContain(t);
    }
    expect(Object.keys(seeded.refused).length, JSON.stringify(seeded.refused, null, 1)).toBeLessThanOrEqual(3);
    // A portal login of this client only, and one shared with the other client.
    const [mine, both] = [uuid(), uuid()];
    for (const [id, email] of [[mine, `${mark}@portal.test`], [both, `shared-${run}@portal.test`]] as const) {
      await q(`INSERT INTO portal_identities (id, email, password_hash) VALUES ($1, $2, 'x')`, [id, email]);
      await q(`INSERT INTO portal_contacts (tenant_id, email, identity_id) VALUES ($1, $2, $3)`, [doomed, email, id]);
    }
    await q(`INSERT INTO portal_contacts (tenant_id, email, identity_id) VALUES ($1, $2, $3)`, [other, `shared-${run}@portal.test`, both]);
    const item = await makeItem([doomed], owner.id);
    const files = [path.join(uploadDir, doomed, 'attachments', 'a.pdf'), path.join(uploadDir, other, 'attachments', 'b.pdf')];
    for (const f of files) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'x');
    }
    const otherBefore = await rowCounts(other);

    const result = await purgeClient(doomed, `Doomed ${mark}`, caller());

    expect(result).toMatchObject({ tenantId: doomed, loginsDeleted: 1, loginsMoved: 0, filesPending: 0 });
    // One audit entry of the deletion is all that names the client.
    expect(await findTraces([mark, doomed, owner.id, owner.email])).toEqual(['audit_log.before_data', 'audit_log.entity_id']);
    const audits = await q<{ user_id: string; action: string; tenant_id: string }>('SELECT user_id, action, tenant_id FROM audit_log WHERE entity_id = $1', [doomed]);
    expect(audits).toEqual([{ user_id: adminId, action: 'delete', tenant_id: adminTenant }]);
    // Stored as the Audit Log screen reads it: a JSON string.
    const [entry] = await q<{ b: string }>('SELECT before_data AS b FROM audit_log WHERE entity_id = $1', [doomed]);
    expect(JSON.parse(entry!.b)).toEqual({ id: doomed, name: `Doomed ${mark}` });
    expect(await rowCounts(other)).toEqual(otherBefore);
    expect(files.map((f) => fs.existsSync(f))).toEqual([false, true]);
    expect(await q('SELECT id FROM portal_identities WHERE id::text = ANY($1::text[])', [[mine, both]])).toEqual([{ id: both }]);
    expect(await q('SELECT id FROM plaid_items WHERE id = $1 AND removed_at IS NULL', [item.id])).toHaveLength(1);
    await q('DELETE FROM portal_identities WHERE id = $1', [both]);
  });

  it('keeps the bank login connected, and the next client downloads the history again from its own start date', async () => {
    const doomed = await makeTenant(`Bank A ${run}`);
    const next = await makeTenant(`Bank B ${run}`);
    const owner = await makeUser(doomed, 'bank-owner');
    const item = await makeItem([doomed], owner.id);

    await purgeClient(doomed, `Bank A ${run}`, caller());

    expect(plaidMocks.removeItem).not.toHaveBeenCalled();
    const [row] = await q<Record<string, unknown>>('SELECT item_status, removed_at, sync_cursor, access_token_encrypted, created_by, created_by_email FROM plaid_items WHERE id = $1', [item.id]);
    expect(row).toMatchObject({ item_status: 'active', removed_at: null, sync_cursor: null, created_by: null, created_by_email: null });
    expect(row!['access_token_encrypted']).not.toBe('REMOVED');
    expect(await q('SELECT is_active FROM plaid_accounts WHERE id = $1', [item.accounts[0]])).toEqual([{ is_active: true }]);

    const coa = uuid();
    await q(`INSERT INTO accounts (id, tenant_id, name, account_type, detail_type) VALUES ($1, $2, 'Checking', 'asset', 'bank')`, [coa, next]);
    await assignAccountToCompany(item.accounts[0]!, next, coa, '2026-03-01', adminId);
    const txn = (id: string, date: string) => ({ transaction_id: `${id}-${run}`, account_id: item.plaidAccountIds[0], date, amount: 5, name: 'Coffee', pending: false });
    plaidMocks.syncTransactions.mockResolvedValue({ added: [txn('old', '2026-02-01'), txn('new', '2026-04-01')], modified: [], removed: [], nextCursor: 'c1' });
    await syncItem(item.id);
    expect(plaidMocks.syncTransactions.mock.calls[0]![1]).toBeNull();
    expect(await q('SELECT provider_transaction_id AS p FROM bank_feed_items WHERE tenant_id = $1', [next])).toEqual([{ p: `new-${run}` }]);
  });

  it('leaves the download position of a bank login another client also uses', async () => {
    const doomed = await makeTenant(`Shared A ${run}`);
    const other = await makeTenant(`Shared B ${run}`);
    const item = await makeItem([doomed, other], adminId);
    const preview = await previewClientDeletion(doomed, caller());
    expect(preview.bankLoginsKept).toMatchObject([{ id: item.id, sharedWithAnotherClient: true, accounts: [{ mask: '0000' }] }]);
    await purgeClient(doomed, `Shared A ${run}`, caller());
    expect(await q('SELECT sync_cursor FROM plaid_items WHERE id = $1', [item.id])).toEqual([{ sync_cursor: 'cursor-far-ahead' }]);
    expect(await q('SELECT tenant_id FROM plaid_account_mappings WHERE plaid_account_id::text = ANY($1::text[])', [item.accounts])).toEqual([{ tenant_id: other }]);
  });

  it('waits for a bank download that is under way', async () => {
    const doomed = await makeTenant(`Syncing ${run}`);
    const item = await makeItem([doomed], adminId);
    // The real sync, stopped while it waits for Plaid.
    let answer: (v: unknown) => void = () => undefined;
    const asked = new Promise<void>((started) => {
      plaidMocks.syncTransactions.mockImplementation(() => new Promise((r) => { answer = r; started(); }));
    });
    const sync = syncItem(item.id);
    await asked;
    // However long it takes, whatever a webhook writes meanwhile, and on a first import too.
    await q(`UPDATE plaid_items SET last_sync_at = now() - interval '3 minutes', updated_at = now(), sync_cursor = NULL WHERE id = $1`, [item.id]);
    expect(await codeOf(purgeClient(doomed, `Syncing ${run}`, caller()))).toBe('TENANT_BUSY');
    answer({ added: [], modified: [], removed: [], nextCursor: 'after' });
    await sync;
    await purgeClient(doomed, `Syncing ${run}`, caller());
    expect(await q('SELECT sync_cursor FROM plaid_items WHERE id = $1', [item.id])).toEqual([{ sync_cursor: null }]);
  });

  it('moves firm staff and shared people, deletes only logins with nothing else, as the preview said', async () => {
    const doomed = await makeTenant(`People A ${run}`);
    const other = await makeTenant(`People B ${run}`);
    const only = await makeUser(doomed, 'only');
    const staff = await makeUser(doomed, 'staff', { access: [[doomed, 'accountant', true], [other, 'bookkeeper', true]] });
    await makeFirmStaff(staff.id);
    const switchedOff = await makeUser(doomed, 'switched-off', { access: [[doomed, 'owner', true], [other, 'readonly', false]] });
    const visitor = await makeUser(other, 'visitor', { access: [[other, 'owner', true], [doomed, 'readonly', true]] });

    const preview = await previewClientDeletion(doomed, caller());
    expect(preview.blockers).toEqual([]);
    expect(preview.loginsDeleted.map((u) => u.id)).toEqual([only.id]);
    expect(preview.loginsMoved.map((u) => [u.id, u.movesTo])).toEqual([[staff.id, `People B ${run}`], [switchedOff.id, `People B ${run}`]]);
    expect(preview.loginsMoved.map((u) => u.isActive)).toEqual([true, false]);
    expect(preview.loginsKept.map((u) => u.id)).toEqual([visitor.id]);
    expect(await q('SELECT id FROM tenants WHERE id = $1', [doomed])).toHaveLength(1);

    expect(await purgeClient(doomed, `People A ${run}`, caller())).toMatchObject({ loginsDeleted: 1, loginsMoved: 2 });

    const left = await q<{ id: string }>('SELECT id FROM users WHERE id::text = ANY($1::text[]) ORDER BY email', [[only.id, staff.id, switchedOff.id, visitor.id]]);
    expect(left.map((u) => u.id)).toEqual([staff.id, switchedOff.id, visitor.id]);
    const signIn = async (id: string) => resolveSignInContext((await db.query.users.findFirst({ where: eq(users.id, id) }))!);
    expect(await signIn(staff.id)).toEqual({ tenantId: other, role: 'bookkeeper' });
    // Being at home there gives nobody more than they had there: this is what token refresh and permissions read.
    expect(await getEffectivePermissionsForUser(other, staff.id)).toEqual(await getEffectivePermissions(other, staff.id, 'bookkeeper', 'staff', false, false));
    // Enabling that client again does not undo it.
    await enableTenant(other);
    expect(await getEffectivePermissionsForUser(other, switchedOff.id)).toBeNull();
    const token = `refresh-${staff.id}`;
    await q(`INSERT INTO sessions (user_id, tenant_id, role, refresh_token_hash, expires_at) VALUES ($1, $2, 'bookkeeper', $3, now() + interval '1 day')`,
      [staff.id, other, crypto.createHash('sha256').update(token).digest('hex')]);
    const claims = JSON.parse(Buffer.from((await refresh(token)).accessToken.split('.')[1]!, 'base64url').toString()) as { tenantId: string; role: string };
    expect(claims).toMatchObject({ tenantId: other, role: 'bookkeeper' });
    // Access that was switched off elsewhere stays off, and no owner email of that client goes to them.
    expect(await signIn(switchedOff.id)).toMatchObject({ code: 'NO_ACTIVE_ACCESS' });
    expect(await getEffectivePermissionsForUser(other, switchedOff.id)).toBeNull();
    expect(await q('SELECT role, is_active FROM users WHERE id = $1', [switchedOff.id])).toEqual([{ role: 'readonly', is_active: false }]);
  });

  it('refuses to strand firm staff or a super admin, and says who', async () => {
    const doomed = await makeTenant(`Stuck ${run}`);
    const other = await makeTenant(`Stuck other ${run}`);
    const staff = await makeUser(doomed, 'stuck-staff', { access: [[doomed, 'accountant', true], [other, 'accountant', false]] });
    await makeFirmStaff(staff.id);
    const sup = await makeUser(doomed, 'stuck-super', { superAdmin: true });
    const [blocker] = (await previewClientDeletion(doomed, caller())).blockers;
    expect(blocker!.code).toBe('STAFF_WITHOUT_OTHER_CLIENT');
    expect(blocker!.message).toContain(staff.email);
    expect(blocker!.message).toContain(sup.email);
    expect(await codeOf(purgeClient(doomed, `Stuck ${run}`, caller()))).toBe('STAFF_WITHOUT_OTHER_CLIENT');
    expect(isTenantFenced(doomed)).toBe(false);
    await q('UPDATE users SET is_super_admin = false WHERE id = $1', [sup.id]);
  });

  it('waits for a job of another process, and a job that starts later finds the client gone', async () => {
    const doomed = await makeTenant(`Worker ${run}`);
    // The worker container: only its database lock is visible here.
    await withArchiveConnection(async (worker) => {
      await acquireSharedTenantLock(worker, doomed);
      expect(await codeOf(purgeClient(doomed, `Worker ${run}`, caller()))).toBe('TENANT_BUSY');
      expect(isTenantFenced(doomed)).toBe(false);
      await releaseSharedTenantLock(worker, doomed);
    });
    let ran = 0;
    await runTenantJob(doomed, async () => { ran++; });
    _purgeTestHooks.betweenPasses = async () => {
      const { withTenantWorkLock } = await import('./tenant-work-lock.js');
      expect(await codeOf(withTenantWorkLock([doomed], async () => { ran++; }))).toBe('TENANT_BUSY');
    };
    await purgeClient(doomed, `Worker ${run}`, caller());
    // As a worker whose own deleted list is out of date.
    const { withTenantWorkLock } = await import('./tenant-work-lock.js');
    expect(await withTenantWorkLock([doomed], async () => { ran++; })).toBeUndefined();
    expect(ran).toBe(1);
  });

  it('lets other clients save during the long part, and removes what another process wrote meanwhile', async () => {
    const doomed = await makeTenant(`Long ${run}`);
    const other = await makeTenant(`Long other ${run}`);
    const contact = (t: string) => q(`INSERT INTO contacts (tenant_id, display_name, contact_type) VALUES ($1, 'Late', 'customer')`, [t]);
    await contact(doomed);
    let wrote = false;
    _purgeTestHooks.betweenPasses = async () => {
      await contact(other);
      await contact(doomed);
      wrote = true;
    };
    expect(await purgeClient(doomed, `Long ${run}`, caller())).toMatchObject({ rowsDeleted: 2 });
    expect(wrote).toBe(true);
    expect(await q('SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1', [doomed])).toEqual([{ n: 0 }]);
    expect(await q('SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1', [other])).toEqual([{ n: 1 }]);
  });

  it('changes nothing when others keep saving and the tables never come free', async () => {
    const doomed = await makeTenant(`Busy ${run}`);
    await q(`INSERT INTO contacts (tenant_id, display_name, contact_type) VALUES ($1, 'Kept', 'customer')`, [doomed]);
    const before = { ...purgeLimits };
    Object.assign(purgeLimits, { lockAttempts: 3, lockRetryMs: 10 });
    try {
      await withArchiveConnection(async (busy) => {
        await busy.query('BEGIN');
        await busy.query('LOCK TABLE contacts IN ROW EXCLUSIVE MODE');
        expect(await codeOf(purgeClient(doomed, `Busy ${run}`, caller()))).toBe('TENANT_BUSY');
        await busy.query('ROLLBACK');
      });
    } finally {
      Object.assign(purgeLimits, before);
    }
    expect(await q('SELECT display_name FROM contacts WHERE tenant_id = $1', [doomed])).toEqual([{ display_name: 'Kept' }]);
  });

  describe('with files in the client\'s own cloud storage', () => {
    const markerOf = (t: string) => path.join(uploadDir, '.tenant-deletes', `${t}.json`);
    async function makeCloudClient(name: string): Promise<{ id: string; key: string }> {
      const id = await makeTenant(name);
      const key = `${id}/attachments/receipt.pdf`;
      cloud.files.add(key);
      await q(`INSERT INTO storage_providers (tenant_id, provider, is_active, access_token_encrypted, token_expires_at) VALUES ($1, 'dropbox', true, $2, now() + interval '3 hours')`, [id, encrypt('tok')]);
      await q(`INSERT INTO attachments (tenant_id, file_name, file_path, attachable_type, attachable_id, storage_key, storage_provider) VALUES ($1, 'receipt.pdf', '', 'transaction', $2, $3, 'dropbox')`, [id, uuid(), key]);
      return { id, key };
    }

    it('refuses before deleting anything when the storage can\'t be reached', async () => {
      const c = await makeCloudClient(`Cloud down ${run}`);
      cloud.up = false;
      expect(await codeOf(purgeClient(c.id, `Cloud down ${run}`, caller()))).toBe('STORAGE_UNREACHABLE');
      expect(await q('SELECT id FROM tenants WHERE id = $1', [c.id])).toHaveLength(1);
      expect(isTenantFenced(c.id)).toBe(false);
      cloud.up = true;
      expect(await purgeClient(c.id, `Cloud down ${run}`, caller())).toMatchObject({ filesPending: 0, filesLeftIn: null });
      expect([...cloud.files]).toEqual([]);
      // The settings are not kept once no file needs them.
      expect(fs.readFileSync(markerOf(c.id), 'utf8')).not.toContain('access');
    });

    it('counts a file it could not remove, and the sweep removes it later', async () => {
      const c = await makeCloudClient(`Cloud flaky ${run}`);
      cloud.failDeletes = true;
      expect(await purgeClient(c.id, `Cloud flaky ${run}`, caller())).toMatchObject({ filesPending: 1 });
      await sweepTenantDeleteMarkers();
      expect([...cloud.files]).toEqual([c.key]);
      expect(fs.existsSync(markerOf(c.id))).toBe(true);
      cloud.failDeletes = false;
      await sweepTenantDeleteMarkers();
      expect([...cloud.files]).toEqual([]);
      expect(fs.existsSync(markerOf(c.id))).toBe(false);
    });

    it('never follows a link out of the client\'s folder, in the cloud either', async () => {
      const c = await makeCloudClient(`Cloud link ${run}`);
      const elsewhere = fs.mkdtempSync(path.join(uploadDir, 'elsewhere-'));
      fs.writeFileSync(path.join(elsewhere, 'receipt.pdf'), 'x');
      fs.mkdirSync(path.join(uploadDir, c.id), { recursive: true });
      fs.symlinkSync(elsewhere, path.join(uploadDir, c.id, 'attachments'), 'junction');
      await purgeClient(c.id, `Cloud link ${run}`, caller());
      expect([...cloud.files]).toEqual([c.key]);
      expect(fs.existsSync(path.join(elsewhere, 'receipt.pdf'))).toBe(true);
    });

    it('stops trying, and forgets the storage settings, after a week', async () => {
      const c = await makeCloudClient(`Cloud gone ${run}`);
      cloud.failDeletes = true;
      await purgeClient(c.id, `Cloud gone ${run}`, caller());
      const m = JSON.parse(fs.readFileSync(markerOf(c.id), 'utf8')) as { remote: { since: string } };
      m.remote.since = new Date(Date.now() - 8 * 86_400_000).toISOString();
      fs.writeFileSync(markerOf(c.id), JSON.stringify(m));
      await sweepTenantDeleteMarkers();
      expect(fs.existsSync(markerOf(c.id))).toBe(false);
    });
  });

  it('refuses a wrong name, the client the caller has open and an unknown client', async () => {
    const doomed = await makeTenant(`Named ${run}`);
    expect(await codeOf(purgeClient(doomed, `named ${run}`, caller()))).toBe('CONFIRM_NAME_MISMATCH');
    expect(await codeOf(purgeClient(doomed, `Named ${run}`, { userId: adminId, sessionTenantId: doomed }))).toBe('SWITCH_TENANT_FIRST');
    expect((await previewClientDeletion(doomed, { userId: adminId, sessionTenantId: doomed })).blockers.map((b) => b.code)).toEqual(['SWITCH_TENANT_FIRST']);
    expect(await codeOf(purgeClient(uuid(), 'x', caller()))).toBe('NOT_FOUND');
    expect(await q('SELECT id FROM tenants WHERE id = $1', [doomed])).toHaveLength(1);
  });

  it('names the table when the database refuses', async () => {
    const doomed = await makeTenant(`Refused ${run}`);
    _purgeTestHooks.beforeCommit = () => { throw Object.assign(new Error('fk'), { code: '23503', table: 'some_table', constraint: 'some_fkey' }); };
    const err = await purgeClient(doomed, `Refused ${run}`, caller()).then(() => null, (e: { message: string; details?: unknown }) => e);
    expect(err!.message).toContain('nothing was changed. (refused by some_table, some_fkey)');
    expect(err!.details).toEqual({ table: 'some_table', constraint: 'some_fkey' });
  });

  it('changes nothing when it fails half way', async () => {
    const doomed = await makeTenant(`Half ${run}`);
    const owner = await makeUser(doomed, 'half-owner');
    await fillClient(doomed, owner.id, `HF${run}`);
    const item = await makeItem([doomed], owner.id);
    const file = path.join(uploadDir, doomed, 'attachments', 'keep.pdf');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    const before = await rowCounts(doomed);
    _purgeTestHooks.beforeCommit = () => { throw new Error('power cut'); };
    expect(await codeOf(purgeClient(doomed, `Half ${run}`, caller()))).toBe('DELETE_INCOMPLETE');
    expect(await rowCounts(doomed)).toEqual(before);
    expect(await q('SELECT id FROM users WHERE id = $1', [owner.id])).toHaveLength(1);
    expect(await q('SELECT sync_cursor FROM plaid_items WHERE id = $1', [item.id])).toEqual([{ sync_cursor: 'cursor-far-ahead' }]);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(path.join(uploadDir, '.tenant-deletes', `${doomed}.json`))).toBe(false);
    expect(isTenantFenced(doomed)).toBe(false);
  });

  it('knows every table keyed to a login', async () => {
    const rows = await q<{ t: string }>(`SELECT c.table_name AS t FROM information_schema.columns c JOIN information_schema.tables x USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND x.table_type = 'BASE TABLE' AND c.column_name = 'user_id'
        AND NOT EXISTS (SELECT 1 FROM information_schema.columns n WHERE n.table_schema = 'public' AND n.table_name = c.table_name AND n.column_name = 'tenant_id')`);
    const unknown = rows.map((r) => r.t).filter((t) => !LOGIN_TABLES.includes(t) && !(t in LOGIN_TABLES_COVERED));
    expect(unknown, 'add it to LOGIN_TABLES (or LOGIN_TABLES_COVERED with the reason)').toEqual([]);
    expect(CROSS_TENANT_COLUMNS['global_rule_submissions.source_tenant_id']).toBe('set-null');
  });
});
