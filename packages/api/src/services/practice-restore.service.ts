// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A backup is only known to be good once it has been restored. This restores
// the newest full backup (by default the copy in the off-site storage, the one
// that is left when this server is gone) into a separate, temporary database,
// reads every row back, opens every document, and drops the database again.
// The live books are not touched.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import * as schema from '../db/schema/index.js';
import { migrateDatabase } from '../startup/migrations.js';
import { AppError } from '../utils/errors.js';
import { decrypt as decryptField } from '../utils/encryption.js';
import { log } from '../utils/logger.js';
import { withSchedulerLock } from '../utils/scheduler-lock.js';
import { getSetting, setSetting } from './admin.service.js';
import { newestSystemBackup } from './backup.service.js';
import { FILE_EXPORT_REGISTRY, encodeFileEntryId } from './backup-file-registry.js';
import { CredentialWalker, deriveStorageKey } from './credential-walker.js';
import { decodeRecoveryFile } from './env-recovery.service.js';
import { confirmRecoveryKey } from './recovery-readiness.service.js';
import { openRestoreBundle } from './restore-bundle.js';
import { resyncOwnedSequences, restoreRows, rowsOutcome } from './system-restore.service.js';

export const PRACTICE_RESULT_KEY = 'practice_restore_last';

export interface PracticeResult {
  ok: boolean;
  source: 'offsite' | 'local';
  backup: string;
  /** When the backup was made. */
  backupAt: string;
  startedAt: string;
  finishedAt: string;
  rows: number;
  companies: number;
  users: number;
  transactions: number;
  /** The same counts in the live books at the time of the test: newer work makes them higher. */
  live: { companies: number; users: number; transactions: number };
  documents: { inBackup: number; damaged: number; missing: number };
  /** Does the recovery key given for this test open the keys in the backup, and they the stored credentials? */
  recoveryKey: 'works' | 'not_tested' | 'failed';
  problems: string[];
}

export interface PracticeStatus { running: boolean; step: string | null; error: string | null; last: PracticeResult | null }

const state: { running: boolean; step: string | null; error: string | null } = { running: false, step: null, error: null };

export async function practiceStatus(): Promise<PracticeStatus> {
  const raw = await getSetting(PRACTICE_RESULT_KEY);
  return { ...state, last: raw ? (JSON.parse(raw) as PracticeResult) : null };
}

/** Starts the test and returns; practiceStatus() follows it. */
export async function startPracticeRestore(opts: { source: 'offsite' | 'local'; passphrase?: string; recoveryKey?: string }): Promise<void> {
  if (state.running) throw AppError.conflict('A practice restore is already running');
  state.running = true; state.step = 'Starting'; state.error = null;
  void (async () => {
    try {
      const result = await withSchedulerLock('practice-restore', () => runPracticeRestore(opts, (s) => { state.step = s; }));
      if (!result) throw new Error('A practice restore is already running');
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
      log.error({ component: 'practice-restore', event: 'failed', message: state.error });
    } finally {
      state.running = false; state.step = null;
    }
  })();
}

function databaseUrl(name: string): string {
  const u = new URL(env.DATABASE_URL);
  u.pathname = `/${name}`;
  return u.toString();
}

async function onServer<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

export async function runPracticeRestore(
  opts: { source: 'offsite' | 'local'; passphrase?: string; recoveryKey?: string }, step: (s: string) => void = () => undefined,
): Promise<PracticeResult> {
  const startedAt = new Date().toISOString();
  const stored = await getSetting('backup_scheduled_passphrase');
  const passphrase = opts.passphrase || (stored ? decryptField(stored) : '');
  if (!passphrase) throw AppError.badRequest('Enter the backup passphrase: none is stored on this server');
  const found = await newestSystemBackup(opts.source);
  if (!found) throw AppError.badRequest(opts.source === 'offsite' ? 'There is no full system backup in the off-site storage yet' : 'There is no full system backup on this server yet');

  const uploads = process.env['UPLOAD_DIR'] || '/data/uploads';
  const work = path.join(uploads, '.restore-tmp', `practice-${crypto.randomUUID()}`);
  const base = new URL(env.DATABASE_URL).pathname.slice(1);
  // At most 63 characters, and recognizable, so a crashed test's database is cleared by the next one.
  const prefix = `${base.slice(0, 40)}_practice_`;
  const name = `${prefix}${crypto.randomBytes(4).toString('hex')}`;
  const problems: string[] = [];
  let pool: pg.Pool | null = null;
  try {
    await fs.promises.mkdir(work, { recursive: true });
    await onServer(async (c) => {
      const old = await c.query<{ datname: string }>('SELECT datname FROM pg_database WHERE starts_with(datname, $1)', [prefix]);
      for (const d of old.rows) await c.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(d.datname)} WITH (FORCE)`);
      const size = Number((await c.query<{ n: string }>('SELECT pg_database_size(current_database())::text AS n')).rows[0]!.n);
      const disk = await fs.promises.statfs(work);
      const need = size * 1.5 + found.size * (opts.source === 'offsite' ? 2 : 1);
      if (disk.bavail * disk.bsize < need) throw AppError.badRequest(`Not enough free disk space for the test: it needs about ${Math.ceil(need / 1024 ** 3)} GB`);
    });

    step(opts.source === 'offsite' ? 'Downloading the backup from the off-site storage' : 'Opening the backup');
    const files = await found.fetch(work);
    step('Decrypting the backup');
    const bundle = await openRestoreBundle(files, passphrase, work);
    try {
      step('Creating a temporary database');
      await onServer((c) => c.query(`CREATE DATABASE ${pg.escapeIdentifier(name)} TEMPLATE template0 ENCODING 'UTF8'`));
      pool = new pg.Pool({ connectionString: databaseUrl(name), max: 2 });
      pool.on('error', () => { /* dropped below */ });
      const practice = drizzle(pool, { schema });
      await migrateDatabase(practice);

      step('Restoring the books and reading them back');
      const report = await practice.transaction(async (tx) => {
        const r = await restoreRows(tx, bundle.rows, work);
        await resyncOwnedSequences(tx);
        return r;
      });
      const outcome = rowsOutcome(report, bundle, true);
      problems.push(...outcome.warnings);
      if (!outcome.complete && outcome.warnings.length === 0) problems.push('Not every row was restored');
      const unbalanced = (await practice.execute(sql`
        SELECT count(*)::int AS n FROM (SELECT tenant_id FROM journal_lines GROUP BY tenant_id HAVING SUM(debit) <> SUM(credit)) t`)).rows[0] as { n: number };
      if (unbalanced.n > 0) problems.push(`The restored books of ${unbalanced.n} companies do not balance`);

      step('Opening every document');
      const documents = { inBackup: 0, damaged: 0, missing: 0 };
      const there = new Set<string>();
      if (bundle.attachments) {
        for await (const a of bundle.attachments()) {
          documents.inBackup += 1;
          if (a.error) documents.damaged += 1; else there.add(a.id);
        }
      }
      for (const entry of FILE_EXPORT_REGISTRY) {
        for (const column of entry.table === 'attachments' ? [null] : entry.columns) {
          const value = column ? sql`${sql.identifier(column)}` : sql`COALESCE(NULLIF(storage_key, ''), file_path)`;
          const rows = (await practice.execute(sql`
            SELECT id::text AS id FROM ${sql.identifier(entry.table)} WHERE ${value} <> '' AND ${value} !~* '^https?:'`)).rows as Array<{ id: string }>;
          for (const r of rows) if (!there.has(column ? encodeFileEntryId(entry.table, r.id, column) : r.id)) documents.missing += 1;
        }
      }
      if (documents.damaged > 0) problems.push(`${documents.damaged} document(s) in the backup are damaged`);
      if (documents.missing > 0) problems.push(`${documents.missing} document(s) named in the books are not in the backup (or were already missing on this server)`);

      step('Checking the recovery key');
      let recoveryKey: PracticeResult['recoveryKey'] = 'not_tested';
      const kept = (bundle.installationFiles as { envRecovery?: string | null }).envRecovery;
      if (!kept) {
        recoveryKey = opts.recoveryKey ? 'failed' : 'not_tested';
        problems.push('The backup holds no recovery file: stored bank, e-mail and storage credentials could not be read on a new server. Create a recovery key under Admin → Security, then make a new backup');
      } else if (opts.recoveryKey) {
        try {
          const values = decodeRecoveryFile(Buffer.from(kept, 'base64'), opts.recoveryKey);
          const key = deriveStorageKey(values.plaidEncryptionKey ?? '');
          const walker = new CredentialWalker(key, key, false);
          await practice.transaction((tx) => walker.database(tx));
          const bad = walker.report.totals.unreadable;
          // Also corrects this server's own recovery file if it holds a wrong key.
          const { corrected } = await confirmRecoveryKey(opts.recoveryKey);
          if (bad > 0) {
            recoveryKey = 'failed';
            problems.push(`The key in the backup does not open ${bad} stored credential(s). ${corrected ? 'The recovery file on this server had the wrong key and is now corrected: make a new backup, then test again' : 'Make a new backup, then test again'}`);
          } else recoveryKey = 'works';
        } catch (err) {
          recoveryKey = 'failed';
          problems.push(`The recovery key does not open the recovery file in this backup: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const count = async (dbi: Pick<typeof db, 'execute'>) => (await dbi.execute(sql`
        SELECT (SELECT count(*) FROM tenants)::int AS companies, (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM transactions)::int AS transactions`)).rows[0] as PracticeResult['live'];
      const result: PracticeResult = {
        ok: problems.length === 0, source: opts.source, backup: found.name, backupAt: new Date(found.at).toISOString(),
        startedAt, finishedAt: new Date().toISOString(),
        rows: report.totals.inserted, ...(await count(practice)), live: await count(db), documents, recoveryKey, problems,
      };
      await setSetting(PRACTICE_RESULT_KEY, JSON.stringify(result));
      log.info({ component: 'practice-restore', event: 'finished', ok: result.ok, backup: result.backup, rows: result.rows });
      return result;
    } finally {
      await bundle.dispose();
    }
  } finally {
    await pool?.end().catch(() => undefined);
    await onServer((c) => c.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)} WITH (FORCE)`)).catch((err: unknown) => {
      log.warn({ component: 'practice-restore', event: 'drop_failed', name, message: err instanceof Error ? err.message : String(err) });
    });
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}
