// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The test that answers "would we get everything back?". Two servers that
// share nothing but the backup file: one database with a row in EVERY table,
// documents on disk and stored credentials; and a new, empty server with its
// own keys. The backup is made the way the scheduler makes it and restored
// through the setup endpoints, then compared row by row and file by file.
//
// A table or upload kind added later is covered without a change here.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { missingRows, publicTables, seedEveryTable, tableDigests } from '../test-support/every-table.js';

const PASS = 'Correct-Horse-Battery-9!';
const ADMIN_URL = process.env['DATABASE_URL']!;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-e2e-'));
const tag = crypto.randomBytes(4).toString('hex');
const savedEnv = { ...process.env };

interface Box { name: string; dbUrl: string; dir: string; key: string }
const box = (name: string): Box => {
  const u = new URL(ADMIN_URL);
  u.pathname = `/dr_${name}_${tag}`;
  return { name: u.pathname.slice(1), dbUrl: u.toString(), dir: path.join(root, name), key: crypto.randomBytes(32).toString('hex') };
};
const oldBox = box('old');
const template = box('template');

/** Make this process that server: its database, folders and keys, and no module state from before. */
async function become(b: Box): Promise<void> {
  for (const d of ['data', 'uploads', 'backups']) fs.mkdirSync(path.join(b.dir, d), { recursive: true });
  Object.assign(process.env, {
    DATABASE_URL: b.dbUrl,
    DATA_DIR: path.join(b.dir, 'data'),
    CONFIG_DIR: path.join(b.dir, 'data', 'config'),
    UPLOAD_DIR: path.join(b.dir, 'uploads'),
    BACKUP_DIR: path.join(b.dir, 'backups'),
    PLAID_ENCRYPTION_KEY: b.key,
    ENCRYPTION_KEY: crypto.createHash('sha256').update(`enc${b.key}`).digest('hex'),
    JWT_SECRET: `jwt-${b.key}`,
  });
  await closePool();
  vi.resetModules();
  closePool = async () => {
    const m = await import('../db/index.js');
    await m.pool.end().catch(() => undefined);
    await m.healthPool.end().catch(() => undefined);
  };
}
let closePool: () => Promise<void> = async () => undefined;

async function withClient<T>(url: string, work: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try { return await work(c); } finally { await c.end(); }
}

/** A server as it is after its first start, before setup. */
async function newBox(name: string): Promise<Box> {
  const b = box(name);
  await closePool();
  closePool = async () => undefined;
  await withClient(ADMIN_URL, (c) => c.query(`CREATE DATABASE ${b.name} TEMPLATE ${template.name}`));
  made.push(b.name);
  return b;
}
const made: string[] = [];

const recoveryKeys: { old?: string } = {};
const files = new Map<string, Buffer>();
let backupFiles: string[] = [];
let before: Awaited<ReturnType<typeof tableDigests>> = {};

/** One file for every column that names one, and some that no column names. */
async function seedFiles(c: pg.Client): Promise<void> {
  const { FILE_EXPORT_REGISTRY } = await import('./backup-file-registry.js');
  const { encryptBuffer } = await import('../utils/encryption.js');
  const tenant = (await c.query<{ id: string }>('SELECT id FROM tenants LIMIT 1')).rows[0]!.id;
  const uploads = path.join(oldBox.dir, 'uploads');
  const put = (rel: string, data: Buffer) => {
    fs.mkdirSync(path.dirname(path.join(uploads, rel)), { recursive: true });
    fs.writeFileSync(path.join(uploads, rel), data);
    files.set(rel, data);
  };
  for (const e of FILE_EXPORT_REGISTRY) {
    for (const col of e.columns) {
      const data = crypto.randomBytes(5000);
      let rel = `tenants/${tenant}/${e.table}/${col}.bin`;
      // An attachment names its one file twice.
      if (e.table === 'attachments') rel = `tenants/${tenant}/attachments/one.bin`;
      if (e.source === 'localPath') rel = /signature/.test(`${e.table}${col}`) ? `signatures/${tenant}/${e.table}-${col}.enc` : `payroll/${e.table}.csv`;
      const encrypted = rel.endsWith('.enc');
      put(rel, encrypted ? Buffer.from(encryptBuffer(data)) : data);
      if (encrypted) files.set(rel, data);
      const value = e.table === 'payroll_import_sessions' ? path.join(uploads, rel) : col === 'file_path' && e.table === 'attachments' ? `/uploads/${rel}` : rel;
      const r = await c.query(`UPDATE "${e.table}" SET "${col}" = $1 WHERE ctid = (SELECT ctid FROM "${e.table}" LIMIT 1)`, [value]);
      expect(r.rowCount, `${e.table} has a row`).toBe(1);
    }
  }
  put(`logos/${crypto.randomUUID()}.png`, crypto.randomBytes(3000));
  put(`something/nobody/listed é.dat`, crypto.randomBytes(100));
}

/** Where credentials live: plain columns, plain settings, and JSON. */
const SECRETS = { totp: 'JBSWY3DPEHPK3PXP', plaid: 'plaid-secret', pass: PASS, s3: 'bucket-secret-key', storage: 'tenant-storage-secret' };
async function seedSecrets(c: pg.Client): Promise<void> {
  const { encrypt } = await import('../utils/encryption.js');
  await c.query(`UPDATE users SET tfa_totp_secret_encrypted = $1, is_super_admin = true`, [encrypt(SECRETS.totp)]);
  await c.query(`UPDATE plaid_config SET secret_sandbox_encrypted = $1`, [encrypt(SECRETS.plaid)]);
  await c.query(`INSERT INTO system_settings (key, value) VALUES ('backup_scheduled_passphrase', $1), ('backup_remote_config', $2)`,
    [encrypt(SECRETS.pass), JSON.stringify({ bucket: 'b', secretAccessKey: encrypt(SECRETS.s3) })]);
  await c.query(`UPDATE storage_providers SET config = $1`, [JSON.stringify({ note: { applicationKey: encrypt(SECRETS.storage) } })]);
}

/** Rows a new server already has, changed by the firm. The firm's version must win. */
const EDITED: Array<[string, string]> = [
  ['ai_config', "chat_model = 'EDITED'"], ['check_registry', "name = 'EDITED'"], ['report_letters', "name = 'EDITED'"],
  ['tax_est_adjustment_types', "name = 'EDITED'"], ['ai_prompt_templates', "system_prompt = 'EDITED'"],
];

beforeAll(async () => {
  await withClient(ADMIN_URL, (c) => c.query(`CREATE DATABASE ${template.name}`));
  made.push(template.name);
  const pool = new pg.Pool({ connectionString: template.dbUrl, max: 1 });
  await migrate(drizzle(pool), { migrationsFolder: path.resolve(__dirname, '../db/migrations') });
  await pool.end();
  await become(template);
  await (await import('./payroll-templates.seed.js')).seedPayrollTemplates();
  await (await import('./ai-prompt.service.js')).seedDefaultPrompts();
  await withClient(template.dbUrl, async (c) => {
    await c.query('INSERT INTO ai_config DEFAULT VALUES');
    // Seeded as 0.10. The backup writes JSON numbers the way JavaScript does (0.1): the same number, another text.
    await c.query(`UPDATE check_registry SET default_params = '{"samplePercent": 0.1}' WHERE check_key = 'auto_posted_by_rule_sampling'`);
  });

  Object.assign(oldBox, await newBox('old'));
  await become(oldBox);
  await withClient(oldBox.dbUrl, async (c) => {
    const unseeded = await seedEveryTable(c);
    delete unseeded['change_feed_state']; // holds its single row from the start
    expect(unseeded).toEqual({});
    await seedFiles(c);
    await seedSecrets(c);
    for (const [t, set] of EDITED) await c.query(`UPDATE ${t} SET ${set} WHERE ctid = (SELECT ctid FROM ${t} LIMIT 1)`);
    const rk = (await import('./recovery-key.service.js')).generateRecoveryKey();
    recoveryKeys.old = rk;
    (await import('./env-recovery.service.js')).writeRecoveryFile(rk, {
      encryptionKey: process.env['ENCRYPTION_KEY']!, jwtSecret: process.env['JWT_SECRET']!, databaseUrl: oldBox.dbUrl, plaidEncryptionKey: oldBox.key,
    }, null);
    before = await tableDigests(c);
  });
  const svc = await import('./backup.service.js');
  const r = await svc.createSystemBackup(PASS, undefined, { includeAttachments: true });
  backupFiles = r.files.map((f) => path.join(oldBox.dir, 'backups', '_system', f.fileName));
}, 300_000);

afterAll(async () => {
  await closePool();
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  await withClient(ADMIN_URL, async (c) => { for (const n of made.reverse()) await c.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`); });
  fs.rmSync(root, { recursive: true, force: true });
}, 60_000);

type Run = { status: string; error: string | null; runId: string; result: Record<string, any> | null }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Restore through the same endpoints as the setup wizard. */
async function restoreVia(filesIn: string[], passphrase: string, recoveryKey?: string): Promise<{ run: Run; call: (p: string, body?: unknown) => Promise<{ status: number; body: any }> }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const { setupRouter } = await import('../routes/setup.routes.js');
  const app = express();
  app.use(express.json());
  app.use('/setup', setupRouter);
  const server: Server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/setup`;
  const call = async (p: string, body?: unknown) => {
    const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const form = new FormData();
  form.set('passphrase', passphrase);
  if (recoveryKey) form.set('recoveryKey', recoveryKey);
  form.set('file', new Blob([fs.readFileSync(filesIn[0]!)]), path.basename(filesIn[0]!));
  const started = (await (await fetch(`${base}/restore/execute`, { method: 'POST', body: form })).json()) as Run;
  expect(started.runId, JSON.stringify(started)).toBeTruthy();
  for (;;) {
    const { body } = await call(`/restore/runs/${started.runId}`);
    if (body.status !== 'running') return { run: body as Run, call };
    await new Promise((r) => setTimeout(r, 100));
  }
}
const servers: Server[] = [];
afterAll(() => { for (const s of servers) s.close(); });

/** Tables whose rows differ on purpose, with the reason. */
const DIFFERENT: Record<string, string> = {
  change_feed: 'numbers of the old database server',
  change_feed_state: 'a new epoch',
  desktop_maintenance: 'a hold of the old installation',
  // Encrypted again under the new server's key; compared by value below.
  users: 'credentials', plaid_config: 'credentials', system_settings: 'credentials', storage_providers: 'credentials',
  backup_runs: 'the row of this very backup, still running when it was read',
  payroll_import_sessions: 'the absolute path of the upload folder',
};

async function compareDatabases(b: Box): Promise<string[]> {
  const { EXCLUDED_SYSTEM_BACKUP_TABLES } = await import('./backup-table-plan.js');
  return withClient(oldBox.dbUrl, (src) => withClient(b.dbUrl, async (dst) => {
    const after = await tableDigests(dst);
    const wrong: string[] = [];
    for (const t of await publicTables(src)) {
      if (t in EXCLUDED_SYSTEM_BACKUP_TABLES) { if (after[t]!.rows !== 0) wrong.push(`${t}: should be empty`); continue; }
      // The desktop feed cannot run without its single state row (readChanges throws).
      if (t === 'change_feed_state' && after[t]!.rows !== 1) wrong.push(`change_feed_state: ${after[t]!.rows} rows, needs exactly 1`);
      if (t in DIFFERENT) { if (!t.startsWith('change_feed') && t !== 'desktop_maintenance' && after[t]!.rows < before[t]!.rows) wrong.push(`${t}: ${before[t]!.rows} -> ${after[t]!.rows}`); continue; }
      if (after[t]!.digest === before[t]!.digest) continue;
      wrong.push(`${t}: ${before[t]!.rows} -> ${after[t]!.rows} rows; missing ${(await missingRows(src, dst, t, 1))[0]?.slice(0, 300) ?? 'none, extra rows only'}`);
    }
    return wrong;
  }));
}

async function checkFiles(b: Box): Promise<string[]> {
  const { decryptBuffer } = await import('../utils/encryption.js');
  const wrong: string[] = [];
  for (const [rel, data] of files) {
    const p = path.join(b.dir, 'uploads', rel);
    if (!fs.existsSync(p)) { wrong.push(`${rel}: missing`); continue; }
    let got: Buffer = fs.readFileSync(p);
    if (rel.endsWith('.enc')) { try { got = decryptBuffer(got.toString('utf8')); } catch { wrong.push(`${rel}: cannot be decrypted`); continue; } }
    if (!got.equals(data)) wrong.push(`${rel}: different bytes`);
  }
  return wrong;
}

async function checkSecrets(b: Box): Promise<Record<string, string>> {
  const { decrypt } = await import('../utils/encryption.js');
  return withClient(b.dbUrl, async (c) => {
    const one = async (q: string) => (await c.query<{ v: string }>(q)).rows[0]!.v;
    return {
      totp: decrypt(await one('SELECT tfa_totp_secret_encrypted AS v FROM users LIMIT 1')),
      plaid: decrypt(await one('SELECT secret_sandbox_encrypted AS v FROM plaid_config WHERE secret_sandbox_encrypted IS NOT NULL LIMIT 1')),
      pass: decrypt(await one(`SELECT value AS v FROM system_settings WHERE key = 'backup_scheduled_passphrase'`)),
      s3: decrypt(JSON.parse(await one(`SELECT value AS v FROM system_settings WHERE key = 'backup_remote_config'`)).secretAccessKey),
      storage: decrypt(await one(`SELECT config->'note'->>'applicationKey' AS v FROM storage_providers LIMIT 1`)),
    };
  });
}

const emptyBooks = (b: Box) => withClient(b.dbUrl, async (c) => Number((await c.query<{ n: string }>('SELECT (SELECT count(*) FROM tenants) + (SELECT count(*) FROM users) + (SELECT count(*) FROM transactions) AS n')).rows[0]!.n));

describe('practice restore', () => {
  const left = () => withClient(ADMIN_URL, async (c) => (await c.query(`SELECT datname FROM pg_database WHERE datname LIKE '%practice%' AND datname LIKE $1`, [`%${tag}%`])).rows);

  it('restores the newest backup beside the live books, proves the recovery key, and leaves nothing behind', async () => {
    await become(oldBox);
    const { runPracticeRestore, practiceStatus } = await import('./practice-restore.service.js');
    const { recoveryReadiness } = await import('./recovery-readiness.service.js');
    const item = async (id: string) => (await recoveryReadiness()).items.find((i) => i.id === id)?.status;
    expect(await item('recovery_key')).toBe('error');
    expect(await item('practice')).toBe('warning');

    const untested = await runPracticeRestore({ source: 'local' });
    expect(untested).toMatchObject({ ok: true, recoveryKey: 'not_tested', problems: [] });
    expect(await item('recovery_key')).toBe('error');

    const r = await runPracticeRestore({ source: 'local', recoveryKey: recoveryKeys.old });
    expect(r).toMatchObject({ ok: true, recoveryKey: 'works', problems: [], documents: { damaged: 0, missing: 0 } });
    expect(r.documents.inBackup).toBeGreaterThanOrEqual(files.size);
    expect(r.rows).toBeGreaterThan(200);
    expect([r.companies, r.users, r.transactions]).toEqual([r.live.companies, r.live.users, r.live.transactions]);
    expect((await practiceStatus()).last?.backup).toBe(r.backup);
    expect(await item('recovery_key')).toBe('ok');
    expect(await item('practice')).toBe('ok');
    expect(await item('offsite')).toBe('error');
    expect(await left()).toEqual([]);
    expect(fs.readdirSync(path.join(oldBox.dir, 'uploads', '.restore-tmp'))).toEqual([]);

    // Nothing secret in what the recovery sheet is made of.
    const sheet = JSON.stringify(await recoveryReadiness());
    for (const secret of [...Object.values(SECRETS), oldBox.key, recoveryKeys.old!]) expect(sheet).not.toContain(secret);
  }, 300_000);

  it('says so when the recovery key is the wrong one, the passphrase is, or a document is damaged', async () => {
    await become(oldBox);
    const { runPracticeRestore } = await import('./practice-restore.service.js');
    const other = (await import('./recovery-key.service.js')).generateRecoveryKey();
    const r = await runPracticeRestore({ source: 'local', recoveryKey: other });
    expect(r.ok).toBe(false);
    expect(r.recoveryKey).toBe('failed');
    await expect(runPracticeRestore({ source: 'local', passphrase: 'not-the-passphrase-1!' })).rejects.toThrow();
    const good = fs.readFileSync(backupFiles[0]!);
    const bad = Buffer.from(good);
    for (let i = 0; i < 64; i++) bad[Math.floor(bad.length * 0.8) + i]! ^= 0xff;
    fs.writeFileSync(backupFiles[0]!, bad);
    try {
      const damaged = await runPracticeRestore({ source: 'local' }).then((x) => x.ok, () => false);
      expect(damaged).toBe(false);
    } finally { fs.writeFileSync(backupFiles[0]!, good); }
    expect(await left()).toEqual([]);
  }, 300_000);
});

describe('a recovery file with the wrong credential key, as earlier setups wrote it', () => {
  it('is noticed by the practice restore and corrected, with the same recovery key', async () => {
    await become(oldBox);
    const recovery = await import('./env-recovery.service.js');
    const { credentialKeyForSetup } = await import('./setup.service.js');
    const { createSystemBackup } = await import('./backup.service.js');
    const { runPracticeRestore } = await import('./practice-restore.service.js');
    expect(credentialKeyForSetup()).toBe(oldBox.key);
    expect(credentialKeyForSetup('f'.repeat(64))).toBe(oldBox.key);

    const good = recovery.readRecoveryFile(recoveryKeys.old!)!;
    recovery.writeRecoveryFile(recoveryKeys.old!, { ...good, plaidEncryptionKey: 'f'.repeat(64) }, good.installationId);
    const made: string[] = [];
    const backup = async () => { made.push(...(await createSystemBackup(PASS, undefined, { includeAttachments: true })).files.map((f) => f.fileName)); };
    try {
      await backup();
      const r = await runPracticeRestore({ source: 'local', recoveryKey: recoveryKeys.old });
      expect(r).toMatchObject({ ok: false, recoveryKey: 'failed' });
      expect(r.problems.join()).toMatch(/now corrected: make a new backup/);
      expect(recovery.readRecoveryFile(recoveryKeys.old!)!.plaidEncryptionKey).toBe(oldBox.key);
      await backup();
      expect(await runPracticeRestore({ source: 'local', recoveryKey: recoveryKeys.old })).toMatchObject({ ok: true, recoveryKey: 'works' });
    } finally { for (const f of made) fs.rmSync(path.join(oldBox.dir, 'backups', '_system', f), { force: true }); }
  }, 300_000);
});

describe('losing the server and getting everything back', () => {
  it('restores every row, every file and every credential on a new server with its own keys', async () => {
    const b = await newBox('new');
    // Factory rows get their ids at random on every installation.
    await withClient(b.dbUrl, async (c) => {
      for (const t of ['coa_templates', 'state_estimate_rules', 'tax_est_adjustment_types', 'tax_parameters', 'ai_prompt_templates', 'payroll_provider_templates', 'ai_config', 'report_letters']) {
        await c.query(`UPDATE ${t} SET id = gen_random_uuid()`);
      }
    });
    await become(b);
    const { run } = await restoreVia(backupFiles, PASS, recoveryKeys.old);
    expect(run.error).toBeNull();
    expect(run.result!['warnings'], JSON.stringify(run.result!['tables'])).toEqual([]);
    expect(run.result!['partial']).toBe(false);
    expect(await compareDatabases(b)).toEqual([]);
    expect(await checkFiles(b)).toEqual([]);
    expect(await checkSecrets(b)).toEqual(SECRETS);
    expect(fs.readdirSync(path.join(b.dir, 'uploads')).filter((f) => f.startsWith('.') && f !== '.restore-tmp')).toEqual([]);
    expect(fs.readdirSync(path.join(b.dir, 'uploads', '.restore-tmp'))).toEqual([]);
  }, 180_000);

  it('without the recovery key says what does not work yet, and recovers when it is entered', async () => {
    const b = await newBox('late');
    await become(b);
    const { run, call } = await restoreVia(backupFiles, PASS);
    expect(run.status).toBe('complete');
    expect(run.result!['checklist'].encryption.status).toBe('warning');
    expect(run.result!['checklist'].offsite_backup.status).toBe('error');
    expect(run.result!['tfaLockedUsers']).toHaveLength(1);
    const fixed = await call(`/restore/runs/${run.runId}/recover-credentials`, { recoveryKey: recoveryKeys.old });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    expect(fixed.body.result.checklist.encryption.status).toBe('ok');
    expect(fixed.body.result.checklist.offsite_backup).toBeUndefined();
    expect(await checkSecrets(b)).toEqual(SECRETS);
    expect(await checkFiles(b)).toEqual([]);
  }, 180_000);

  it('refuses a damaged file and a wrong passphrase, leaves the server empty, and then restores', async () => {
    let b = await newBox('retry');
    await become(b);
    const wrong = await restoreVia(backupFiles, 'not-the-passphrase-1!');
    expect(wrong.run.status).toBe('failed');
    expect(await emptyBooks(b)).toBe(0);
    const bytes = fs.readFileSync(backupFiles[0]!);
    const bad = path.join(root, 'damaged.vmx');
    for (const damage of [
      () => bytes.subarray(0, bytes.length - 2000),
      () => { const c = Buffer.from(bytes); for (let i = 0; i < 64; i++) c[Math.floor(c.length / 3) + i]! ^= 0xff; return c; },
    ]) {
      fs.writeFileSync(bad, damage());
      const { run } = await restoreVia([bad], PASS);
      // Damage in one document may be reported instead; it must never look like a success.
      if (run.status === 'failed') { expect(run.error).toBeTruthy(); expect(await emptyBooks(b)).toBe(0); continue; }
      expect(run.result!['partial']).toBe(true);
      b = await newBox('retry2');
      await become(b);
    }
    const good = await restoreVia(backupFiles, PASS, recoveryKeys.old);
    expect(good.run.result?.['partial'], good.run.error ?? '').toBe(false);
    expect(await compareDatabases(b)).toEqual([]);
  }, 300_000);
});
