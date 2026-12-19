// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Test support for backup and restore: put a row with a value in every column
// into every table of a database, and compare two databases row by row inside
// Postgres. A table added to the schema later is covered without a change here.

import crypto from 'node:crypto';
import pg from 'pg';

interface Column { name: string; type: string; udt: string; nullable: boolean; maxLen: number | null; precision: number | null; scale: number | null }

const q = (id: string) => `"${id}"`;

export async function publicTables(c: pg.Client): Promise<string[]> {
  const r = await c.query<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'spatial_ref_sys' ORDER BY 1`);
  return r.rows.map((x) => x.t);
}

async function columnsOf(c: pg.Client, table: string): Promise<Column[]> {
  const r = await c.query(`SELECT column_name AS name, data_type AS type, udt_name AS udt, is_nullable = 'YES' AS nullable,
      character_maximum_length AS "maxLen", numeric_precision AS precision, numeric_scale AS scale
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [table]);
  return r.rows as Column[];
}

/** Values chosen to break a careless copy: microseconds, trailing zeros, quotes, line ends, JSON scalars. */
function sample(col: Column, n: number): string {
  const word = `O'Neil "q" \\ \n é${n}-${crypto.randomUUID().slice(0, 8)}`;
  switch (col.type) {
    case 'uuid': return crypto.randomUUID();
    case 'boolean': return 'true';
    case 'smallint': case 'integer': return /year/.test(col.name) ? '2026' : String((n % 28) + 1);
    case 'bigint': return col.name === 'id' ? String(900000 + n) : '9007199254740993';
    // Below 1, so it also fits the rate and percent columns; the trailing zero must survive.
    case 'numeric': return (col.scale ?? 4) > 1 ? `0.1${'2'.repeat(Math.min(col.scale ?? 4, 8) - 2)}0` : '1';
    case 'date': return '2026-03-08';
    case 'timestamp with time zone': return '2026-03-08 06:59:59.123457+00';
    case 'timestamp without time zone': return '2026-03-08 06:59:59.123457';
    case 'jsonb': case 'json': return ['"2026-02-02"', '{"b":[1,2.5,null],"a":"x\\ny"}', '[]', '12.25', 'true'][n % 5]!;
    case 'ARRAY': return col.udt === '_uuid' ? `{${crypto.randomUUID()},${crypto.randomUUID()}}` : '{"a b","c,d","e\\"f"}';
    case 'character': return 'A'.repeat(col.maxLen ?? 1);
    case 'character varying': return word.slice(0, col.maxLen ?? 60).replace(/\n$/, 'x');
    case 'text': return word;
    case 'xid8': return '7';
    default: return word;
  }
}

/** The values a CHECK or an enum allows for one column, when it is a plain list. */
async function allowedValues(c: pg.Client, table: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const r = await c.query<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE contype = 'c' AND conrelid = $1::regclass`, [`public.${q(table)}`]);
  for (const { d } of r.rows) {
    for (const m of d.matchAll(/\(*"?([a-z_0-9]+)"?\)*(?:::[a-z ]+)?\)? = ANY \(+(?:\()?ARRAY\[([^\]]*)\]/g)) {
      const first = /'((?:[^']|'')*)'|(\d+)/.exec(m[2]!);
      if (first && !out.has(m[1]!)) out.set(m[1]!, (first[1] ?? first[2])!.replace(/''/g, "'"));
    }
    for (const m of d.matchAll(/jsonb_typeof\("?([a-z_0-9]+)"?\) = '(object|array)'/g)) if (!out.has(m[1]!)) out.set(m[1]!, m[2] === 'object' ? '{"a":1}' : '[]');
    const eq = /^CHECK \(\(+"?([a-z_0-9]+)"?\)*(?:::[a-z ]+)? = '?([^')]+)'?/.exec(d);
    if (eq && !out.has(eq[1]!)) out.set(eq[1]!, eq[2]!);
  }
  return out;
}

async function enumFirst(c: pg.Client, udt: string): Promise<string | undefined> {
  const r = await c.query<{ l: string }>(`SELECT enumlabel AS l FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 ORDER BY enumsortorder LIMIT 1`, [udt]);
  return r.rows[0]?.l;
}

/** Values for tables whose own rules tie columns together or fix a format. */
export type RowOverrides = Record<string, Record<string, string | null>>;
const OVERRIDES: RowOverrides = {
  account_tax_assignments: { firm_code_id: null },
  accounts: { card_last4: '4242' },
  client_category_suggestions: { submitted_by_contact_id: null, target_kind: 'bank_feed_item', transaction_id: null },
  conditional_rules: { scope: 'tenant_user', owner_firm_id: null },
  document_drafts: { content_sha256: 'a'.repeat(64) },
  // Its CHECK is 1-12; the generic integer depends on how many tables come first.
  budget_periods: { period_index: '6' },
  firm_help_settings: { closed_dates: '{2026-12-24,2026-12-25}', weekly_hours: '{"mon":{"open":"09:00","close":"17:00"}}' },
  firm_rule_suggestion_settings: { min_clients: '5', months: '12', min_lines: '3', agreement_pct: '80', name_match_pct: '70', min_amount: '5' },
  firm_tax_codes: { code: 'FIRM:É-1', firm_id: null },
  fs_cash_flow_overrides: { grouping_id: null },
  fs_firm_profiles: { firm_id: null },
  fs_layout_templates: { firm_id: null },
  fs_report_letters: { firm_id: null },
  fs_style_presets: { firm_id: null },
  journal_lines: { is_billable: 'true', billed_status: 'unbilled', group_role: null, group_key: null, group_quantity: null, group_print_members: null },
  tax_est_account_treatments: { treatment: 'estimated_tax_payment', pct: null, payment_jurisdiction: 'OH' },
  storage_providers: { provider: 'local', config: '{}', is_active: 'true' },
  tax_est_account_treatment_splits: { pct: '50', amount: null, tax_year: null },
  tax_est_adjustments: { start_month: '1', end_month: '12' },
  tax_est_years: { farmer_gross: '{"2025":1}', itemized: '{"a":1}', hsa_coverage: '{"a":1}' },
  tax_est_persons: { sehi_eligible_months: JSON.stringify(Array(12).fill(true)) },
  tax_est_sch_ai_snapshots: { figures: '{"a":1}', period_index: '1' },
  template_transaction_lines: { credit: '0' },
};

/**
 * Insert one row into every table. Foreign keys point at a row of the parent
 * table. Returns the tables that still have no row, with the reason.
 */
export async function seedEveryTable(c: pg.Client, overrides: RowOverrides = {}, skip: string[] = []): Promise<Record<string, string>> {
  const tables = (await publicTables(c)).filter((t) => !skip.includes(t));
  const fks = (await c.query<{ child: string; cols: string[]; parent: string; pcols: string[] }>(`
    SELECT cl.relname AS child, pl.relname AS parent,
      (SELECT array_agg(a.attname::text ORDER BY k.i) FROM unnest(con.conkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n) AS cols,
      (SELECT array_agg(a.attname::text ORDER BY k.i) FROM unnest(con.confkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n) AS pcols
    FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class pl ON pl.oid = con.confrelid
    WHERE con.contype = 'f' AND con.connamespace = 'public'::regnamespace`)).rows;
  const todo = new Map(tables.map((t) => [t, 'not tried']));
  // A table that names two different rows of one parent (a group and its member).
  let secondItem = tables.includes('items');
  let n = 0;
  for (let pass = 0; pass < 12 && todo.size > 0; pass++) {
    const before = todo.size;
    for (const table of [...todo.keys()]) {
      const cols = await columnsOf(c, table);
      const allowed = await allowedValues(c, table);
      const own = fks.filter((f) => f.child === table);
      let waiting = '';
      const values = new Map<string, string | null>();
      for (const col of cols) {
        n += 1;
        const e = col.type === 'USER-DEFINED' && col.udt !== 'xid8' ? await enumFirst(c, col.udt) : undefined;
        values.set(col.name, e ?? allowed.get(col.name) ?? sample({ ...col, type: col.udt === 'xid8' ? 'xid8' : col.type }, n));
      }
      // A second key to the same parent takes the next row, so rules like "not itself" hold.
      const used = new Map<string, number>();
      for (const f of own) {
        const nullable = f.cols.every((x) => cols.find((k) => k.name === x)!.nullable);
        // The tenant's own row first, so composite and cross-checked keys agree.
        const p = await c.query<Record<string, string>>(`SELECT ${f.pcols.map((x) => `${q(x)}::text AS ${q(x)}`).join(', ')} FROM ${q(f.parent)} ORDER BY 1 LIMIT 5`);
        const at = f.pcols.length === 1 ? Math.min(used.get(f.parent) ?? 0, p.rows.length - 1) : 0;
        used.set(f.parent, at + 1);
        if (p.rows.length === 0) {
          // A missing parent: leave a nullable key empty only when nothing else can fill it (a cycle or itself).
          if (nullable && (f.parent === table || pass > 5)) for (const x of f.cols) values.set(x, null);
          else waiting = `waits for ${f.parent}`;
          continue;
        }
        f.cols.forEach((x, i) => values.set(x, p.rows[at]![f.pcols[i]!]!));
      }
      const tenant = cols.find((x) => x.name === 'tenant_id' && x.type === 'uuid');
      if (tenant && !own.some((f) => f.cols.includes('tenant_id'))) {
        const t = await c.query<{ id: string }>('SELECT id::text AS id FROM tenants LIMIT 1');
        if (t.rows[0]) values.set('tenant_id', t.rows[0].id); else waiting ||= 'waits for tenants';
      }
      for (const [k, v] of Object.entries({ ...OVERRIDES[table], ...overrides[table] })) if (values.has(k)) values.set(k, v);
      if (waiting) { todo.set(table, waiting); continue; }
      const names = [...values.keys()];
      try {
        await c.query(`INSERT INTO ${q(table)} (${names.map(q).join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, [...values.values()]);
        if (table === 'items' && secondItem) secondItem = false; else todo.delete(table);
      } catch (err) {
        const e = err as { message: string; constraint?: string };
        const def = e.constraint ? (await c.query<{ d: string }>('SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1 LIMIT 1', [e.constraint])).rows[0]?.d : undefined;
        todo.set(table, `${e.message}${def ? ` :: ${def}` : ''}`);
      }
    }
    if (todo.size === before && pass > 6) break;
  }
  return Object.fromEntries(todo);
}

/** Per table: the row count and a hash of every row as Postgres prints it, whatever the order. */
export async function tableDigests(c: pg.Client): Promise<Record<string, { rows: number; digest: string }>> {
  const out: Record<string, { rows: number; digest: string }> = {};
  await c.query(`SET TIME ZONE 'UTC'`);
  for (const t of await publicTables(c)) {
    const r = await c.query<{ n: string; d: string }>(`SELECT count(*) AS n, coalesce(md5(string_agg(h, '' ORDER BY h)), '') AS d FROM (SELECT md5(x::text) AS h FROM ${q(t)} x) s`);
    out[t] = { rows: Number(r.rows[0]!.n), digest: r.rows[0]!.d };
  }
  return out;
}

/** The rows of a table that are in `a` and not, exactly, in `b` (as text, a few). */
export async function missingRows(a: pg.Client, b: pg.Client, table: string, limit = 2): Promise<string[]> {
  const rows = async (c: pg.Client) => (await c.query<{ r: string }>(`SELECT to_jsonb(x)::text AS r FROM ${q(table)} x`)).rows.map((x) => x.r);
  const have = new Set(await rows(b));
  return (await rows(a)).filter((r) => !have.has(r)).slice(0, limit);
}
