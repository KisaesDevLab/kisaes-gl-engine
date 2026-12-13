// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-339: migration 0307 adds group items (items.print_members, the 'group'
// item kind, item_group_members) and the group marks on journal_lines (key,
// role, quantity, print choice, with CHECKs that tie a header to its 'group'
// price source). The rollback removes them and narrows the item kind CHECK;
// the forward migration is idempotent. Every rollback runs inside a database
// transaction that is rolled back, so the rest of the suite never sees the
// old schema.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { db, type Tx } from '../db/index.js';

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const FORWARD = '0307_item_groups.sql';
const ROLLBACK = '0307_item_groups.rollback.sql';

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

async function constraint(tx: Tx, name: string): Promise<string | null> {
  const r = await tx.execute(sql`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = ${name}`);
  return (r.rows[0] as { d?: string } | undefined)?.d ?? null;
}

class RolledBack extends Error {}

async function inRolledBackTx(fn: (tx: Tx) => Promise<void>): Promise<void> {
  await expect(db.transaction(async (tx) => {
    await fn(tx);
    throw new RolledBack('rollback');
  })).rejects.toBeInstanceOf(RolledBack);
}

async function added(tx: Tx) {
  const table = await tx.execute(sql`SELECT to_regclass('public.item_group_members') IS NOT NULL AS t`);
  return {
    printMembers: await hasColumn(tx, 'items', 'print_members'),
    members: (table.rows[0] as { t: boolean }).t,
    groupKey: await hasColumn(tx, 'journal_lines', 'group_key'),
    groupRole: await hasColumn(tx, 'journal_lines', 'group_role'),
    groupQuantity: await hasColumn(tx, 'journal_lines', 'group_quantity'),
    groupPrint: await hasColumn(tx, 'journal_lines', 'group_print_members'),
    headerCheck: (await constraint(tx, 'journal_lines_group_header_ck')) !== null,
    groupKind: (await constraint(tx, 'items_item_type_ck'))?.includes("'group'") ?? false,
  };
}

const ALL = { printMembers: true, members: true, groupKey: true, groupRole: true, groupQuantity: true, groupPrint: true, headerCheck: true, groupKind: true };
const NONE = { printMembers: false, members: false, groupKey: false, groupRole: false, groupQuantity: false, groupPrint: false, headerCheck: false, groupKind: false };

describe('migration 0307 item groups', () => {
  it('is listed after 0306, is marked for its CHECK widening and drops nothing else', () => {
    const fwd = readFileSync(path.join(MIGRATIONS, FORWARD), 'utf8');
    expect(fwd).toContain('-- migration-policy: non-additive-exception');
    expect(fwd).not.toMatch(/drop\s+(table|column|index)/i);
    expect([...fwd.matchAll(/drop\s+constraint\s+[^;\s]+/gi)].map((m) => m[0].toLowerCase()))
      .toEqual(['drop constraint items_item_type_ck']);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const entry = journal.entries.find((e) => e.tag === '0307_item_groups');
    expect(entry?.idx).toBe(307);
    expect(entry!.when).toBeGreaterThan(journal.entries.find((e) => e.idx === 306)!.when);
  });

  it('a header line needs the group price source and a role, and the reverse', async () => {
    await inRolledBackTx(async (tx) => {
      expect(await added(tx)).toEqual(ALL);
      expect(await constraint(tx, 'journal_lines_group_header_ck')).toContain('group');
      expect(await constraint(tx, 'journal_lines_group_role_ck')).toMatch(/header.*member|member.*header/);
    });
  });

  it('rollback removes the additions and narrows the item kinds; forward is idempotent', async () => {
    await inRolledBackTx(async (tx) => {
      await run(tx, ROLLBACK);
      expect(await added(tx)).toEqual(NONE);
      expect(await constraint(tx, 'items_item_type_ck')).toContain("'inventory_part'");
      await run(tx, FORWARD);
      await run(tx, FORWARD);
      expect(await added(tx)).toEqual(ALL);
    });
  });
});
