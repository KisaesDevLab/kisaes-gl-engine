// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// report-packs-memorized-v1 (ClientLedger U-336): a pack's memorized-report
// section names a saved report in report_pack_items.options_json
// (`definitionId`, a contains-ids column). In a backup and a transfer archive
// the id is remapped with the report_definitions ids, so the imported pack
// names the importing tenant's copy of the same saved report and is not
// `missing`; the import verifies. Runs in server mode against the test database.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { companies } from '../../db/schema/index.js';
import * as authService from '../auth.service.js';
import * as defs from '../report-definitions.service.js';
import * as packService from '../report-pack.service.js';
import { runExport, type ExportResult } from './export.service.js';
import { runImport } from './import.service.js';
import { buildPortabilityPlan, JSON_CONFIG_COLUMNS, scopeSql, type PortabilityPlan } from './plan.js';

const PASS = 'report packs memorized round trip passphrase 2026!';
const stamp = crypto.randomUUID().slice(0, 8);
let plan: PortabilityPlan;
let archiveRoot = '';
const createdTenants: string[] = [];
const createdUsers: string[] = [];
let tenantId = '';
let callerId = '';
let definitionId = '';
const archives: Record<'backup' | 'transfer', ExportResult | null> = { backup: null, transfer: null };

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.execute(sql.raw(text.replace(/\$(\d+)/g, (_m, n) => {
    const v = params[Number(n) - 1];
    if (v === null || v === undefined) return 'NULL';
    return `'${String(v).replace(/'/g, "''")}'`;
  })));
  return r.rows as T[];
}

beforeAll(async () => {
  plan = await buildPortabilityPlan(db);
  archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-archives-packs-'));
  process.env['CL_ARCHIVE_DIR'] = archiveRoot;
  const reg = await authService.register({
    email: `rtp-${stamp}@example.test`, password: 'password123', displayName: 'Owner', companyName: `RTP ${stamp}`,
  });
  tenantId = reg.user.tenantId;
  createdTenants.push(tenantId);
  callerId = crypto.randomUUID();
  await q(`INSERT INTO users (id, tenant_id, email, password_hash, display_name, role, is_super_admin, is_active)
           VALUES ($1, $2, $3, $4, 'Caller', 'owner', true, true)`,
  [callerId, tenantId, `rtp-caller-${stamp}@example.test`, '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789']);
  createdUsers.push(callerId);
  const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  const viewer = { userId: reg.user.id, userRole: 'owner' };
  definitionId = (await defs.createDefinition(tenantId, company!.id, viewer, {
    name: 'Owner P&L', definition: { schemaVersion: 1, kind: 'standard', reportKey: 'profit_loss', options: { basis: 'cash' } },
  })).id;
  await packService.createPack(tenantId, company!.id, reg.user.id, {
    name: 'Month end', items: [{ reportId: 'profit-loss' }, { reportId: 'memorized-report', options: { definitionId, ownPeriod: true } }],
  });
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
  fs.rmSync(archiveRoot, { recursive: true, force: true });
  delete process.env['CL_ARCHIVE_DIR'];
});

describe('memorized-report pack sections in tenant archives (report-packs-memorized-v1)', () => {
  it('options_json is classified as holding ids', () => {
    expect(JSON_CONFIG_COLUMNS['report_pack_items.options_json']).toBe('contains-ids');
  });

  for (const kind of ['backup', 'transfer'] as const) {
    it(`a ${kind} archive remaps options.definitionId to the imported saved report`, async () => {
      const imported = await runImport({ filePath: archives[kind]!.path!, passphrase: PASS, callerUserId: callerId });
      createdTenants.push(imported.tenantId);
      expect(imported.verification).toMatchObject({ contentEqual: true });
      const rows = await q<{ pack_id: string; report_id: string; options: { definitionId?: string; ownPeriod?: boolean }; def_name: string | null; def_tenant: string | null }>(`
        SELECT i.pack_id, i.report_id, i.options_json AS options, d.name AS def_name, d.tenant_id::text AS def_tenant
        FROM report_pack_items i JOIN report_packs p ON p.id = i.pack_id
        LEFT JOIN report_definitions d ON d.id = (i.options_json->>'definitionId')::uuid
        WHERE p.tenant_id = $1 AND i.report_id = 'memorized-report'`, [imported.tenantId]);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.options.definitionId).not.toBe(definitionId);
      expect(rows[0]!.options.ownPeriod).toBe(true);
      expect(rows[0]!.def_name).toBe('Owner P&L');
      expect(rows[0]!.def_tenant).toBe(imported.tenantId);
      const pack = await packService.getPack(imported.tenantId, rows[0]!.pack_id);
      expect(pack.items.map((i) => [i.reportId, i.missing])).toEqual([['profit-loss', false], ['memorized-report', false]]);
    }, 600_000);
  }
});
