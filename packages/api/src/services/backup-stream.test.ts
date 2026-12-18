// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { EncryptedSpool, GcmFileWriter, backupTempPath, cursorRows, removeStaleBackupTemps, type ByteSink } from './backup-stream.js';
import { decryptEntry, decryptWithPassphrase, encryptEntry, openPassphraseFile, verifyPassphraseFile } from './portable-encryption.service.js';
import { SystemDumpWriter, decodeSystemDump } from './system-dump-codec.js';
import { readTenantPackage, readTenantPackageMulti, writeTenantPackage, writeTenantPackageMulti, type PackageAttachment } from './vmx-package.js';

const PASS = 'correct horse battery staple';
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-stream-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

async function* files(...list: PackageAttachment[]): AsyncGenerator<PackageAttachment> { yield* list; }

describe('streamed encryption keeps the existing file layouts', () => {
  it('GcmFileWriter output is a package entry', async () => {
    const key = crypto.randomBytes(32);
    const p = path.join(dir, 'e');
    const w = await GcmFileWriter.create(p, key);
    const chunks = [crypto.randomBytes(5), crypto.randomBytes(3_000_001), Buffer.alloc(0), crypto.randomBytes(17)];
    for (const c of chunks) await w.write(c);
    expect(await w.finish()).toBe(fs.statSync(p).size);
    expect(decryptEntry(key, fs.readFileSync(p)).equals(Buffer.concat(chunks))).toBe(true);
  });

  it('encryptEntry round-trips across its block boundary, and empty', () => {
    const key = crypto.randomBytes(32);
    for (const n of [0, 1, 1024 * 1024, 1024 * 1024 + 1]) {
      const plain = crypto.randomBytes(n);
      expect(decryptEntry(key, encryptEntry(key, plain)).equals(plain)).toBe(true);
    }
  });

  it('openPassphraseFile output opens with the passphrase, and verifies as a stream', async () => {
    const p = path.join(dir, 'b.vmb');
    const w = await openPassphraseFile(p, PASS);
    await w.write(Buffer.from('hello '));
    await w.write(Buffer.from('world'));
    await w.finish();
    expect(decryptWithPassphrase(fs.readFileSync(p), PASS).toString()).toBe('hello world');
    await expect(verifyPassphraseFile(p, PASS)).resolves.toBeUndefined();
    await expect(verifyPassphraseFile(p, 'wrong passphrase')).rejects.toThrow(/Incorrect passphrase or corrupted/);
    const bytes = fs.readFileSync(p);
    bytes[bytes.length - 1]! ^= 1;
    fs.writeFileSync(p, bytes);
    await expect(verifyPassphraseFile(p, PASS)).rejects.toThrow(/Incorrect passphrase or corrupted/);
    fs.writeFileSync(p, bytes.subarray(0, 20));
    await expect(verifyPassphraseFile(p, PASS)).rejects.toThrow(/too small/);
  });
});

describe('EncryptedSpool', () => {
  it('reads back what was written, stores nothing readable, and deletes itself', async () => {
    const p = path.join(dir, 's');
    const spool = await EncryptedSpool.create(p);
    const data = Buffer.from('a readable secret '.repeat(200_000));
    for (let i = 0; i < data.length; i += 700_001) await spool.write(data.subarray(i, i + 700_001));
    const got: Buffer[] = [];
    for await (const c of spool.chunks(1_500_000)) got.push(c);
    expect(got.slice(0, -1).every((c) => c.length === 1_500_000)).toBe(true);
    expect(Buffer.concat(got).equals(data)).toBe(true);
    expect(fs.readFileSync(p).includes('readable secret')).toBe(false);
    await spool.dispose();
    expect(fs.existsSync(p)).toBe(false);
  });
});

describe('packages written from a stream', () => {
  it('a data writer gives the same package as a data object', async () => {
    const p = path.join(dir, 'a.vmx');
    const r = await writeTenantPackage(p, PASS, async (write: ByteSink) => {
      await write(Buffer.from('{"a":'));
      await write(Buffer.from('[1,2]}'));
    }, files({ id: 'x', buffer: Buffer.from('file x') }));
    expect(r).toEqual({ size: fs.statSync(p).size, attachmentCount: 1 });
    const pkg = await readTenantPackage(p, PASS);
    expect(pkg.data).toEqual({ a: [1, 2] });
    const got = [];
    for await (const a of pkg.attachments()) got.push(a.buffer.toString());
    expect(got).toEqual(['file x']);
    expect(fs.readdirSync(dir)).toEqual(['a.vmx']);
  });

  it('a failure part way leaves no file behind, single or multi-part', async () => {
    async function* broken(): AsyncGenerator<PackageAttachment> {
      yield { id: 'x', buffer: crypto.randomBytes(2_000_000) };
      throw new Error('source failed');
    }
    await expect(writeTenantPackage(path.join(dir, 'a.vmx'), PASS, {}, broken())).rejects.toThrow('source failed');
    await expect(writeTenantPackage(path.join(dir, 'b.vmx'), PASS, async () => { throw new Error('db failed'); }, files())).rejects.toThrow('db failed');
    await expect(writeTenantPackageMulti({
      outDir: dir, baseName: 'c', passphrase: PASS, data: {}, attachments: broken(), partMaxBytes: 1024 * 1024,
    })).rejects.toThrow('source failed');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('a spooled dump larger than a part is split and read back whole', async () => {
    const spool = await EncryptedSpool.create(path.join(dir, 'spool'));
    const out = new SystemDumpWriter(spool.write);
    await out.start(null);
    const rows = Array.from({ length: 400 }, (_, i) => ({ id: `t${i}`, name: crypto.randomBytes(4000).toString('hex') }));
    for (const row of rows) await out.identityRow('tenants', JSON.stringify(row));
    await out.tenantTable('t0', 'empty_table');
    await out.tenantRow('t0', 'accounts', '{"id":1}');
    await out.globalTable('empty_global');
    await out.globalRow('system_settings', '{"key":"k"}');
    await out.finish({ format: 'kis-books-system-v2' });
    const multi = await writeTenantPackageMulti({
      outDir: dir, baseName: 'm', passphrase: PASS, data: null, dataSpool: spool, attachments: files(), partMaxBytes: 1024 * 1024,
    });
    await spool.dispose();
    expect(multi.partCount).toBeGreaterThan(2);
    const { data } = await readTenantPackageMulti(multi.files.map((f) => f.path), PASS);
    expect(data).toMatchObject({
      tenants: rows,
      tenant_data: { t0: { empty_table: [], accounts: [{ id: 1 }] } },
      global_tables: { empty_global: [], system_settings: [{ key: 'k' }] },
      metadata: { format: 'kis-books-system-v2', checksum: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
    });
  });

  it('the metadata checksum is the hash of every line before it', async () => {
    const chunks: Buffer[] = [];
    const out = new SystemDumpWriter(async (c) => { chunks.push(c); });
    await out.start({ hostId: 'h' });
    await out.identityRow('users', '{"id":"é"}');
    await out.finish({});
    const text = Buffer.concat(chunks);
    const meta = decodeSystemDump(text).metadata as { checksum: string };
    const before = text.subarray(0, text.lastIndexOf('{"k":"meta"'));
    expect(meta.checksum).toBe('sha256:' + crypto.createHash('sha256').update(before).digest('hex'));
  });
});

describe('cursorRows', () => {
  it('returns every row with the values a plain query gives', async () => {
    const query = sql`SELECT g AS n, (g || '.1234')::numeric(19,4) AS money, '2026-01-02'::date AS d,
      '2026-01-02 03:04:05.678+00'::timestamptz AS ts, jsonb_build_object('a', g) AS j, NULL::text AS empty, repeat('x', g % 5000) AS wide
      FROM generate_series(1, 5234) g`;
    const plain = (await db.execute(query)).rows;
    const got: unknown[] = [];
    await db.transaction(async (tx) => {
      for await (const batch of cursorRows(tx, query)) got.push(...batch.map((b) => { expect(b.json).toBe(JSON.stringify(b.row)); return b.row; }));
      // The cursor is closed, so the next table can use one.
      for await (const batch of cursorRows(tx, sql`SELECT 1 AS one WHERE false`)) got.push(...batch);
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    expect(got).toEqual(plain);
  });

  it('reports the query\'s own error', async () => {
    await expect(db.transaction(async (tx) => {
      for await (const _ of cursorRows(tx, sql`SELECT 1 / (g - 3) FROM generate_series(1, 5) g`)) { /* drain */ }
    })).rejects.toThrow(/division by zero|Failed query/);
  });
});

describe('removeStaleBackupTemps', () => {
  it('deletes only old temporary files', () => {
    const old = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    const stale = backupTempPath(dir, 'kis-books-backup-1.vmb');
    const stalePart = path.join(dir, '.kis-books-backup-1.tmp-part2');
    const fresh = backupTempPath(dir, 'kis-books-backup-2.vmb');
    const backup = path.join(dir, 'kis-books-backup-0.vmb');
    for (const f of [stale, stalePart, fresh, backup]) fs.writeFileSync(f, 'x');
    for (const f of [stale, stalePart, backup]) fs.utimesSync(f, old, old);
    removeStaleBackupTemps(dir);
    expect(fs.readdirSync(dir).sort()).toEqual([path.basename(fresh), path.basename(backup)].sort());
  });
});
