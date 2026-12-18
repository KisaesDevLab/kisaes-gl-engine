// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Migration 0299 (U-311, imports-inventory-freeze-v1): companies gains the
// nullable inventory_frozen_through, the rollback drops it and the forward
// migration re-applies cleanly. Runs in a transaction that is rolled back.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { db, type Tx } from '../db/index.js';

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

async function run(tx: Tx, file: string): Promise<void> {
  const text = readFileSync(path.join(MIGRATIONS, file), 'utf8');
  for (const stmt of text.split('--> statement-breakpoint')) {
    const body = stmt.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim();
    if (body) await tx.execute(sql.raw(body));
  }
}

async function column(tx: Tx): Promise<{ data_type: string; is_nullable: string } | undefined> {
  const r = await tx.execute(sql`SELECT data_type, is_nullable FROM information_schema.columns
    WHERE table_name = 'companies' AND column_name = 'inventory_frozen_through'`);
  return r.rows[0] as { data_type: string; is_nullable: string } | undefined;
}

class RolledBack extends Error {}

describe('migration 0299 companies.inventory_frozen_through', () => {
  it('is additive, journaled, a nullable date, and round-trips through its rollback', async () => {
    const fwd = readFileSync(path.join(MIGRATIONS, '0299_inventory_frozen_through.sql'), 'utf8');
    expect(fwd).not.toMatch(/drop\s+(table|column|constraint)/i);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((e) => e.tag === '0299_inventory_frozen_through')?.idx).toBe(299);
    await expect(db.transaction(async (tx) => {
      expect(await column(tx)).toEqual({ data_type: 'date', is_nullable: 'YES' });
      await run(tx, '0299_inventory_frozen_through.rollback.sql');
      expect(await column(tx)).toBeUndefined();
      await run(tx, '0299_inventory_frozen_through.sql');
      await run(tx, '0299_inventory_frozen_through.sql'); // idempotent
      expect(await column(tx)).toEqual({ data_type: 'date', is_nullable: 'YES' });
      throw new RolledBack('rollback');
    })).rejects.toBeInstanceOf(RolledBack);
  });
});
