// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Import verification inside the import transaction, before COMMIT (U-05,
 * B9): counts, content digests (every table re-serialized with the
 * archive's declared types, ids mapped back through cl_idmap), the trial
 * balance by company, written files and identity. Any difference rolls the
 * import back with 422 ARCHIVE_VERIFY_FAILED and a report of table names,
 * counts and check names only.
 */

import crypto from 'node:crypto';
import { decrypt } from '../../utils/encryption.js';
import { ArchiveError } from './errors.js';
import { computeTrialBalance, countUnbalancedTransactions } from './fingerprint.js';
import type { ArchiveManifest, TrialBalanceRow } from './format.js';
import type { ArchivedAccess, ArchivedUser, IdentityResult } from './identity.js';
import { userRowJson } from './identity.js';
import { scopeSql, type PortabilityPlan } from './plan.js';
import { digestFor, isJsonbType, pkOfLine, reorderJsonKeys, reorderJsonbFields, rewriteField, topLevelField, type IdMap } from './remap.js';
import type { ArchiveClient } from './session.js';
import type { CompatResult } from './compat.js';
import { USERS_PROJECTION } from './format.js';

export interface WrittenFile {
  table: string;
  column: string;
  rowId: string;
  sha256: string;
  /** Reads the bytes back from where they were written (plaintext for signatures). */
  readBack: () => Promise<Buffer>;
}

export interface VerifyInput {
  client: ArchiveClient;
  plan: PortabilityPlan;
  manifest: ArchiveManifest;
  compat: CompatResult;
  idMap: IdMap;
  newTenantId: string;
  files: WrittenFile[];
  identity: IdentityResult;
  archivedUsers: ArchivedUser[];
  archivedAccess: ArchivedAccess[];
  /** The archived tenants row (after substitution), parsed. */
  archivedTenant: Record<string, unknown>;
  /** The importing caller. */
  callerUserId: string;
  /** Values encrypted again under this install's key on insert (M5), verified by decrypt-and-compare. */
  reencrypted: ReencryptedValue[];
  /** References to names-only people left NULL on insert (a real FK into users). */
  cleared: ClearedPerson[];
}

export interface ClearedPerson {
  table: string;
  column: string;
  /** New id of the row. */
  rowId: string;
  /** New id of the names-only person the archive has there. */
  person: string;
}

export interface ReencryptedValue {
  table: string;
  column: string;
  pkColumn: string;
  rowId: string;
  /** The plaintext as it travelled inside the archive. Held in memory for the verification only. */
  plain: string;
}

/**
 * Rule M1: after the inserts, every reference column of every imported row
 * must point inside the new tenant's scope, at an allowed identity, at a
 * global row, or be NULL. An archive is substituted token by token, so a
 * uuid it carries that the id map does not know lands verbatim; without
 * this check a crafted archive could make the new books point at another
 * tenant's rows (a tag, a contact, a transaction) and read them through
 * every scoped query that joins on the id.
 */
export async function verifyReferences(
  client: ArchiveClient,
  plan: PortabilityPlan,
  newTenantId: string,
  allowedUserIds: string[],
  skipped: Set<string>,
): Promise<Failure[]> {
  const failures: Failure[] = [];
  const users = allowedUserIds.map((u) => u.toLowerCase());
  const count = async (sql: string, params: unknown[]): Promise<number> =>
    Number(((await client.query(sql, params)).rows[0] as { n: number }).n);
  for (const t of plan.tables) {
    if (skipped.has(t.name)) continue;
    const scope = scopeSql(plan, t.name, 'a');
    const checks: Array<{ column: string; sql: string; params: unknown[] }> = [];
    const outside = (column: string, target: string, refColumn: string, isArray: boolean, extra = ''): string => {
      const ref = isArray ? 'u.v' : `a."${column}"`;
      const from = isArray ? `FROM "${t.name}" a CROSS JOIN LATERAL unnest(a."${column}") u(v)` : `FROM "${t.name}" a`;
      return `SELECT count(*)::int AS n ${from} WHERE ${scope} AND ${ref} IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM "${target}" x WHERE x."${refColumn}" = ${ref} AND (${scopeSql(plan, target, 'x')}${extra}))`;
    };
    const notIn = (column: string, list: string, isArray: boolean): string => {
      const ref = isArray ? 'u.v' : `a."${column}"`;
      const from = isArray ? `FROM "${t.name}" a CROSS JOIN LATERAL unnest(a."${column}") u(v)` : `FROM "${t.name}" a`;
      return `SELECT count(*)::int AS n ${from} WHERE ${scope} AND ${ref} IS NOT NULL AND ${ref} <> ALL(${list}::uuid[])`;
    };
    const notNull = (column: string): string => `SELECT count(*)::int AS n FROM "${t.name}" a WHERE ${scope} AND a."${column}" IS NOT NULL`;
    const seen = new Set<string>();
    // Real foreign keys (single column).
    for (const fk of plan.live.fks.filter((f) => f.table === t.name && f.columns.length === 1)) {
      const column = fk.columns[0]!;
      if (column === 'tenant_id') {
        checks.push({ column, sql: `SELECT count(*)::int AS n FROM "${t.name}" a WHERE ${scope} AND a."tenant_id" <> $1`, params: [newTenantId] });
        seen.add(column);
        continue;
      }
      const bucket = plan.bucketOf.get(fk.refTable);
      if (bucket === 'tenant' || bucket === 'child') {
        checks.push({ column, sql: outside(column, fk.refTable, fk.refColumns[0]!, false), params: [newTenantId] });
      } else if (fk.refTable === 'users') {
        checks.push({ column, sql: notIn(column, '$2', false), params: [newTenantId, users] });
      } else if (fk.refTable === 'tenants') {
        checks.push({ column, sql: `SELECT count(*)::int AS n FROM "${t.name}" a WHERE ${scope} AND a."${column}" IS NOT NULL AND a."${column}" <> $1`, params: [newTenantId] });
      } else if (bucket === 'excluded') {
        checks.push({ column, sql: notNull(column), params: [newTenantId] });
      }
      // global: the FK itself guarantees the row exists.
      seen.add(column);
    }
    // Classified soft references.
    for (const s of t.softRefs) {
      if (seen.has(s.column)) continue;
      const target = s.cls.includes(':') ? s.cls.slice(s.cls.indexOf(':') + 1) : null;
      if (s.cls.startsWith('tenant-ref:')) {
        checks.push({ column: s.column, sql: outside(s.column, target!, 'id', s.isArray), params: [newTenantId] });
      } else if (s.cls.startsWith('mixed-ref:')) {
        checks.push({ column: s.column, sql: outside(s.column, target!, 'id', s.isArray, ' OR x."tenant_id" IS NULL'), params: [newTenantId] });
      } else if (s.cls.startsWith('global-ref:') && target !== 'null') {
        const ref = s.isArray ? 'u.v' : `a."${s.column}"`;
        const from = s.isArray ? `FROM "${t.name}" a CROSS JOIN LATERAL unnest(a."${s.column}") u(v)` : `FROM "${t.name}" a`;
        checks.push({ column: s.column, sql: `SELECT count(*)::int AS n ${from} WHERE ${scope} AND ${ref} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "${target}" x WHERE x."id" = ${ref})`, params: [newTenantId] });
      } else if (s.cls === 'global-ref:null' || s.cls.startsWith('excluded-ref:')) {
        checks.push({ column: s.column, sql: notNull(s.column), params: [newTenantId] });
      } else if (s.cls === 'identity') {
        checks.push({ column: s.column, sql: notIn(s.column, '$2', s.isArray), params: [newTenantId, users] });
      }
      // polymorphic / opaque: no single target table; every engine lookup of them is tenant-scoped.
    }
    if (t.columns.some((c) => c.name === 'tenant_id') && !seen.has('tenant_id')) {
      checks.push({ column: 'tenant_id', sql: `SELECT count(*)::int AS n FROM "${t.name}" a WHERE ${scope} AND a."tenant_id" <> $1`, params: [newTenantId] });
    }
    for (const c of checks) {
      const n = await count(c.sql, c.params);
      if (n > 0) failures.push({ check: 'reference', table: `${t.name}.${c.column}`, actual: n });
    }
  }
  return failures;
}

export interface VerificationSummary {
  tables: number;
  rows: number;
  contentEqual: true;
  trialBalanceEqual: true;
  files: number;
  identity: { matched: number; created: number };
  warnings: string[];
}

interface Failure {
  check: string;
  table?: string;
  expected?: number | string;
  actual?: number | string;
}

const FETCH = 1000;

export function sortTb(rows: TrialBalanceRow[]): TrialBalanceRow[] {
  return [...rows].sort((a, b) =>
    (a.companyId ?? '').localeCompare(b.companyId ?? '') || a.accountId.localeCompare(b.accountId)
    || a.status.localeCompare(b.status) || a.basis.localeCompare(b.basis));
}

/**
 * Two in-memory JSON values are equal: same JSON text once object keys are
 * in jsonb order (arrays keep their order). A map keyed by ids comes back
 * from PostgreSQL ordered by the new ids, so key order alone is no
 * difference (U-91). `undefined` equals nothing.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  if (sa === undefined || sb === undefined) return false;
  return reorderJsonKeys(sa) === reorderJsonKeys(sb);
}

export async function verifyImport(input: VerifyInput): Promise<VerificationSummary> {
  const { client, plan, manifest, compat, idMap, newTenantId } = input;
  const failures: Failure[] = [];
  const warnings: string[] = [];
  let totalRows = 0;
  const skippedTables = new Set(compat.skippedTables);

  // a + b. Counts and content per table.
  for (const mt of manifest.tables) {
    if (skippedTables.has(mt.name)) continue;
    const t = plan.byName.get(mt.name)!;
    const scope = scopeSql(plan, mt.name, 'a');
    const n = (await client.query(`SELECT count(*)::int AS n FROM "${mt.name}" a WHERE ${scope}`, [newTenantId])).rows[0] as { n: number };
    if (n.n !== mt.rows) failures.push({ check: 'count', table: mt.name, expected: mt.rows, actual: n.n });
    totalRows += n.n;
    const tc = compat.tables.find((c) => c.table === mt.name);
    if (tc && tc.skippedColumns.length > 0) {
      warnings.push(`CONTENT_NOT_VERIFIED:${mt.name}`);
      continue;
    }
    const canonical = manifest.canonical?.[mt.name] ?? t.canonical;
    const types = new Map(mt.columns);
    const selects = canonical.map((c) => {
      const ty = types.get(c);
      if (!ty) throw new ArchiveError('ARCHIVE_CORRUPT', `The archive is damaged (canonical column ${mt.name}.${c}).`);
      return `a."${c}"::${ty} AS "${c}"`;
    });
    // jsonb columns: object keys back in jsonb order over the original ids (U-91).
    const jsonbColumns = canonical.filter((c) => isJsonbType(types.get(c)!));
    // A cleared reference is compared as the archive has it; only a value that is NULL here.
    const cleared = new Map<string, ClearedPerson[]>();
    for (const c of input.cleared) if (c.table === mt.name) cleared.set(c.rowId, [...(cleared.get(c.rowId) ?? []), c]);
    const asArchived = (line: string): string => {
      if (cleared.size === 0) return line;
      let out = line;
      for (const c of cleared.get(pkOfLine(line, t.pkColumn!)) ?? []) {
        if (topLevelField(out, c.column)?.raw === 'null') out = rewriteField(out, c.column, JSON.stringify(c.person));
      }
      return out;
    };
    const digest = digestFor(mt.pk);
    const cursor = `v_${mt.name}`;
    const sql = mt.pk === 'uuid'
      ? `SELECT row_to_json(c)::text AS j FROM (SELECT ${selects.join(', ')} FROM "${mt.name}" a WHERE ${scope}) c
         JOIN cl_idmap m ON m.new = c."${t.pkColumn}" ORDER BY m.old`
      : `SELECT row_to_json(c)::text AS j FROM (SELECT ${selects.join(', ')} FROM "${mt.name}" a WHERE ${scope}) c`;
    await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${sql}`, [newTenantId]);
    try {
      for (;;) {
        const r = await client.query(`FETCH ${FETCH} FROM ${cursor}`);
        if (r.rows.length === 0) break;
        for (const row of r.rows as Array<{ j: string }>) digest.add(reorderJsonbFields(idMap.inverse(asArchived(row.j)), jsonbColumns));
      }
    } finally {
      await client.query(`CLOSE ${cursor}`).catch(() => undefined);
    }
    const actual = digest.hex();
    if (actual !== mt.contentDigest) failures.push({ check: 'content', table: mt.name });
  }

  // c. Trial balance by company, ids mapped back, string-equal.
  const tb = await computeTrialBalance(client, newTenantId);
  const mapped = sortTb(tb.rows.map((r) => ({
    ...r,
    companyId: r.companyId ? (idMap.getOld(r.companyId) ?? r.companyId) : null,
    accountId: idMap.getOld(r.accountId) ?? r.accountId,
  })));
  const expected = sortTb(manifest.trialBalance.rows);
  if (JSON.stringify(mapped) !== JSON.stringify(expected)) failures.push({ check: 'trialBalance', expected: expected.length, actual: mapped.length });
  if (tb.totals.debit !== manifest.trialBalance.totals.debit || tb.totals.credit !== manifest.trialBalance.totals.credit) failures.push({ check: 'trialBalanceTotals' });
  const unbalanced = await countUnbalancedTransactions(client, newTenantId);
  if (unbalanced !== manifest.unbalancedTransactions) failures.push({ check: 'unbalancedTransactions', expected: manifest.unbalancedTransactions, actual: unbalanced });

  // c2. References (M1): every imported row points inside the new scope, at an allowed user or a global row.
  // The rows name the archive's own users and names-only people (identity.ts); the importer only as one of those.
  const allowedUsers = [...input.identity.matched, ...input.identity.created, ...input.identity.ghostIds];
  failures.push(...await verifyReferences(client, plan, newTenantId, allowedUsers, skippedTables));

  // c3. Re-encrypted values (M5): the stored ciphertext must decrypt to what the archive carried.
  for (const r of input.reencrypted) {
    let ok = false;
    try {
      const row = (await client.query(`SELECT "${r.column}" AS v FROM "${r.table}" WHERE "${r.pkColumn}" = $1`, [r.rowId])).rows[0] as { v: string | null } | undefined;
      ok = typeof row?.v === 'string' && row.v !== r.plain && decrypt(row.v) === r.plain;
    } catch {
      ok = false;
    }
    if (!ok) failures.push({ check: 'reencrypt', table: `${r.table}.${r.column}` });
  }

  // d. Files.
  for (const f of input.files) {
    let ok = false;
    try {
      const bytes = await f.readBack();
      ok = crypto.createHash('sha256').update(bytes).digest('hex') === f.sha256;
    } catch {
      ok = false;
    }
    if (!ok) failures.push({ check: 'file', table: f.table });
  }

  // e. Identity.
  for (const [id, before] of Object.entries(input.identity.matchedRowsBefore)) {
    if ((await userRowJson(client, id)) !== before) failures.push({ check: 'identity.matchedUnchanged', table: 'users' });
  }
  const createdSet = new Set(input.identity.created);
  const readdressed = new Set(input.identity.agentsReaddressed);
  for (const u of input.archivedUsers) {
    const newId = idMap.get(u.id) ?? u.id.toLowerCase();
    if (!createdSet.has(newId)) continue;
    const r = (await client.query(
      `SELECT row_to_json(x)::text AS j FROM (SELECT ${USERS_PROJECTION.map((c) => `u."${c}"`).join(', ')} FROM users u WHERE u.id = $1) x`,
      [newId],
    )).rows[0] as { j: string } | undefined;
    if (!r) {
      failures.push({ check: 'identity.created', table: 'users' });
      continue;
    }
    const live = JSON.parse(idMap.inverse(r.j)) as Record<string, unknown>;
    const archived = u as unknown as Record<string, unknown>;
    for (const c of USERS_PROJECTION) {
      // An agent whose address was taken here got a new one (identity.ts, mcp-backup-v1).
      if (c === 'email' && readdressed.has(newId)) {
        if (u.user_type !== 'agent' || !/^agent-[0-9a-f-]{36}@agents\.invalid$/.test(String(live[c]))) failures.push({ check: 'identity.created.email', table: 'users' });
        continue;
      }
      const a = c === 'email' ? String(archived[c]).trim().toLowerCase() : archived[c];
      const l = live[c];
      // An agent's id was already given its connection's new id in the archived row (mcp-backup-v1): compare in archive terms.
      const same = c === 'id' ? String(l).toLowerCase() === (idMap.getOld(String(a)) ?? String(a)).toLowerCase() : sameJson(l, a ?? null);
      if (!same && !(c === 'is_active' && a === null && l === true)) failures.push({ check: `identity.created.${c}`, table: 'users' });
    }
    const home = (await client.query('SELECT is_super_admin, tfa_enabled FROM users WHERE id = $1', [newId])).rows[0] as { is_super_admin: boolean; tfa_enabled: boolean };
    if (home.is_super_admin || home.tfa_enabled) failures.push({ check: 'identity.created.flags', table: 'users' });
  }
  const skippedUsers = new Set(input.identity.skipped);
  for (const a of input.archivedAccess) {
    if (skippedUsers.has(a.user_id.toLowerCase())) {
      // The user was not created (caller may not create users): no access row may exist for it.
      const r = await client.query('SELECT 1 FROM user_tenant_access WHERE user_id = $1 AND tenant_id = $2', [a.user_id.toLowerCase(), newTenantId]);
      if (r.rows.length > 0) failures.push({ check: 'identity.skippedAccess', table: 'user_tenant_access' });
      continue;
    }
    const userId = idMap.get(a.user_id) ?? a.user_id.toLowerCase();
    const r = await client.query('SELECT role, is_active FROM user_tenant_access WHERE user_id = $1 AND tenant_id = $2', [userId, newTenantId]);
    const row = r.rows[0] as { role: string; is_active: boolean } | undefined;
    if (!row) {
      // Access rows whose user was never exported are skipped by the identity step; one for a user of this install is refused.
      const exists = (await client.query('SELECT 1 FROM users WHERE id = ANY($1::uuid[])', [[userId, a.user_id]])).rows.length > 0;
      if (exists) failures.push({ check: 'identity.access', table: 'user_tenant_access' });
      continue;
    }
    // An importer whose own access is switched off in the archive owns the new company (identity.ts).
    const expected = input.identity.callerAccessAdded && userId === input.callerUserId.toLowerCase()
      ? { role: 'owner', active: true } : { role: a.role, active: a.is_active ?? true };
    if (row.role !== expected.role || row.is_active !== expected.active) failures.push({ check: 'identity.accessRole', table: 'user_tenant_access' });
  }
  const tenantRow = (await client.query('SELECT report_settings, practice_settings, share_settings, is_workspace FROM tenants WHERE id = $1', [newTenantId])).rows[0] as Record<string, unknown>;
  for (const c of ['report_settings', 'practice_settings', 'share_settings']) {
    // Both sides carry new ids (the archived row was substituted before the insert): compare them mapped back.
    // Key order follows the ids on each side, so it is normalized after mapping back (U-91).
    const live = reorderJsonKeys(idMap.inverse(JSON.stringify(tenantRow[c] ?? null)));
    const archived = reorderJsonKeys(idMap.inverse(JSON.stringify(input.archivedTenant[c] ?? null)));
    if (live !== archived) failures.push({ check: `tenant.${c}`, table: 'tenants' });
  }
  if (tenantRow['is_workspace'] !== false) failures.push({ check: 'tenant.is_workspace', table: 'tenants' });

  if (failures.length > 0) {
    const summary = [...new Set(failures.map((f) => (f.table ? `${f.check}(${f.table})` : f.check)))].slice(0, 12).join(', ');
    throw new ArchiveError('ARCHIVE_VERIFY_FAILED', `The restored data did not match the archive (${summary}); nothing was changed.`, {
      failures, tables: [...new Set(failures.map((f) => f.table).filter(Boolean))],
    });
  }
  return {
    tables: manifest.tables.length - skippedTables.size,
    rows: totalRows,
    contentEqual: true,
    trialBalanceEqual: true,
    files: input.files.length,
    identity: { matched: input.identity.matched.length, created: input.identity.created.length },
    warnings,
  };
}
