// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-340: migration 0306 adds invoice_templates.form_type and design,
// customer_statements.layout_id, and rebuilds the one-default index per
// company and form type (form-layouts-v2). The rollback archives the other
// forms' layouts, restores the one-default-per-company index and drops the
// additions; the forward migration is idempotent. Every rollback runs inside
// a database transaction that is rolled back, so the rest of the suite never
// sees the old schema.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { db, type Tx } from '../db/index.js';

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const FORWARD = '0306_form_layouts.sql';
const ROLLBACK = '0306_form_layouts.rollback.sql';

async function run(tx: Tx, file: string): Promise<void> {
  const text = readFileSync(path.join(MIGRATIONS, file), 'utf8');
  for (const stmt of text.split('--> statement-breakpoint')) {
    const body = stmt.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim();
    if (body) await tx.execute(sql.raw(body));
  }
}

async function hasColumn(tx: Tx, table: string, column: string): Promise<boolean> {
  const r = await tx.execute(sql`SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}`);
  return r.rows.length > 0;
}

async function defaultIndex(tx: Tx): Promise<string | null> {
  const r = await tx.execute(sql`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'uq_invoice_templates_company_default'`);
  return (r.rows[0] as { indexdef?: string } | undefined)?.indexdef ?? null;
}

class RolledBack extends Error {}

async function inRolledBackTx(fn: (tx: Tx) => Promise<void>): Promise<void> {
  await expect(db.transaction(async (tx) => {
    await fn(tx);
    throw new RolledBack('rollback');
  })).rejects.toBeInstanceOf(RolledBack);
}

async function added(tx: Tx) {
  return {
    formType: await hasColumn(tx, 'invoice_templates', 'form_type'),
    design: await hasColumn(tx, 'invoice_templates', 'design'),
    statementLayout: await hasColumn(tx, 'customer_statements', 'layout_id'),
    perForm: (await defaultIndex(tx))?.includes('form_type') ?? false,
  };
}

const ALL = { formType: true, design: true, statementLayout: true, perForm: true };
const NONE = { formType: false, design: false, statementLayout: false, perForm: false };

describe('migration 0306 form layouts', () => {
  it('is listed after 0305 and its forward file drops only the index it rebuilds', () => {
    const fwd = readFileSync(path.join(MIGRATIONS, FORWARD), 'utf8');
    expect(fwd).not.toMatch(/drop\s+(table|column|constraint)/i);
    expect([...fwd.matchAll(/drop\s+index[^;]*/gi)].map((m) => m[0])).toEqual(['DROP INDEX IF EXISTS uq_invoice_templates_company_default']);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const entry = journal.entries.find((e) => e.tag === '0306_form_layouts');
    expect(entry?.idx).toBe(306);
    expect(entry!.when).toBeGreaterThan(journal.entries.find((e) => e.idx === 305)!.when);
  });

  it('one default per company and form type', async () => {
    await inRolledBackTx(async (tx) => {
      expect(await added(tx)).toEqual(ALL);
      const t = '00000000-0000-4000-8000-0000000003a1';
      const co = '00000000-0000-4000-8000-0000000003a2';
      const ins = (formType: string, isDefault: boolean) => tx.execute(sql`INSERT INTO invoice_templates
        (tenant_id, company_id, name, form_type, is_default) VALUES (${t}, ${co}, 'X', ${formType}, ${isDefault})`);
      for (const f of ['invoice', 'sales_receipt', 'credit_memo', 'statement']) await ins(f, true);
      await expect(tx.transaction(async (sp) => { await ins('statement', true); })).rejects.toThrow();
      const r = await tx.execute(sql`SELECT form_type AS f, design FROM invoice_templates
        WHERE tenant_id = ${t} AND form_type = 'invoice'`);
      expect(r.rows).toEqual([{ f: 'invoice', design: null }]);
    });
  });

  it('rollback archives the other forms and restores one default per company; forward is idempotent', async () => {
    await inRolledBackTx(async (tx) => {
      const t = '00000000-0000-4000-8000-0000000003b1';
      const co = '00000000-0000-4000-8000-0000000003b2';
      const ins = (name: string, formType: string, isDefault: boolean) => tx.execute(sql`INSERT INTO invoice_templates
        (tenant_id, company_id, name, form_type, is_default, design) VALUES (${t}, ${co}, ${name}, ${formType}, ${isDefault},
        ${formType === 'statement' ? sql`'{"version": 1, "title": "Summary"}'::jsonb` : sql`NULL`})`);
      await ins('Standard', 'invoice', true);
      await ins('Receipt', 'sales_receipt', true);
      await ins('Summary', 'statement', true);
      await run(tx, ROLLBACK);
      expect(await added(tx)).toEqual(NONE);
      expect(await defaultIndex(tx)).toMatch(/\(tenant_id, company_id\)/);
      const rows = (await tx.execute(sql`SELECT name AS n, is_default AS d, is_archived AS a FROM invoice_templates
        WHERE tenant_id = ${t} ORDER BY name`)).rows;
      expect(rows).toEqual([
        { n: 'Receipt', d: false, a: true }, { n: 'Standard', d: true, a: false }, { n: 'Summary', d: false, a: true },
      ]);
      await run(tx, FORWARD);
      await run(tx, FORWARD);
      expect(await added(tx)).toEqual(ALL);
      const back = (await tx.execute(sql`SELECT DISTINCT form_type AS f FROM invoice_templates WHERE tenant_id = ${t}`)).rows;
      expect(back).toEqual([{ f: 'invoice' }]);
    });
  });
});
