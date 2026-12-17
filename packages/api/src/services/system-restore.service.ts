// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Database restore for disaster-recovery bundles.
//
//   1. Tables go in foreign-key order (from the LIVE database's own graph),
//      parents first, a batch of rows at a time.
//   2. A batch that fails is split until the row that fails is alone; rows
//      that fail are tried again after the other tables (cycles, rows that
//      point at a later row), until a pass makes no progress.
//   3. The backup wins over the factory rows a new server already has; factory
//      rows the backup does not know stay.
//   4. Every row is read back and compared with the backup before the caller
//      commits.
//   5. Whatever could not be restored is in the report. Nothing is swallowed.
//
// Rows are read from disk (dump-reader), so the size of the backup does not
// matter for memory.

import crypto from 'crypto';
import path from 'path';
import { sql, type SQL } from 'drizzle-orm';
import type { db as DbType, DbOrTx } from '../db/index.js';
import { CredentialWalker, deriveStorageKey } from './credential-walker.js';
import { RowSpool } from './dump-reader.js';

type Db = Pick<typeof DbType, 'execute'>;

const MAX_RESTORE_PASSES = 10;
const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

/** Tables that describe one installation, not its books. Their rows are left out on purpose. */
export const INSTALL_LOCAL_TABLES: Record<string, string> = {
  change_feed: 'Change numbers of the old database server (transaction ids), kept 7 days; they mean nothing on another one.',
  change_feed_state: 'Same. A new epoch is started instead, so every client reloads.',
  desktop_maintenance: 'A maintenance hold of the old installation; restoring it would lock the new one.',
};

/**
 * Tables a new server fills by itself (migrations and startup). Which factory
 * rows make way for the backup's rows: `all`, or those that match a row of the
 * backup by this condition (t = factory row, b = backup row). Equal plain unique
 * keys always count, listed or not.
 */
const FACTORY_ROWS: Record<string, 'all' | string> = {
  // No natural key; startup adds whatever is missing again.
  payroll_provider_templates: 'all',
  ai_prompt_templates: 'all',
  // One row of settings: a second one could hide the real one.
  ai_config: 'all',
  // The firm's letters of a type are the whole set; a factory letter beside them would be a duplicate.
  report_letters: 't.letter_type = b.letter_type',
  tax_est_adjustment_types:
    "t.code = b.code OR (lower(t.name) = lower(b.name) AND t.firm_id IS NOT DISTINCT FROM b.firm_id)",
};

export interface TableRestoreStats {
  attempted: number;
  inserted: number;
  /** Rows not inserted because the database already had a row with the same key. A loss: reported as such. */
  conflicts: number;
  failed: number;
  sampleErrors: string[];
  /** Read back after the insert and equal to the backup. */
  verified: boolean;
}

export interface RestoreReport {
  perTable: Record<string, TableRestoreStats>;
  totals: { attempted: number; inserted: number; conflicts: number; failed: number };
  /** Tables that were part of an FK cycle (ordering best-effort, the passes cover them). */
  orderingCycles: string[];
  passes: number;
  /** Tables left out on purpose that had rows, with the reason. */
  leftOut: Record<string, string>;
  /** Columns (table.column) with values in the backup that this version does not have. */
  unknownColumns: string[];
  /** Tables whose rows read back differently from the backup. */
  mismatched: string[];
}

/** True when every row of the backup is in the database, proven by reading it back. */
export function restoredInFull(r: RestoreReport): boolean {
  return r.totals.failed === 0 && r.totals.conflicts === 0 && r.unknownColumns.length === 0 && r.mismatched.length === 0;
}

/** What was and was not restored, in words. */
export function rowsOutcome(rep: RestoreReport, bundle: { metadata: unknown; rows: RowSpool }, isSystem: boolean): { complete: boolean; warnings: string[]; view: Record<string, unknown> } {
  const warnings: string[] = [];
  if (rep.totals.failed > 0) warnings.push(`${rep.totals.failed} row(s) could not be restored — see tables report`);
  if (rep.totals.conflicts > 0) warnings.push(`${rep.totals.conflicts} row(s) were left out because another row with the same key was already there — see tables report`);
  if (rep.unknownColumns.length > 0) warnings.push(`This version has no place for some values of the backup: ${rep.unknownColumns.join(', ')}. Was the backup made by a newer version? Update this server and restore again.`);
  const unread = rep.mismatched.filter((t) => rep.perTable[t]!.failed === 0 && rep.perTable[t]!.conflicts === 0);
  if (unread.length > 0) warnings.push(`These tables read back differently from the backup: ${unread.join(', ')}`);
  const m = bundle.metadata as { tenant_count?: number; user_count?: number; transaction_count?: number };
  const said: Array<[string, unknown, number]> = isSystem
    ? [['companies', m.tenant_count, bundle.rows.count('tenants')], ['users', m.user_count, bundle.rows.count('users')], ['transactions', m.transaction_count, bundle.rows.count('transactions')]]
    : [['transactions', m.transaction_count, bundle.rows.count('transactions')]];
  let countsAgree = true;
  for (const [what, expected, held] of said) {
    if (typeof expected === 'number' && expected !== held) { countsAgree = false; warnings.push(`The backup was made with ${expected} ${what} but holds ${held}`); }
  }
  return {
    complete: restoredInFull(rep) && countsAgree,
    warnings,
    view: {
      totals: rep.totals,
      passes: rep.passes,
      verified: rep.mismatched.length === 0,
      leftOut: rep.leftOut,
      failures: Object.fromEntries(
        Object.entries(rep.perTable)
          .filter(([, t]) => t.failed > 0 || t.conflicts > 0)
          .map(([t, r]) => [t, { failed: r.failed, conflicts: r.conflicts, sampleErrors: r.sampleErrors }]),
      ),
    },
  };
}

/** Postgres's own message. The wrapper's message holds the query with its values (people's data). */
function reason(err: unknown): string {
  const cause = (err as { cause?: unknown } | null)?.cause;
  const e = cause instanceof Error ? cause : err;
  return e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300);
}

async function inSavepoint<T>(dbi: Db, work: () => Promise<T>): Promise<T> {
  await dbi.execute(sql.raw('SAVEPOINT restore_step'));
  try {
    const out = await work();
    await dbi.execute(sql.raw('RELEASE SAVEPOINT restore_step'));
    return out;
  } catch (err) {
    await dbi.execute(sql.raw('ROLLBACK TO SAVEPOINT restore_step'));
    await dbi.execute(sql.raw('RELEASE SAVEPOINT restore_step'));
    throw err;
  }
}

interface LiveColumn { name: string; jsonRequired: boolean }

async function liveColumns(dbi: Db): Promise<Map<string, LiveColumn[]>> {
  const res = await dbi.execute(sql`
    SELECT c.table_name, c.column_name, c.data_type IN ('json', 'jsonb') AND c.is_nullable = 'NO' AS json_required
    FROM information_schema.columns c
    JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
    ORDER BY c.table_name, c.ordinal_position`);
  const out = new Map<string, LiveColumn[]>();
  for (const r of res.rows as Array<{ table_name: string; column_name: string; json_required: boolean }>) {
    const list = out.get(r.table_name);
    const col = { name: r.column_name, jsonRequired: r.json_required };
    if (list) list.push(col); else out.set(r.table_name, [col]);
  }
  return out;
}

const cols = (names: string[], alias?: string): SQL =>
  sql.join(names.map((c) => (alias ? sql`${sql.identifier(alias)}.${sql.identifier(c)}` : sql.identifier(c))), sql`, `);

/** The rows of a batch as Postgres itself reads them: every column type, arrays and JSON values included. */
function asRows(table: string, columns: LiveColumn[], batch: string[]): SQL {
  // A NOT NULL json column that exported null held the JSON value null.
  const list = sql.join(columns.map((c) => (c.jsonRequired
    ? sql`COALESCE(j.${sql.identifier(c.name)}, 'null') AS ${sql.identifier(c.name)}`
    : sql`j.${sql.identifier(c.name)}`)), sql`, `);
  return sql`SELECT ${list} FROM json_populate_recordset(NULL::public.${sql.identifier(table)}, ${`[${batch.join(',')}]`}::json) j`;
}

/** An order-independent sum over whole rows: equal sums mean equal rows. */
const rowSum = (names: string[], alias: string): SQL =>
  sql`COALESCE(sum(hashtextextended(ROW(${cols(names, alias)})::text, 0)::numeric), 0)::text`;

class TableLoader {
  /** Sum over the backup's rows that went in, per set of columns. */
  private readonly expected = new Map<string, { columns: string[]; sum: bigint }>();

  constructor(
    private readonly dbi: Db,
    private readonly table: string,
    private readonly live: LiveColumn[],
    private readonly stats: TableRestoreStats,
    private retry: RowSpool,
    private readonly unknown: Set<string>,
  ) {}

  /** Rows of one batch, split where their column sets differ (older versions exported fewer columns). */
  async load(batch: string[]): Promise<void> {
    let run: string[] = [];
    let runKeys = '';
    for (const json of batch) {
      const row = JSON.parse(json) as Record<string, unknown>;
      const keys = Object.keys(row).join(',');
      if (keys !== runKeys && run.length > 0) { await this.insert(run, runKeys); run = []; }
      if (keys !== runKeys) runKeys = keys;
      for (const k of Object.keys(row)) {
        if (row[k] !== null && !this.live.some((c) => c.name === k)) this.unknown.add(`${this.table}.${k}`);
      }
      run.push(json);
    }
    if (run.length > 0) await this.insert(run, runKeys);
  }

  private group(keys: string): { columns: string[]; sum: bigint } {
    let g = this.expected.get(keys);
    if (!g) {
      const have = new Set(keys.split(','));
      g = { columns: this.live.filter((c) => have.has(c.name)).map((c) => c.name), sum: 0n };
      this.expected.set(keys, g);
    }
    return g;
  }

  private async insert(rows: string[], keys: string): Promise<void> {
    const g = this.group(keys);
    if (g.columns.length === 0) { this.stats.failed += rows.length; this.stats.sampleErrors.push('no known columns'); return; }
    const columns = this.live.filter((c) => g.columns.includes(c.name));
    let problem: unknown;
    try {
      const done = await inSavepoint(this.dbi, async () => {
        const res = await this.dbi.execute(sql`
          WITH b AS MATERIALIZED (${asRows(this.table, columns, rows)}),
          i AS (INSERT INTO public.${sql.identifier(this.table)} (${cols(g.columns)}) SELECT ${cols(g.columns, 'b')} FROM b
                ON CONFLICT DO NOTHING RETURNING 1)
          SELECT (SELECT count(*) FROM i)::int AS inserted, (SELECT ${rowSum(g.columns, 'b')} FROM b) AS sum`);
        const r = res.rows[0] as { inserted: number; sum: string };
        if (r.inserted !== rows.length) throw new ConflictError();
        return r;
      });
      this.stats.inserted += done.inserted;
      g.sum += BigInt(done.sum);
      return;
    } catch (err) {
      problem = err;
    }
    if (rows.length > 1) {
      const half = rows.length >> 1;
      await this.insert(rows.slice(0, half), keys);
      await this.insert(rows.slice(half), keys);
      return;
    }
    if (problem instanceof ConflictError) {
      this.stats.conflicts += 1;
      this.note('a row with the same key is already there');
      return;
    }
    this.note(reason(problem));
    await this.retry.add(this.table, Buffer.from(rows[0]!));
  }

  private note(error: string): void {
    if (this.stats.sampleErrors.length < 3 && !this.stats.sampleErrors.includes(error)) this.stats.sampleErrors.push(error);
  }

  /** Remember the factory rows that stay, so the read-back does not count them. */
  async keepFactoryRows(): Promise<void> {
    this.factory = (await this.dbi.execute(sql`SELECT count(*)::int AS n FROM public.${sql.identifier(this.table)}`)).rows[0] as { n: number };
    if (this.factory.n === 0) return;
    await this.dbi.execute(sql`CREATE TEMP TABLE ${this.keptName} ON COMMIT DROP AS SELECT * FROM public.${sql.identifier(this.table)}`);
    this.kept = true;
  }
  private factory = { n: 0 };
  private kept = false;
  private get keptName(): SQL { return sql`pg_temp.${sql.identifier(`kept_${this.table}`.slice(0, 60))}`; }

  /** The same table in a later pass: rows that fail again go to `retry`. */
  into(retry: RowSpool): this { this.retry = retry; return this; }

  /** Every row of the backup, read back from the table, equals what the backup says. */
  async verify(): Promise<boolean> {
    const groups = [...this.expected.values()].filter((g) => g.columns.length > 0);
    let ok = true;
    const count = (await this.dbi.execute(sql`SELECT count(*)::int AS n FROM public.${sql.identifier(this.table)}`)).rows[0] as { n: number };
    if (count.n !== this.factory.n + this.stats.inserted) ok = false;
    // Rows of one column set can be summed over the whole table. With several
    // sets (a mix no version writes today) the sets cannot be told apart
    // again, and the count has to do.
    if (ok && groups.length === 1) {
      const g = groups[0]!;
      const sum = async (from: SQL) => BigInt(((await this.dbi.execute(sql`SELECT ${rowSum(g.columns, 't')} AS sum FROM ${from} t`)).rows[0] as { sum: string }).sum);
      let have = await sum(sql`public.${sql.identifier(this.table)}`);
      if (this.kept) have -= await sum(this.keptName);
      ok = have === g.sum;
    }
    if (this.kept) await this.dbi.execute(sql`DROP TABLE ${this.keptName}`);
    return ok;
  }
}

class ConflictError extends Error {}

/** FK edges (child → parent) between public-schema tables, from the live DB. */
export async function getPublicFkEdges(dbi: Db): Promise<Array<{ child: string; parent: string }>> {
  const res = await dbi.execute(sql`
    SELECT DISTINCT conrelid::regclass::text AS child, confrelid::regclass::text AS parent
    FROM pg_constraint
    WHERE contype = 'f' AND connamespace = 'public'::regnamespace
  `);
  return (res.rows as { child: string; parent: string }[])
    .filter((e) => IDENT_RE.test(e.child) && IDENT_RE.test(e.parent) && e.child !== e.parent);
}

/**
 * Kahn's algorithm, parents first, alphabetical tie-break for determinism.
 * Tables caught in an FK cycle come back in `cyclic` and are appended
 * alphabetically — the multi-pass fixpoint in restoreDatabaseSections
 * resolves their rows.
 */
export function topoOrderTables(
  tables: string[],
  edges: Array<{ child: string; parent: string }>,
): { order: string[]; cyclic: string[] } {
  const inSet = new Set(tables);
  const dependsOn = new Map<string, Set<string>>(); // child -> parents (within set)
  const children = new Map<string, Set<string>>(); // parent -> children (within set)
  for (const t of tables) dependsOn.set(t, new Set());
  for (const e of edges) {
    if (!inSet.has(e.child) || !inSet.has(e.parent)) continue;
    dependsOn.get(e.child)!.add(e.parent);
    if (!children.has(e.parent)) children.set(e.parent, new Set());
    children.get(e.parent)!.add(e.child);
  }

  const order: string[] = [];
  let ready = tables.filter((t) => dependsOn.get(t)!.size === 0).sort();
  const done = new Set<string>();
  while (ready.length > 0) {
    const next = ready.shift()!;
    order.push(next);
    done.add(next);
    const newlyReady: string[] = [];
    for (const child of children.get(next) ?? []) {
      const deps = dependsOn.get(child)!;
      deps.delete(next);
      if (deps.size === 0 && !done.has(child)) newlyReady.push(child);
    }
    if (newlyReady.length > 0) ready = [...ready, ...newlyReady].sort();
  }

  const cyclic = tables.filter((t) => !done.has(t)).sort();
  return { order: [...order, ...cyclic], cyclic };
}

async function uniqueKeys(dbi: Db, table: string): Promise<string[][]> {
  const res = await dbi.execute(sql`
    SELECT (SELECT array_agg(a.attname::text ORDER BY k.i) FROM unnest(x.indkey::int2[]) WITH ORDINALITY k(n, i)
              JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.n) AS cols
    FROM pg_index x
    WHERE x.indrelid = ${`public.${table}`}::regclass AND x.indisunique AND x.indexprs IS NULL AND x.indpred IS NULL`);
  return (res.rows as Array<{ cols: string[] }>).map((r) => r.cols);
}

/** Factory rows make way for the backup's version of them. */
async function clearFactoryRows(dbi: Db, rows: RowSpool, table: string, live: LiveColumn[]): Promise<void> {
  const some = await dbi.execute(sql`SELECT 1 FROM public.${sql.identifier(table)} LIMIT 1`);
  if (some.rows.length === 0) return;
  const rule = FACTORY_ROWS[table];
  if (rule === 'all') { await dbi.execute(sql`DELETE FROM public.${sql.identifier(table)}`); return; }
  const ways = (await uniqueKeys(dbi, table)).map((k) => sql`(${sql.join(k.map((c) => sql`t.${sql.identifier(c)} = b.${sql.identifier(c)}`), sql` AND `)})`);
  if (rule) ways.push(sql`(${sql.raw(rule)})`);
  if (ways.length === 0) return;
  const match = sql.join(ways, sql` OR `);
  for await (const batch of rows.batches(table)) {
    await dbi.execute(sql`DELETE FROM public.${sql.identifier(table)} t USING (${asRows(table, live, batch)}) b WHERE ${match}`);
  }
}

/** User triggers stamp, count and log edits. Restoring is not an edit: the stamps come from the backup. */
async function setTriggers(dbi: Db, tables: string[], on: boolean): Promise<void> {
  const res = await dbi.execute(sql`
    SELECT DISTINCT c.relname AS t FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
    WHERE NOT g.tgisinternal AND c.relnamespace = 'public'::regnamespace`);
  const have = new Set((res.rows as Array<{ t: string }>).map((r) => r.t));
  for (const t of tables) {
    if (have.has(t)) await dbi.execute(sql`ALTER TABLE public.${sql.identifier(t)} ${sql.raw(on ? 'ENABLE' : 'DISABLE')} TRIGGER USER`);
  }
}

/**
 * Restore the rows of an opened backup. MUST run inside a transaction: the
 * caller commits only when this returns, so a crash or a lost connection
 * leaves the database as empty as it was and the restore can simply be run
 * again. `workDir` holds one temporary file for rows that have to be retried.
 */
export async function restoreRows(dbi: Db, rows: RowSpool, workDir: string): Promise<RestoreReport> {
  const live = await liveColumns(dbi);
  const unknown = new Set<string>();
  const report: RestoreReport = {
    perTable: {}, totals: { attempted: 0, inserted: 0, conflicts: 0, failed: 0 },
    orderingCycles: [], passes: 0, leftOut: {}, unknownColumns: [], mismatched: [],
  };
  const tables: string[] = [];
  for (const t of rows.names()) {
    const n = rows.count(t);
    if (n === 0) continue;
    if (INSTALL_LOCAL_TABLES[t]) { report.leftOut[t] = INSTALL_LOCAL_TABLES[t]!; continue; }
    report.perTable[t] = { attempted: n, inserted: 0, conflicts: 0, failed: 0, sampleErrors: [], verified: false };
    if (live.has(t)) tables.push(t);
    else { report.perTable[t]!.failed = n; report.perTable[t]!.sampleErrors.push('this version has no such table'); }
  }
  const { order, cyclic } = topoOrderTables(tables, await getPublicFkEdges(dbi));
  report.orderingCycles = cyclic;

  await setTriggers(dbi, order, false);
  // Children first, so a factory row that other factory rows use can go too.
  for (const t of [...order].reverse()) await clearFactoryRows(dbi, rows, t, live.get(t)!);

  const loaders = new Map<string, TableLoader>();
  const spool = () => RowSpool.create(path.join(workDir, `.kis-books-restore-${crypto.randomUUID()}.tmp`));
  let source = rows;
  let retry = await spool();
  const verifyLater = new Set<string>();
  try {
    for (let pass = 1; pass <= MAX_RESTORE_PASSES; pass++) {
      report.passes = pass;
      const waiting = source === rows ? -1 : source.total();
      for (const t of order) {
        if (source.count(t) === 0) continue;
        const stats = report.perTable[t]!;
        const loader = new TableLoader(dbi, t, live.get(t)!, stats, retry, unknown);
        if (pass === 1) { await loader.keepFactoryRows(); loaders.set(t, loader); }
        const l = pass === 1 ? loader : loaders.get(t)!.into(retry);
        for await (const batch of source.batches(t)) await l.load(batch);
        if (retry.count(t) === 0 && pass === 1) stats.verified = await l.verify();
        else { verifyLater.add(t); }
      }
      await retry.flush();
      if (source !== rows) await source.dispose();
      source = retry;
      retry = await spool();
      if (source.total() === 0 || source.total() === waiting) break;
    }
    for (const t of source.names()) report.perTable[t]!.failed += source.count(t);
    for (const t of verifyLater) report.perTable[t]!.verified = await loaders.get(t)!.verify();
  } finally {
    await retry.dispose();
    if (source !== rows) await source.dispose();
  }

  await finishDerivedRows(dbi, rows);
  await setTriggers(dbi, order, true);

  for (const [t, s] of Object.entries(report.perTable)) {
    if (s.failed === 0 && s.conflicts === 0) s.sampleErrors = [];
    if (live.has(t) && !s.verified) report.mismatched.push(t);
    report.totals.attempted += s.attempted;
    report.totals.inserted += s.inserted;
    report.totals.conflicts += s.conflicts;
    report.totals.failed += s.failed;
  }
  report.unknownColumns = [...unknown].sort();
  return report;
}

/** Rows the triggers would have kept up, for backups older than the tables that hold them. */
async function finishDerivedRows(dbi: Db, rows: RowSpool): Promise<void> {
  if (rows.count('gl_version_stamps') === 0) {
    await dbi.execute(sql`
      INSERT INTO gl_version_stamps (tenant_id, company_id, counter, updated_at)
      SELECT DISTINCT tenant_id, COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid), 1, now() FROM transactions
      ON CONFLICT (tenant_id, company_id) DO NOTHING`);
  }
  await dbi.execute(sql`DELETE FROM change_feed`);
  await dbi.execute(sql`UPDATE change_feed_state SET epoch = gen_random_uuid() WHERE id = 1`);
}

/**
 * Resync every column-owned sequence to the max of its column. Restored rows
 * arrive with their original ids, but a plain INSERT does not advance the
 * table's serial/identity sequence — so the first post-restore write to a
 * serial-PK table (audit_log on the very first login, for instance) collides
 * with a restored id and fails with duplicate-key. Iterating pg_depend covers
 * every owned sequence generically, so a future serial table cannot
 * reintroduce the bug. Idempotent; safe on tables with zero rows.
 */
export async function resyncOwnedSequences(dbi: Db): Promise<void> {
  await dbi.execute(sql`
    DO $$
    DECLARE r RECORD;
    BEGIN
      FOR r IN
        -- Schema-qualify both sides: owned sequences are not limited to
        -- public (drizzle's own __drizzle_migrations lives in the drizzle
        -- schema), and an unqualified name would resolve via search_path.
        SELECT seqns.nspname AS seqschema, seq.relname AS seqname,
               tabns.nspname AS tabschema, tab.relname AS tabname,
               attr.attname AS colname
        FROM pg_class seq
        JOIN pg_namespace seqns ON seqns.oid = seq.relnamespace
        JOIN pg_depend d ON d.objid = seq.oid AND d.deptype = 'a'
        JOIN pg_class tab ON d.refobjid = tab.oid
        JOIN pg_namespace tabns ON tabns.oid = tab.relnamespace
        JOIN pg_attribute attr ON attr.attrelid = tab.oid AND attr.attnum = d.refobjsubid
        WHERE seq.relkind = 'S'
      LOOP
        -- Resync each sequence in its OWN subtransaction (the inner BEGIN …
        -- EXCEPTION block). Bumping a sequence to its column's max is a
        -- best-effort convenience so post-restore inserts don't collide with
        -- restored ids — it must NEVER be able to abort the whole DR restore.
        -- A single un-settable sequence (e.g. a value out of the sequence's
        -- bounds, or a column type that can't feed setval) previously rolled
        -- back the entire restore. Now it is logged and skipped so the rest of
        -- the restore stands, and the WARNING names the exact culprit + reason.
        BEGIN
          EXECUTE format(
            'SELECT setval(%L, GREATEST(COALESCE((SELECT MAX(%I) FROM %I.%I), 0), 1), COALESCE((SELECT MAX(%I) FROM %I.%I), 0) > 0)',
            quote_ident(r.seqschema) || '.' || quote_ident(r.seqname),
            r.colname, r.tabschema, r.tabname,
            r.colname, r.tabschema, r.tabname
          );
        EXCEPTION WHEN OTHERS THEN
          RAISE WARNING 'resyncOwnedSequences: skipped %.% (owned by %.%.%): % (SQLSTATE %)',
            r.seqschema, r.seqname, r.tabschema, r.tabname, r.colname, SQLERRM, SQLSTATE;
        END;
      END LOOP;
    END $$;
  `);
}

// ─── Truthful post-restore checklist ────────────────────────────────

export interface ChecklistItem {
  /** `error` = the operator will be locked out unless they act (shown red, never green). */
  status: 'ok' | 'warning' | 'error';
  message: string;
}

export interface UndecryptableTotpUser {
  email: string;
  isSuperAdmin: boolean;
}

/**
 * Users whose TOTP (authenticator-app) secret cannot be decrypted with THIS
 * server's PLAID_ENCRYPTION_KEY. After a cross-host restore (or a restore
 * of a pre-key-rotation bundle) every one of them is locked out at the 2FA
 * step: the login accepts their password and then rejects every code. This
 * is the single most dangerous restore outcome — the super admin is usually
 * among them — so the restore surfaces it explicitly instead of leaving it
 * to be discovered at the login screen.
 */
export async function findUndecryptableTotpUsers(dbi: Db): Promise<UndecryptableTotpUser[]> {
  let rows: { email: string; is_super_admin: boolean | null; secret: string }[] = [];
  try {
    const res = await dbi.execute(sql`
      SELECT email, is_super_admin, tfa_totp_secret_encrypted AS secret
      FROM users
      WHERE tfa_enabled = true
        AND tfa_totp_verified = true
        AND tfa_totp_secret_encrypted IS NOT NULL
        AND tfa_totp_secret_encrypted <> ''
      ORDER BY is_super_admin DESC, email ASC
    `);
    rows = res.rows as typeof rows;
  } catch {
    return [];
  }
  if (rows.length === 0) return [];
  const { decrypt } = await import('../utils/encryption.js');
  const { looksLikeCiphertext } = await import('./tfa.service.js');
  const locked: UndecryptableTotpUser[] = [];
  for (const row of rows) {
    // Pre-hardening rows stored the raw base32 secret; those still verify.
    if (!looksLikeCiphertext(row.secret)) continue;
    try {
      decrypt(row.secret);
    } catch {
      locked.push({ email: row.email, isSuperAdmin: row.is_super_admin === true });
    }
  }
  return locked;
}

/** Opens every stored credential with this server's key; names the columns that hold some it cannot open. */
export async function checkStoredCredentials(dbi: Db): Promise<{ readable: number; unreadable: string[] }> {
  const key = process.env['PLAID_ENCRYPTION_KEY'];
  if (!key) return { readable: 0, unreadable: [] };
  const current = deriveStorageKey(key);
  // Same key on both sides and nothing applied: this only counts.
  const walker = new CredentialWalker(current, current, false);
  await walker.database(dbi as DbOrTx);
  return {
    readable: walker.report.totals.current,
    unreadable: Object.entries(walker.report.perSite).filter(([, n]) => n.unreadable > 0).map(([site]) => site).sort(),
  };
}

async function firstRow(dbi: Db, q: ReturnType<typeof sql>): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await dbi.execute(q);
    return (res.rows as Record<string, unknown>[])[0];
  } catch {
    return undefined;
  }
}

/**
 * Build the post-restore checklist from what was ACTUALLY restored, instead
 * of the previous hardcoded "not configured" literals that ignored the data.
 */
export async function buildRestoreChecklist(dbi: Db): Promise<Record<string, ChecklistItem>> {
  const checklist: Record<string, ChecklistItem> = {};

  const smtp = await firstRow(dbi, sql`SELECT value FROM system_settings WHERE key = 'smtp_host'`);
  checklist['smtp'] = smtp?.['value']
    ? { status: 'ok', message: 'SMTP settings restored' }
    : { status: 'warning', message: 'SMTP not configured — email features unavailable' };

  // WHERE client_id_encrypted IS NOT NULL: getOrCreateConfig() can leave a
  // bare settings row (all credentials NULL) that would otherwise win the
  // LIMIT 1 by heap order and mask a real configured row after a restore.
  const plaid = await firstRow(dbi, sql`SELECT client_id_encrypted FROM plaid_config WHERE client_id_encrypted IS NOT NULL LIMIT 1`);
  checklist['plaid'] = plaid?.['client_id_encrypted']
    ? { status: 'ok', message: 'Plaid configuration restored' }
    : { status: 'warning', message: 'Plaid not configured — bank feeds unavailable' };

  const ai = await firstRow(dbi, sql`
    SELECT anthropic_api_key_encrypted, openai_api_key_encrypted, gemini_api_key_encrypted,
           openai_compat_api_key_encrypted, glm_ocr_api_key_encrypted, ollama_base_url
    FROM ai_config LIMIT 1
  `);
  checklist['ai'] = ai && Object.values(ai).some((v) => v)
    ? { status: 'ok', message: 'AI configuration restored' }
    : { status: 'warning', message: 'AI not configured — AI features unavailable' };

  const sms = await firstRow(dbi, sql`
    SELECT sms_twilio_account_sid_encrypted, sms_textlink_api_key_encrypted FROM tfa_config LIMIT 1
  `);
  checklist['sms'] = sms && Object.values(sms).some((v) => v)
    ? { status: 'ok', message: 'SMS provider settings restored' }
    : { status: 'warning', message: 'SMS not configured — text-message features unavailable' };

  // Try every stored credential with this server's key. After a restore on
  // another server nothing opens until the original recovery key is entered:
  // bank feeds, the off-site backup and authenticator codes all fail.
  const credentials = await checkStoredCredentials(dbi);
  if (credentials.unreadable.length > 0) {
    checklist['encryption'] = {
      status: 'warning',
      message:
        'Some restored credentials were encrypted with the old server’s key and cannot be read here. Enter the original recovery key, or type those credentials in again',
    };
  } else if (credentials.readable > 0) {
    checklist['encryption'] = { status: 'ok', message: 'Restored credentials decrypt with this server’s key' };
  }
  // The off-site backup would fail next, leaving no protection against a second loss.
  if (credentials.unreadable.some((site) => site.startsWith('system_settings.') || site === 'storage_providers.config')) {
    checklist['offsite_backup'] = {
      status: 'error',
      message:
        'Scheduled backups cannot run yet: the backup passphrase or the off-site / file-storage keys cannot be read on this server. Enter the original recovery key, or enter them again in Admin → System.',
    };
  }

  const users = await firstRow(dbi, sql`SELECT COUNT(*)::int AS cnt FROM users`);
  const tenants = await firstRow(dbi, sql`SELECT COUNT(*)::int AS cnt FROM tenants`);
  const userCount = Number(users?.['cnt'] ?? 0);
  checklist['users'] = userCount > 0
    ? { status: 'ok', message: `${userCount} user accounts restored` }
    : { status: 'warning', message: 'No user accounts in this backup — create an admin account to access the restored data' };
  checklist['tenants'] = { status: 'ok', message: `${Number(tenants?.['cnt'] ?? 0)} companies restored` };

  // Authenticator (TOTP) secrets live in users.tfa_totp_secret_encrypted
  // under PLAID_ENCRYPTION_KEY. The credential probe above never samples the
  // users table, so a cross-host restore could report green while every
  // 2FA user — the super admin included — was locked out at the code step.
  const lockedTotp = await findUndecryptableTotpUsers(dbi);
  if (lockedTotp.length > 0) {
    const admins = lockedTotp.filter((u) => u.isSuperAdmin).map((u) => u.email);
    checklist['tfa'] = {
      status: 'error',
      message:
        `${lockedTotp.length} user(s) with authenticator-app 2FA cannot sign in: their TOTP secrets were encrypted ` +
        `under a different PLAID_ENCRYPTION_KEY${admins.length ? ` (super admin: ${admins.join(', ')})` : ''}. ` +
        'Enter your original recovery key below to re-encrypt them, or run scripts/disable-2fa.ts for the affected accounts.',
    };
  }

  return checklist;
}
