// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Migration 0297 (U-274, imports-sdk-v1): import_batches_kind_chk takes
// 'qbd_sdk'; the rollback narrows it again (and stops while a qbd_sdk batch
// exists); the forward migration re-applies cleanly. Runs in a transaction
// that is rolled back.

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

async function checkDef(tx: Tx): Promise<string> {
  const r = await tx.execute(sql`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'import_batches_kind_chk'`);
  return String((r.rows as Array<{ d: string }>)[0]?.d ?? '');
}

class RolledBack extends Error {}

const insertBatch = (tx: Tx, kind: string) => tx.execute(sql`
  INSERT INTO import_batches (tenant_id, company_id, source_system, kind)
  VALUES (gen_random_uuid(), gen_random_uuid(), 'quickbooks_desktop', ${kind})`);

describe('migration 0297 import_batches kind qbd_sdk', () => {
  it('is journaled, takes qbd_sdk, and round-trips through its rollback', async () => {
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((e) => e.tag === '0297_import_batch_qbd_sdk')?.idx).toBe(297);
    const fwd = readFileSync(path.join(MIGRATIONS, '0297_import_batch_qbd_sdk.sql'), 'utf8');
    expect(fwd).not.toMatch(/drop\s+(table|column)/i);
    await expect(db.transaction(async (tx) => {
      expect(await checkDef(tx)).toContain('qbd_sdk');
      await run(tx, '0297_import_batch_qbd_sdk.rollback.sql');
      expect(await checkDef(tx)).not.toContain('qbd_sdk');
      await run(tx, '0297_import_batch_qbd_sdk.sql');
      await run(tx, '0297_import_batch_qbd_sdk.sql'); // idempotent
      expect(await checkDef(tx)).toContain('qbd_sdk');
      await insertBatch(tx, 'qbd_sdk');
      throw new RolledBack('rollback');
    })).rejects.toBeInstanceOf(RolledBack);
  });

  it('the rollback stops while a qbd_sdk batch exists; an unknown kind is still refused', async () => {
    await expect(db.transaction(async (tx) => {
      await insertBatch(tx, 'qbd_sdk');
      await run(tx, '0297_import_batch_qbd_sdk.rollback.sql');
    })).rejects.toSatisfy((e: unknown) => {
      // The database's own message (a driver wrapper may quote the statement, which holds the text too).
      const err = e as { cause?: { message?: string }; message?: string };
      return /Rollback of 0297 stopped/.test(String(err.cause?.message ?? err.message)) && !/^Failed query/.test(String(err.cause?.message ?? ''));
    });
    await expect(db.transaction(async (tx) => { await insertBatch(tx, 'nonsense'); })).rejects.toThrow();
  });
});
