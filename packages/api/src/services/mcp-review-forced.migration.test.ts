// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Migration 0296 (PR-A3, mcp-pra3-v1): mcp_actions.review_forced is added,
// the rollback drops it and the forward migration re-applies cleanly. Runs
// in a transaction that is rolled back.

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

async function hasColumn(tx: Tx): Promise<boolean> {
  const r = await tx.execute(sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'mcp_actions' AND column_name = 'review_forced'`);
  return r.rows.length === 1;
}

class RolledBack extends Error {}

describe('migration 0296 mcp_actions.review_forced', () => {
  it('is additive, journaled, and round-trips through its rollback', async () => {
    const fwd = readFileSync(path.join(MIGRATIONS, '0296_mcp_review_forced.sql'), 'utf8');
    expect(fwd).not.toMatch(/drop\s+(table|column)/i);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((e) => e.tag === '0296_mcp_review_forced')?.idx).toBe(296);
    await expect(db.transaction(async (tx) => {
      expect(await hasColumn(tx)).toBe(true);
      await run(tx, '0296_mcp_review_forced.rollback.sql');
      expect(await hasColumn(tx)).toBe(false);
      await run(tx, '0296_mcp_review_forced.sql');
      await run(tx, '0296_mcp_review_forced.sql'); // idempotent
      expect(await hasColumn(tx)).toBe(true);
      throw new RolledBack('rollback');
    })).rejects.toBeInstanceOf(RolledBack);
  });
});
