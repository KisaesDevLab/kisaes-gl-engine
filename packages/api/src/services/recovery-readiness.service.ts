// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Could this installation be rebuilt on a new server today? Says what is
// missing, and gives the facts for the printed recovery sheet. No secret is
// ever part of the answer.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { decrypt as decryptField } from '../utils/encryption.js';
import { getSetting, setSetting } from './admin.service.js';
import { newestSystemBackup } from './backup.service.js';
import { getRecoveryFilePath, recoveryFileExists } from './env-recovery.service.js';
import { pendingFileCount } from './restore-files.js';

const CONFIRMED_KEY = 'recovery_key_confirmed';
const DAY = 24 * 60 * 60 * 1000;

/** The recovery file as it is now; a new key writes a new file, so an old confirmation stops counting. */
function recoveryFileHash(): string | null {
  return recoveryFileExists() ? crypto.createHash('sha256').update(fs.readFileSync(getRecoveryFilePath())).digest('hex') : null;
}

/**
 * Remember that somebody typed the right recovery key, so it does exist outside
 * this server. Corrects a recovery file that holds other keys than the server
 * uses, and says so.
 */
export async function confirmRecoveryKey(recoveryKey: string): Promise<{ corrected: boolean }> {
  const { readRecoveryFile, correctRecoveryFile } = await import('./env-recovery.service.js');
  try { if (!readRecoveryFile(recoveryKey)) return { corrected: false }; } catch { return { corrected: false }; }
  const corrected = correctRecoveryFile(recoveryKey);
  await setSetting(CONFIRMED_KEY, JSON.stringify({ at: new Date().toISOString(), file: recoveryFileHash() }));
  return { corrected };
}

/** An earlier setup left another credential key in its config file than the server runs with; its recovery file has the same wrong one. */
function setupKeptWrongKey(): boolean {
  try {
    const file = fs.readFileSync(path.join(process.env['CONFIG_DIR'] || '/data/config', '.env'), 'utf8');
    const key = /^PLAID_ENCRYPTION_KEY=(.+?)\r?$/m.exec(file)?.[1];
    return !!key && key !== process.env['PLAID_ENCRYPTION_KEY'];
  } catch { return false; }
}

export interface ReadinessItem { id: string; status: 'ok' | 'warning' | 'error'; message: string }
export interface RecoveryReadiness {
  ready: boolean;
  items: ReadinessItem[];
  /** For the recovery sheet. Deliberately without any key, password or passphrase. */
  sheet: {
    address: string | null; version: string | null; installationId: string | null;
    storage: { provider: string; endpoint: string | null; bucket: string | null; region: string | null; prefix: string | null; keyId: string | null } | null;
  };
}

const ago = (at: number, now: number) => { const d = Math.floor((now - at) / DAY); return d < 1 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`; };

export async function recoveryReadiness(now = Date.now()): Promise<RecoveryReadiness> {
  const items: ReadinessItem[] = [];
  const add = (id: string, status: ReadinessItem['status'], message: string) => { items.push({ id, status, message }); };
  const [provider, rawConfig, schedule, dbSchedule, passphrase, confirmed, practice, installationId] = await Promise.all(
    ['backup_remote_provider', 'backup_remote_config', 'backup_schedule', 'backup_db_schedule', 'backup_scheduled_passphrase', CONFIRMED_KEY, 'practice_restore_last', 'installation_id'].map((k) => getSetting(k)));
  const config = JSON.parse(rawConfig || '{}') as Record<string, unknown>;
  const text = (k: string) => (typeof config[k] === 'string' && config[k] !== '' ? (config[k] as string) : null);
  const offsite = !!provider && provider !== 'none';

  let passphraseOk = false;
  if (passphrase) try { passphraseOk = decryptField(passphrase) !== ''; } catch { /* stored under another key */ }
  if ((schedule || 'none') === 'none') {
    add('schedule', 'error', dbSchedule && dbSchedule !== 'none' ? 'Only database backups are scheduled. Turn on full backups too, or documents are not protected' : 'No scheduled backups. Turn them on');
  } else if (!passphraseOk) {
    add('schedule', 'error', passphrase ? 'Scheduled backups cannot run: the stored passphrase cannot be read on this server. Set it again' : 'Scheduled backups cannot run: no backup passphrase is set');
  } else add('schedule', 'ok', `Full backups are made ${schedule}`);

  // Twice the interval: one missed run is not yet an alarm.
  const maxAge = { daily: 2, weekly: 14, monthly: 62 }[schedule ?? ''] ?? 14;
  const check = async (id: string, where: 'offsite' | 'local', none: string, name: string) => {
    try {
      const b = await newestSystemBackup(where);
      if (!b) add(id, 'error', none);
      const problem = b && (await b.check());
      if (problem) add(id, 'error', problem);
      else if (b) add(id, now - b.at > maxAge * DAY ? 'error' : 'ok', `Newest full backup ${name}: ${ago(b.at, now)}`);
    } catch (err) { add(id, 'error', `The backups ${name} could not be listed: ${err instanceof Error ? err.message : String(err)}`); }
  };
  if (offsite) await check('offsite', 'offsite', 'No full backup has reached the off-site storage yet', 'in the off-site storage');
  else add('offsite', 'error', 'No off-site storage is set up. If this server is lost, its backups are lost with it');
  await check('local', 'local', 'There is no full backup on this server yet', 'on this server');

  const [run] = (await db.execute(sql`
    SELECT status, destinations->'files' AS files FROM backup_runs
    WHERE kind IN ('system_backup', 'dr_bundle') AND artifact_name IS NOT NULL ORDER BY started_at DESC LIMIT 1`)).rows as Array<{ status: string; files: { ok?: boolean; error?: string } | null }>;
  if (run?.files?.ok === false) add('documents', 'error', `The newest full backup is not complete: ${run.files.error ?? 'some documents are missing'}`);

  const hash = recoveryFileHash();
  const c = confirmed ? (JSON.parse(confirmed) as { at: string; file: string | null }) : null;
  if (!hash) add('recovery_key', 'error', 'There is no recovery file. Create a recovery key: without it, stored bank, e-mail and storage credentials cannot be read on a new server');
  else if ((!c || c.file !== hash) && setupKeptWrongKey()) add('recovery_key', 'error', 'The recovery file was probably written with a wrong key when this server was set up, so it could not bring back stored passwords. Type in your recovery key under Admin → Installation Security to check and correct it, then make a new backup');
  else if (!c || c.file !== hash) add('recovery_key', 'error', 'Nobody has shown yet that the recovery key was saved. Type it in to check it, or create a new one');
  else add('recovery_key', 'ok', `The recovery key was checked ${ago(Date.parse(c.at), now)}`);

  const p = practice ? (JSON.parse(practice) as { ok: boolean; finishedAt: string; source: string }) : null;
  if (!p) add('practice', 'warning', 'No backup has been test-restored yet');
  else if (!p.ok) add('practice', 'error', `The last practice restore (${ago(Date.parse(p.finishedAt), now)}) found problems`);
  else add('practice', now - Date.parse(p.finishedAt) > 100 * DAY ? 'warning' : 'ok', `A backup was last test-restored ${ago(Date.parse(p.finishedAt), now)}${p.source === 'local' ? ' (the copy on this server)' : ''}`);

  const waiting = pendingFileCount();
  if (waiting > 0) add('waiting_files', 'error', `${waiting} restored document(s) are not in their storage yet. They are tried again every hour`);

  return {
    ready: items.every((i) => i.status !== 'error'),
    items,
    sheet: {
      address: env.PUBLIC_URL || null,
      version: env.VIBE_MYBOOKS_VERSION || null,
      installationId: installationId ?? null,
      storage: offsite ? {
        provider: provider!, endpoint: text('endpoint'), bucket: text('bucket') ?? text('root_folder') ?? text('folder_id'),
        region: text('region'), prefix: text('prefix'), keyId: text('keyId') ?? text('accessKeyId'),
      } : null,
    },
  };
}
