// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DumpReader, RowSpool } from './dump-reader.js';
import { openRestoreBundle } from './restore-bundle.js';
import { encryptWithPassphrase } from './portable-encryption.service.js';
import { encodeSystemDump, SystemDumpWriter } from './system-dump-codec.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dump-reader-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const nasty = { id: 'r1', text: 'a "q" \\ {[]}:, \n \u2028 é 𝄞 \\"', nested: { tables: { accounts: [{ id: 'not a row' }] }, arr: [[], {}, [1, 'x']] }, n: -1.5e3, no: null, yes: true };
const metadata = { format: 'kis-books-system-v2', backup_type: 'system', tenant_count: 1, note: '}{' };
const content = {
  metadata,
  installation_files: { sentinel: 'c2VudA==', hostId: 'h', envRecovery: null },
  tenants: [{ id: 't1', name: 'T' }, { id: 't2', name: 'U' }],
  users: [{ id: 'u1' }],
  user_tenant_access: [{ user_id: 'u1', tenant_id: 't1' }],
  global_tables: { system_settings: [{ key: 'k', value: '"}]' }], empty_global: [], shared: [{ id: 'global' }] },
  tenant_data: { t1: { accounts: [nasty, { id: 'r2' }], shared: [{ id: 'one' }], empty_tenant: [] }, t2: { accounts: [{ id: 'r3' }] } },
};

async function read(data: Buffer, size: () => number) {
  const rows = await RowSpool.create(path.join(dir, crypto.randomUUID()));
  try {
    const reader = new DumpReader(rows);
    for (let at = 0; at < data.length;) { const n = size(); await reader.write(data.subarray(at, at + n)); at += n; }
    await reader.end();
    const tables: Record<string, unknown[]> = {};
    for (const t of rows.names()) {
      tables[t] = [];
      for await (const batch of rows.batches(t)) tables[t]!.push(...batch.map((r) => JSON.parse(r) as unknown));
      expect(rows.count(t)).toBe(tables[t]!.length);
    }
    return { ...reader.head, tables };
  } finally { await rows.dispose(); }
}

const expected = {
  tenants: content.tenants, users: content.users, user_tenant_access: content.user_tenant_access,
  system_settings: content.global_tables.system_settings, empty_global: [], empty_tenant: [],
  shared: expect.arrayContaining([{ id: 'global' }, { id: 'one' }]) as unknown,
  accounts: [nasty, { id: 'r2' }, { id: 'r3' }],
};

describe('DumpReader', () => {
  let streamed: Buffer;
  beforeAll(async () => {
    const parts: Buffer[] = [];
    const w = new SystemDumpWriter(async (b) => { parts.push(Buffer.from(b)); });
    await w.start(content.installation_files);
    for (const r of content.tenants) await w.identityRow('tenants', JSON.stringify(r));
    for (const r of content.users) await w.identityRow('users', JSON.stringify(r));
    for (const r of content.user_tenant_access) await w.identityRow('uta', JSON.stringify(r));
    for (const [t, rows] of Object.entries(content.global_tables)) { await w.globalTable(t); for (const r of rows) await w.globalRow(t, JSON.stringify(r)); }
    for (const [id, tables] of Object.entries(content.tenant_data)) for (const [t, rows] of Object.entries(tables)) { await w.tenantTable(id, t); for (const r of rows) await w.tenantRow(id, t, JSON.stringify(r)); }
    await w.finish(metadata);
    streamed = Buffer.concat(parts);
  });

  it.each([
    ['lines, metadata last (written today)', () => streamed],
    ['lines, metadata first (0.9.x)', () => encodeSystemDump(content)],
    ['one document (oldest)', () => Buffer.from(JSON.stringify(content))],
    ['one document, indented', () => Buffer.from(JSON.stringify(content, null, 2))],
  ])('reads %s, whatever the size of the pieces', async (_name, make) => {
    const data = make();
    for (const size of [() => 1, () => 7, () => 1 + Math.floor(Math.random() * 300), () => data.length]) {
      const got = await read(data, size);
      expect(got.tables).toEqual(expected);
      expect(got.metadata).toMatchObject(metadata);
      expect(got.installationFiles).toEqual(content.installation_files);
    }
  });

  it('reads a 0.9.x system dump, whose metadata line carries checksum "" (filled in after encoding)', async () => {
    // What 0.9.241 wrote: encodeSystemDump with the metadata object still at
    // checksum: '' (backup.service set the real value after encoding).
    const v0_9 = encodeSystemDump({ ...content, metadata: { ...metadata, checksum: '' } });
    const got = await read(v0_9, () => 64);
    expect(got.tables).toEqual(expected);
    // A non-empty value in that early line never covered the dump either.
    const stale = encodeSystemDump({ ...content, metadata: { ...metadata, checksum: 'sha256:' + '0'.repeat(64) } });
    expect((await read(stale, () => 64)).tables).toEqual(expected);
  });

  it('reads a company backup: tables, with the metadata at the end', async () => {
    const got = await read(Buffer.from(JSON.stringify({ tables: { accounts: [nasty], tags: [] }, metadata: { tenantId: 't1' } })), () => 5);
    expect(got.tables).toEqual({ accounts: [nasty], tags: [] });
    expect(got.metadata).toEqual({ tenantId: 't1' });
  });

  it('takes version 1 settings from system_config, but not beside global_tables', async () => {
    const v1 = { system_config: { system_settings: [{ key: 'smtp_host' }] } };
    expect((await read(Buffer.from(JSON.stringify(v1)), () => 9)).tables).toEqual({ system_settings: [{ key: 'smtp_host' }] });
    const both = { ...v1, global_tables: { system_settings: [{ key: 'new' }] } };
    expect((await read(Buffer.from(JSON.stringify(both)), () => 9)).tables).toEqual({ system_settings: [{ key: 'new' }] });
  });

  it('refuses a document that stops early and lines that do not match their checksum', async () => {
    const doc = Buffer.from(JSON.stringify(content));
    for (const cut of [1, 50, doc.length >> 1, doc.length - 1]) await expect(read(doc.subarray(0, cut), () => 64)).rejects.toThrow();
    const changed = Buffer.from(streamed.toString('utf8').replace('"r3"', '"r4"'));
    await expect(read(changed, () => 64)).rejects.toThrow(/checksum/);
  });

  it('keeps thousands of rows in order across blocks', async () => {
    const list = Array.from({ length: 5000 }, (_, i) => ({ id: i, pad: 'x'.repeat(i % 900) }));
    const got = await read(Buffer.from(JSON.stringify({ tables: { a: list, b: [{ id: 1 }] } })), () => 65536);
    expect(got.tables['a']).toEqual(list);
  });
});

describe('openRestoreBundle for a single encrypted file', () => {
  const PASS = 'Correct-Horse-Battery-9!';
  it('opens it, leaves nothing behind, and refuses a wrong passphrase or any changed byte', async () => {
    const file = path.join(dir, 'company.vmb');
    const work = path.join(dir, 'work');
    const sealed = encryptWithPassphrase(Buffer.from(JSON.stringify({ tables: { accounts: [nasty] }, metadata: { tenantId: 't1' } })), PASS);
    fs.writeFileSync(file, sealed);
    const b = await openRestoreBundle([file], PASS, work);
    expect(b.metadata).toEqual({ tenantId: 't1' });
    expect(b.rows.count('accounts')).toBe(1);
    await b.dispose();
    await expect(openRestoreBundle([file], 'Wrong-Passphrase-1!', work)).rejects.toThrow();
    for (const at of [sealed.length - 1, sealed.length - 40, sealed.length >> 1]) {
      const bad = Buffer.from(sealed);
      bad[at]! ^= 1;
      fs.writeFileSync(file, bad);
      await expect(openRestoreBundle([file], PASS, work)).rejects.toThrow();
    }
    expect(fs.readdirSync(work)).toEqual([]);
  });
});
