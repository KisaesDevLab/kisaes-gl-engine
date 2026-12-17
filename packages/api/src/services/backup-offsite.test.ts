// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Off-site copies against a small S3 server that is as strict as a picky
// S3-compatible service: no SDK checksum headers, no chunked bodies, and the
// signed SHA-256 must match what arrived.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const settings = new Map<string, string>();
vi.mock('./admin.service.js', () => ({
  getSetting: async (k: string) => settings.get(k) ?? null,
  setSetting: async (k: string, v: string) => { settings.set(k, v); },
}));

// The address guard refuses this machine itself, whatever the settings; it has its own tests.
vi.mock('../utils/url-safety.js', async (original) => {
  const { Agent } = await import('node:http');
  const { Agent: HttpsAgent } = await import('node:https');
  return { ...(await original<typeof import('../utils/url-safety.js')>()), makeSafeAgents: () => ({ httpAgent: new Agent(), httpsAgent: new HttpsAgent() }) };
});

const objects = new Map<string, Buffer>();
const log: string[] = [];
let faults: Array<'500' | 'cut' | 'lost'> = [];
let denied: 'PUT' | 'GET' | 'LIST' | 'DELETE' | null = null;
const server = http.createServer((req, res) => {
  const key = decodeURIComponent(new URL(req.url!, 'http://x').pathname).replace(/^\/bucket\//, '');
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    log.push(`${req.method} ${key}`);
    const refuse = (code: number, name: string) => { res.writeHead(code, { 'content-type': 'application/xml' }).end(`<Error><Code>${name}</Code><Message>${name}</Message></Error>`); };
    if (Object.keys(req.headers).some((h) => h.startsWith('x-amz-checksum') || h === 'x-amz-sdk-checksum-algorithm' || h === 'x-amz-trailer')) return refuse(400, 'UnsupportedHeader');
    if (req.method === 'PUT') {
      if (denied === 'PUT') return refuse(403, 'AccessDenied');
      const fault = faults.shift();
      if (fault === '500') return refuse(400, 'Broken');
      if (req.headers['content-length'] !== String(body.length)) return refuse(411, 'MissingContentLength');
      if (req.headers['x-amz-content-sha256'] !== crypto.createHash('sha256').update(body).digest('hex')) return refuse(400, 'XAmzContentSHA256Mismatch');
      if (fault !== 'lost') objects.set(key, fault === 'cut' ? body.subarray(0, body.length - 1) : body);
      return res.writeHead(200).end();
    }
    const listing = req.method === 'GET' && req.url!.includes('list-type');
    if (denied === (listing ? 'LIST' : req.method)) return refuse(403, 'AccessDenied');
    if (listing) {
      const prefix = new URL(req.url!, 'http://x').searchParams.get('prefix') ?? '';
      const found = [...objects].filter(([k]) => k.startsWith(prefix));
      return res.writeHead(200, { 'content-type': 'application/xml' }).end(`<ListBucketResult>${found.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join('')}</ListBucketResult>`);
    }
    const found = objects.get(key);
    if (req.method === 'DELETE') { objects.delete(key); return res.writeHead(204).end(); }
    if (!found) return req.method === 'HEAD' ? res.writeHead(404).end() : refuse(404, 'NoSuchKey');
    res.writeHead(200, { 'content-length': found.length });
    return res.end(req.method === 'HEAD' ? undefined : found);
  });
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offsite-'));
const TENANT = '11111111-1111-4111-8111-111111111111';
const DAY = 24 * 60 * 60 * 1000;
let svc: typeof import('./backup.service.js');
let S3: typeof import('./storage/s3.provider.js');
let saved: NodeJS.ProcessEnv;
let endpoint = '';

beforeAll(async () => {
  saved = { ...process.env };
  process.env['BACKUP_DIR'] = dir;
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  svc = await import('./backup.service.js');
  S3 = await import('./storage/s3.provider.js');
  svc.uploadRetry.baseMs = 0;
});
afterAll(() => {
  server.close();
  if (saved['BACKUP_DIR'] === undefined) delete process.env['BACKUP_DIR']; else process.env['BACKUP_DIR'] = saved['BACKUP_DIR'];
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  objects.clear(); settings.clear(); log.length = 0; faults = []; denied = null;
  fs.rmSync(dir, { recursive: true, force: true });
  const { encrypt } = await import('../utils/encryption.js');
  settings.set('backup_remote_provider', 's3');
  settings.set('backup_remote_config', JSON.stringify({ bucket: 'bucket', region: 'r', endpoint, accessKeyId: 'a', secret_access_key_encrypted: encrypt('s'), prefix: 'backups/' }));
});

function put(folder: string, name: string, ageDays: number, data = crypto.randomBytes(2000)): Buffer {
  const p = path.join(dir, folder, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  const t = new Date(Date.now() - ageDays * DAY);
  fs.utimesSync(p, t, t);
  return data;
}
const name = (n: string) => `kis-books-backup-${n}`;

describe('sending a backup off-site', () => {
  it('streams it, checks it is there, and records it under a clean key', async () => {
    const data = put('_system', name('a.vmx'), 0);
    expect(await svc.uploadBackupToRemote(name('a.vmx'), { path: path.join(dir, '_system', name('a.vmx')) }, '_system')).toEqual({ success: true });
    expect(objects.get(`backups/_system/backups/${name('a.vmx')}`)?.equals(data)).toBe(true);
    expect(await svc.listRemoteBackups()).toMatchObject([{ fileName: name('a.vmx'), size: 2000, tenantId: '_system' }]);
  });

  it('tries again when the service fails, cuts the file short, or loses it', async () => {
    put('_system', name('a.vmx'), 0);
    faults = ['500', 'cut', 'lost'];
    expect((await svc.uploadBackupToRemote(name('a.vmx'), { path: path.join(dir, '_system', name('a.vmx')) }, '_system')).success).toBe(true);
    expect(objects.get(`backups/_system/backups/${name('a.vmx')}`)?.length).toBe(2000);
  });

  it('is not recorded as sent when every attempt fails', async () => {
    put('_system', name('a.vmx'), 0);
    faults = ['cut', 'cut', 'cut', 'cut'];
    const r = await svc.uploadBackupToRemote(name('a.vmx'), { path: path.join(dir, '_system', name('a.vmx')) }, '_system');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/1999 bytes instead of 2000/);
    expect(await svc.listRemoteBackups()).toEqual([]);
  });
});

describe('testing the storage', () => {
  const provider = () => new S3.S3Provider({ bucket: 'bucket', endpoint, accessKeyId: 'k', secretAccessKey: 's', prefix: 'backups/' });
  const proof = async () => (await import('./storage/storage-proof.js')).proveStorage(provider(), '_system/backups');

  it('writes, lists, reads and deletes a file', async () => {
    expect(await proof()).toMatchObject({ status: 'healthy' });
    expect((await proof()).warning).toBeUndefined();
    expect(log.map((l) => l.split(' ')[0])).toEqual(expect.arrayContaining(['PUT', 'GET', 'DELETE']));
    expect([...objects.keys()]).toEqual([]);
  });

  it('says what a key may not do: write, read or list is an error, delete only a warning', async () => {
    for (const [method, status] of [['PUT', 'error'], ['GET', 'error'], ['LIST', 'error'], ['DELETE', 'healthy']] as const) {
      denied = method;
      const r = await proof();
      expect([method, r.status]).toEqual([method, status]);
      expect(r.error ?? r.warning).toMatch(/AccessDenied/);
    }
  });
});

describe('catching up', () => {
  it('sends the newest set when its upload never happened, and nothing twice', async () => {
    put('_system', name('old.vmx'), 3);
    put('_system', name('new.part1of2.vmx'), 1);
    put('_system', name('new.part2of2.vmx'), 1);
    put(TENANT, name('t.vmb'), 1);
    expect(await svc.catchUpRemoteBackups()).toEqual({ uploaded: 3, failed: 0 });
    expect([...objects.keys()].some((k) => k.includes('old'))).toBe(false);
    expect(new Set((await svc.listRemoteBackups()).filter((e) => e.tenantId === '_system').map((e) => e.tiers.join())).size).toBe(1);
    expect(await svc.catchUpRemoteBackups()).toEqual({ uploaded: 0, failed: 0 });
  });

  it('sends a file again that has vanished from the storage, but not when the storage is down', async () => {
    put('_system', name('a.vmx'), 1);
    await svc.catchUpRemoteBackups();
    objects.clear();
    expect(await svc.catchUpRemoteBackups()).toEqual({ uploaded: 1, failed: 0 });
    settings.set('backup_remote_config', settings.get('backup_remote_config')!.replace(endpoint, 'http://127.0.0.1:1'));
    expect(await svc.catchUpRemoteBackups()).toEqual({ uploaded: 0, failed: 0 });
    expect(await svc.listRemoteBackups()).toHaveLength(1);
  }, 60_000);

  it('starts with the system backup and stops at the first failure: a storage that is down must not hold up the backups', async () => {
    put('_system', name('s.vmx'), 1);
    put(TENANT, name('t.vmb'), 1);
    faults = ['500', '500', '500', '500'];
    expect(await svc.catchUpRemoteBackups()).toEqual({ uploaded: 0, failed: 1 });
    expect(log.some((l) => l.includes(TENANT))).toBe(false);
    expect(await svc.catchUpRemoteBackups()).toEqual({ uploaded: 2, failed: 0 });
  });

  it('leaves a backup alone that was just written', async () => {
    put('_system', name('a.vmx'), 0);
    expect(await svc.catchUpRemoteBackups()).toEqual({ uploaded: 0, failed: 0 });
  });
});

describe('what the off-site storage holds now', () => {
  it('is asked, not assumed: an emptied bucket or a changed file is noticed', async () => {
    put('_system', name('now.vmx'), 1);
    await svc.catchUpRemoteBackups();
    const check = async () => (await svc.newestSystemBackup('offsite'))!.check();
    expect(await check()).toBeNull();
    const [key] = [...objects.keys()];
    objects.set(key!, Buffer.from('x'));
    expect(await check()).toMatch(/not the file that was sent/);
    expect(await svc.catchUpRemoteBackups()).toEqual({ uploaded: 1, failed: 0 });
    expect(await check()).toBeNull();
    objects.clear();
    expect(await check()).toMatch(/no longer in the off-site storage/);
  });
});

describe('retention', () => {
  const entry = (file: string, ageDays: number, tiers = ['daily'], tenantId = '_system') => {
    const key = `${tenantId}/backups/${name(file)}`;
    objects.set(`backups/${key}`, Buffer.from('x'));
    return { key, fileName: name(file), size: 1, uploadedAt: new Date(Date.now() - ageDays * DAY).toISOString(), tenantId, tiers };
  };
  const gfs = { dailyDays: 14, weeklyWeeks: 8, monthlyMonths: 12, yearlyYears: 7 };

  it('off-site: never deletes the last good backup, however old, and keeps or drops a set as a whole', async () => {
    settings.set('backup_remote_manifest', JSON.stringify([
      entry('ancient.vmx', 900), // older than the newest
      entry('last.part1of2.vmx', 400), entry('last.part2of2.vmx', 400),
      entry('split.part1of2.vmx', 500, ['daily', 'yearly']), entry('split.part2of2.vmx', 500),
      entry('broken.part1of2.vmx', 300),
      entry('t.vmb', 800, ['daily'], TENANT),
    ]));
    await svc.purgeExpiredRemoteBackups(gfs);
    expect((await svc.listRemoteBackups()).map((e) => e.fileName.slice(17)).sort()).toEqual(
      ['last.part1of2.vmx', 'last.part2of2.vmx', 'split.part1of2.vmx', 'split.part2of2.vmx', 't.vmb']);
    expect(objects.size).toBe(5);
  });

  it('on this server: the same', async () => {
    put('_system', name('old.vmx'), 200);
    put('_system', name('last.part1of2.vmx'), 100);
    put('_system', name('last.part2of2.vmx'), 100);
    put('_system', name('db-old.vmb'), 90);
    put('_system', name('db-new.vmb'), 1);
    put(TENANT, name('t.vmb'), 300);
    expect(await svc.purgeExpiredLocalBackups(30)).toBe(2);
    expect(fs.readdirSync(path.join(dir, '_system')).sort()).toEqual([name('db-new.vmb'), name('last.part1of2.vmx'), name('last.part2of2.vmx')]);
    expect(fs.existsSync(path.join(dir, TENANT, name('t.vmb')))).toBe(true);
  });
});

describe('a backup that had to leave documents out', () => {
  it('does not replace the last one with all of them', async () => {
    const { db } = await import('../db/index.js');
    const { backupRuns } = await import('../db/schema/index.js');
    const { inArray } = await import('drizzle-orm');
    const row = (n: string, ok: boolean, ageDays: number) => ({
      kind: 'system_backup', status: ok ? 'success' : 'partial', artifactName: name(n), startedAt: new Date(Date.now() - ageDays * DAY),
      destinations: { files: { configured: true, ok } },
    });
    await db.insert(backupRuns).values([row('whole.vmx', true, 60), row('less.vmx', false, 1)]);
    try {
      put('_system', name('older.vmx'), 90);
      put('_system', name('whole.vmx'), 60);
      put('_system', name('less.vmx'), 1);
      expect(await svc.purgeExpiredLocalBackups(30)).toBe(1);
      expect(fs.readdirSync(path.join(dir, '_system')).sort()).toEqual([name('less.vmx'), name('whole.vmx')]);
    } finally { await db.delete(backupRuns).where(inArray(backupRuns.artifactName, [name('whole.vmx'), name('less.vmx')])); }
  });
});

describe('keys with a double slash from earlier versions', () => {
  it('are still read, measured and deleted', async () => {
    const p = new S3.S3Provider({ bucket: 'bucket', region: 'r', endpoint, accessKeyId: 'a', secretAccessKey: 's', prefix: 'backups/' });
    objects.set('backups//_system/backups/x', Buffer.from('old'));
    expect((await p.download('_system/backups/x')).toString()).toBe('old');
    expect(await p.statObject('_system/backups/x')).toEqual({ sizeBytes: 3 });
    const to = path.join(os.tmpdir(), `offsite-${crypto.randomUUID()}`);
    expect(await p.downloadToFile('_system/backups/x', to, 100)).toBe(3);
    fs.rmSync(to);
    expect(await p.exists('nothing')).toBe(false);
    expect(await p.statObject('nothing')).toBeNull();
    await p.delete('_system/backups/x');
    expect(objects.size).toBe(0);
  });
});
