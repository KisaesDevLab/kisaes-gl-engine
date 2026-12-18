// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Migration 0298 (U-275, import-external-ids-v1): import_external_ids is
// added with its unique key, the rollback drops it and the forward migration
// re-applies cleanly. Runs in a transaction that is rolled back.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { db, type Tx } from '../../db/index.js';

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'migrations');

async function run(tx: Tx, file: string): Promise<void> {
  const text = readFileSync(path.join(MIGRATIONS, file), 'utf8');
  for (const stmt of text.split('--> statement-breakpoint')) {
    const body = stmt.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim();
    if (body) await tx.execute(sql.raw(body));
  }
}

async function hasTable(tx: Tx): Promise<boolean> {
  const r = await tx.execute(sql`SELECT 1 FROM information_schema.tables WHERE table_name = 'import_external_ids'`);
  return r.rows.length === 1;
}

class RolledBack extends Error {}

const row = (tx: Tx, sourceId: string, kind = 'contact') => tx.execute(sql`
  INSERT INTO import_external_ids (tenant_id, company_id, source_system, source_scope, source_type, source_id, entity_kind, entity_id)
  VALUES ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'quickbooks_desktop', 'f', 'Customer',
    ${sourceId}, ${kind}, gen_random_uuid())`);

describe('migration 0298 import_external_ids', () => {
  it('is additive, journaled, keyed uniquely, and round-trips through its rollback', async () => {
    const fwd = readFileSync(path.join(MIGRATIONS, '0298_import_external_ids.sql'), 'utf8');
    expect(fwd).not.toMatch(/drop\s+(table|column|constraint)/i);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((e) => e.tag === '0298_import_external_ids')?.idx).toBe(298);
    await expect(db.transaction(async (tx) => {
      expect(await hasTable(tx)).toBe(true);
      await run(tx, '0298_import_external_ids.rollback.sql');
      expect(await hasTable(tx)).toBe(false);
      await run(tx, '0298_import_external_ids.sql');
      await run(tx, '0298_import_external_ids.sql'); // idempotent
      expect(await hasTable(tx)).toBe(true);
      await row(tx, 'L1');
      await tx.execute(sql`SAVEPOINT dup`);
      await expect(row(tx, 'L1')).rejects.toThrow();
      await tx.execute(sql`ROLLBACK TO SAVEPOINT dup`);
      await expect(row(tx, 'L2', 'invoice')).rejects.toThrow();
      throw new RolledBack('rollback');
    })).rejects.toBeInstanceOf(RolledBack);
  });
});
