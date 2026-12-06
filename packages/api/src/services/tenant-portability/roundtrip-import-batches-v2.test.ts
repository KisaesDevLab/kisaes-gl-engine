// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// P35.1 review E-M10: a committed QuickBooks Desktop SDK batch (U-276, tie-out v2) survives an archive restore. Its
// result holds ids (sessions keyed by the package session id, historyAccounts), its stored tie-out v2 holds them
// (batchId, info.keySets[].entityId, info.historyInventoryAtLast.accountId, drillDown ids), the package session and
// its staged rows come along, and tieoutV2Context of the restored batch finds the restored package session, last
// date and history account. Runs in server mode against the test database.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { runExport, type ExportResult } from './export.service.js';
import { _importTestHooks, runImport } from './import.service.js';
import { buildPortabilityPlan, scopeSql, type PortabilityPlan } from './plan.js';
import type { IdMap } from './remap.js';
import { loadBatch, loadSessions } from '../imports/import-batch.service.js';
import { tieoutV2Context } from '../imports/import-tieout-v2.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;

const PASS = 'import batch v2 round trip passphrase 2026!';
const stamp = crypto.randomUUID().slice(0, 8);
let plan: PortabilityPlan;
let archiveRoot = '';
const createdTenants: string[] = [];
const createdUsers: string[] = [];

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.execute(sql.raw(text.replace(/\$(\d+)/g, (_m, n) => {
    const v = params[Number(n) - 1];
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return `'${String(v).replace(/'/g, "''")}'`;
  })));
  return r.rows as T[];
}

async function insertUser(tenantId: string, email: string, superAdmin: boolean): Promise<string> {
  const id = crypto.randomUUID();
  await q(`INSERT INTO users (id, tenant_id, email, password_hash, display_name, role, is_super_admin, is_active)
           VALUES ($1, $2, $3, $5, 'User', 'owner', $4, true)`,
  [id, tenantId, email, superAdmin, '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789']);
  createdUsers.push(id);
  return id;
}

let tenantId = '';
let callerId = '';
let companyId = '';
let arId = '';
let histInvId = '';
let contactId = '';
let pkgSessionId = '';
let batchId = '';
let txnId = '';
let exported: ExportResult;
let capturedMap: IdMap | null = null;

beforeAll(async () => {
  plan = await buildPortabilityPlan(db);
  archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-archives-imports-v2-'));
  process.env['CL_ARCHIVE_DIR'] = archiveRoot;
  tenantId = crypto.randomUUID();
  await q(`INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $3)`, [tenantId, `RTV ${stamp}`, `rtv-${stamp}`]);
  createdTenants.push(tenantId);
  const ownerId = await insertUser(tenantId, `rtv-owner-${stamp}@example.test`, false);
  callerId = await insertUser(tenantId, `rtv-caller-${stamp}@example.test`, true);
  await q(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'owner')`, [ownerId, tenantId]);
  companyId = (await q<{ id: string }>(`INSERT INTO companies (tenant_id, business_name, entity_type, setup_complete) VALUES ($1, 'RTV One', 'llc', true) RETURNING id`, [tenantId]))[0]!.id;
  arId = (await q<{ id: string }>(`INSERT INTO accounts (tenant_id, company_id, name, account_type, detail_type, system_tag, is_system, account_number)
    VALUES ($1, $2, 'Accounts Receivable', 'asset', 'accounts_receivable', 'accounts_receivable', true, $3) RETURNING id`, [tenantId, companyId, `11${stamp.slice(0, 3)}`]))[0]!.id;
  histInvId = (await q<{ id: string }>(`INSERT INTO accounts (tenant_id, company_id, name, account_type, account_number)
    VALUES ($1, $2, 'Inventory before conversion', 'asset', $3) RETURNING id`, [tenantId, companyId, `12${stamp.slice(0, 3)}`]))[0]!.id;
  contactId = (await q<{ id: string }>(`INSERT INTO contacts (tenant_id, company_id, contact_type, display_name) VALUES ($1, $2, 'customer', 'RTV Customer') RETURNING id`,
    [tenantId, companyId]))[0]!.id;
  batchId = crypto.randomUUID();
  pkgSessionId = crypto.randomUUID();
  const pkgSha = crypto.randomBytes(32).toString('hex');
  // What a qbd_sdk commit writes (import-historical.service: the summary under its package session) and the batch's shared result.
  const result = {
    sessions: { [pkgSessionId]: { created: 1, skipped: 0, historical: {
      transactions: 1, typed: 1, journalEntries: 0, voided: 0, lists: { accountsCreated: 1, contactsCreated: 1 },
      reconciled: { accounts: 0, lines: 0, otherAccountLines: 0, clearedNotReconciled: 0 }, inventoryFrozenThrough: null,
      openingStock: { items: 0, value: '0.00', date: null }, externalIds: { recorded: 3 },
    } } },
    historyAccounts: { ar: null, ap: null, inventory: histInvId },
  };
  const tieout = {
    version: 2, batchId, asOf: '2024-12-31', firstDate: '2024-01-05', computedAt: '2026-12-06T00:00:00.000Z', books: 'company',
    fiscalYearStartMonth: 1, controlDates: [{ asOf: '2024-12-31', fiscalYearEnd: true }], checks: [],
    info: {
      controlRows: { digest: 1 }, salesTaxPayableWithoutTaxRows: { count: 0, amountExact: '0.00' }, clearedNotReconciled: 0,
      openingReconciliations: { accounts: 0, lines: 0, otherAccountLines: 0 },
      historyInventoryAtLast: { accountId: histInvId, booksExact: '0.00' }, entriesNotFromImport: 0,
      keySets: [
        { entityKind: 'account', entityId: arId, group: null, sourceKeys: ['A-AR', 'A-AR2'] },
        { entityKind: 'account', entityId: histInvId, group: 'inventory', sourceKeys: ['A-INV'] },
        { entityKind: 'contact', entityId: contactId, group: null, sourceKeys: ['C1', 'J1'] },
      ],
    },
    differenceCount: 0, missingCount: 0, allZero: true, verifiedAt: null, drillDown: { digest: [], open_doc: [] },
  };
  await q(`INSERT INTO import_batches (id, tenant_id, company_id, source_system, kind, status, options, result, created_by, committed_at, committed_by)
           VALUES ($1, $2, $3, 'quickbooks_desktop', 'qbd_sdk', 'committed', $4::jsonb, $5::jsonb, $6, now(), $6)`,
  [batchId, tenantId, companyId, JSON.stringify({ packageSha256: pkgSha, sourceScope: 'qbw-rtv' }), JSON.stringify(result), ownerId]);
  await q(`INSERT INTO import_sessions (id, tenant_id, company_id, batch_id, kind, source_system, original_filename, file_hash, row_hash, status, role,
             row_count, date_from, date_to, active_commit)
           VALUES ($1, $2, $3, $4, 'qbd_sdk_package', 'quickbooks_desktop', 'QuickBooks Desktop package', $5, $5, 'committed', 'post', 1,
             '2024-01-05', '2024-12-31', true)`,
  [pkgSessionId, tenantId, companyId, batchId, pkgSha]);
  const part = { type: 'controls', sha256: '0'.repeat(64), digest: '0'.repeat(64), dateFrom: null, dateTo: null,
    rows: [{ kind: 'digest', asOf: '2024-12-31', key: 'I1', sha256: 'a'.repeat(64) }] };
  await q(`INSERT INTO import_rows (session_id, row_no, data) VALUES ($1, 0, $2::jsonb)`, [pkgSessionId, JSON.stringify(part)]);
  txnId = (await q<{ id: string }>(`INSERT INTO transactions (tenant_id, company_id, txn_type, txn_date, status, contact_id, import_batch_id, source, source_id)
           VALUES ($1, $2, 'invoice', '2024-01-05', 'draft', $3, $4, 'import_historical', 'I1') RETURNING id`,
  [tenantId, companyId, contactId, batchId]))[0]!.id;
  tieout.drillDown.digest.push(txnId as never);
  await q(`UPDATE import_batches SET tieout = $2::jsonb WHERE id = $1`, [batchId, JSON.stringify(tieout)]);
  await q(`INSERT INTO import_external_ids (tenant_id, company_id, source_system, source_scope, source_type, source_id, entity_kind, entity_id, import_batch_id)
           VALUES ($1, $2, 'quickbooks_desktop', 'qbw-rtv', 'Customer', 'C1', 'contact', $3, $4),
                  ($1, $2, 'quickbooks_desktop', 'qbw-rtv', 'Invoice', 'I1', 'transaction', $5, $4),
                  ($1, $2, 'quickbooks_desktop', 'qbw-rtv', 'Account', 'A-AR', 'account', $6, $4)`,
  [tenantId, companyId, contactId, batchId, txnId, arId]);
  _importTestHooks.beforeVerify = async ({ idMap }) => { capturedMap = idMap; };
  exported = await runExport(tenantId, callerId, { passphrase: PASS, host: { app: 'ClientLedger', kind: 'backup' } });
}, 180_000);

afterAll(async () => {
  delete _importTestHooks.beforeVerify;
  for (const id of createdTenants) {
    for (const t of [...plan.scoped].reverse()) {
      const where = scopeSql(plan, t, 'a').replace('$1', `'${id}'::uuid`);
      await q(`DELETE FROM "${t}" a WHERE ${where}`).catch(() => undefined);
    }
    await q(`DELETE FROM tenant_archive_imports WHERE tenant_id = $1`, [id]).catch(() => undefined);
    await q(`DELETE FROM user_tenant_access WHERE tenant_id = $1`, [id]);
    await q(`DELETE FROM users WHERE tenant_id = $1 AND id <> ALL($2::uuid[])`, [id, `{${createdUsers.join(',')}}`]).catch(() => undefined);
  }
  for (const u of createdUsers) await q(`DELETE FROM users WHERE id = $1`, [u]).catch(() => undefined);
  for (const id of createdTenants) await q(`DELETE FROM tenants WHERE id = $1`, [id]).catch(() => undefined);
  fs.rmSync(archiveRoot, { recursive: true, force: true });
  delete process.env['CL_ARCHIVE_DIR'];
});

describe('a QuickBooks Desktop SDK batch survives an archive restore (P35.1 review E-M10)', () => {
  it('result, tie-out v2 and the package session follow their rows to the new ids; tieoutV2Context works after the restore', async () => {
    capturedMap = null;
    const imported = await runImport({ filePath: exported.path!, passphrase: PASS, callerUserId: callerId });
    createdTenants.push(imported.tenantId);
    expect(imported.verification).toMatchObject({ contentEqual: true, trialBalanceEqual: true });
    const m = capturedMap!;
    const n = (id: string) => m.get(id)!;
    for (const id of [arId, histInvId, contactId, pkgSessionId, batchId, txnId, companyId]) expect(m.has(id), id).toBe(true);

    const [b] = await q<{ id: string; result: Body; tieout: Body; options: Body }>(
      `SELECT id::text AS id, result, tieout, options FROM import_batches WHERE tenant_id = $1`, [imported.tenantId]);
    expect(b!.id).toBe(n(batchId));
    expect(Object.keys(b!.result.sessions)).toEqual([n(pkgSessionId)]);
    expect(b!.result.sessions[n(pkgSessionId)].historical.transactions).toBe(1);
    expect(b!.result.historyAccounts).toEqual({ ar: null, ap: null, inventory: n(histInvId) });
    expect(b!.options).toEqual({ packageSha256: expect.any(String), sourceScope: 'qbw-rtv' });
    expect(b!.tieout).toMatchObject({ version: 2, batchId: n(batchId), info: { historyInventoryAtLast: { accountId: n(histInvId) } } });
    expect(b!.tieout.info.keySets.map((k: { entityId: string; sourceKeys: string[] }) => [k.entityId, k.sourceKeys]).sort()).toEqual([
      [n(arId), ['A-AR', 'A-AR2']], [n(histInvId), ['A-INV']], [n(contactId), ['C1', 'J1']],
    ].sort());
    expect(b!.tieout.drillDown).toEqual({ digest: [n(txnId)], open_doc: [] });

    // The package session and its staged rows come along.
    const [s] = await q<{ id: string; batch_id: string; kind: string; date_to: string }>(
      `SELECT id::text AS id, batch_id::text AS batch_id, kind, date_to::text AS date_to FROM import_sessions WHERE tenant_id = $1`, [imported.tenantId]);
    expect(s).toEqual({ id: n(pkgSessionId), batch_id: n(batchId), kind: 'qbd_sdk_package', date_to: '2024-12-31' });
    const rows = await q<{ n: number }>(`SELECT count(*)::int AS n FROM import_rows WHERE session_id = $1::uuid`, [n(pkgSessionId)]);
    expect(rows[0]!.n).toBe(1);

    // tieoutV2Context of the restored batch: the restored package session, its last date, the history account.
    const restored = await loadBatch(db, imported.tenantId, n(companyId), n(batchId));
    const ctx = await tieoutV2Context(restored, await loadSessions(db, n(batchId)));
    expect(ctx).not.toBeNull();
    expect(ctx!).toMatchObject({
      batchId: n(batchId), lastDate: '2024-12-31', historyInventoryId: n(histInvId),
      scope: { tenantId: imported.tenantId, companyId: n(companyId), sourceSystem: 'quickbooks_desktop', sourceScope: 'qbw-rtv' },
    });
    expect(ctx!.pkg.id).toBe(n(pkgSessionId));
    // The external id map still resolves the source ids to the restored records.
    const map = await q<{ source_id: string; entity_id: string }>(
      `SELECT source_id, entity_id::text AS entity_id FROM import_external_ids WHERE tenant_id = $1 ORDER BY source_id`, [imported.tenantId]);
    expect(map).toEqual([{ source_id: 'A-AR', entity_id: n(arId) }, { source_id: 'C1', entity_id: n(contactId) }, { source_id: 'I1', entity_id: n(txnId) }]);
    const text = JSON.stringify(b);
    for (const id of [arId, histInvId, contactId, pkgSessionId, batchId, txnId]) expect(text).not.toContain(id);
  }, 600_000);
});
