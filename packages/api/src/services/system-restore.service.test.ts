// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'crypto';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  topoOrderTables,
  restoreRows,
  buildRestoreChecklist,
  findUndecryptableTotpUsers,
  resyncOwnedSequences,
} from './system-restore.service.js';
import { RowSpool } from './dump-reader.js';
import { encrypt } from '../utils/encryption.js';

async function spoolOf(sections: Record<string, Record<string, unknown>[]>): Promise<RowSpool> {
  const rows = await RowSpool.create(path.join(os.tmpdir(), `srt-${crypto.randomUUID()}`));
  for (const [t, list] of Object.entries(sections)) for (const r of list) await rows.add(t, Buffer.from(JSON.stringify(r)));
  await rows.flush();
  return rows;
}

// Production always runs the restore inside db.transaction (setup.routes).
async function restoreInTx(sections: Record<string, Record<string, unknown>[]>) {
  const rows = await spoolOf(sections);
  try { return await db.transaction((tx) => restoreRows(tx, rows, os.tmpdir())); } finally { await rows.dispose(); }
}

describe('topoOrderTables', () => {
  it('orders parents before children (chain)', () => {
    const { order, cyclic } = topoOrderTables(
      ['journal_lines', 'transactions', 'accounts'],
      [
        { child: 'journal_lines', parent: 'transactions' },
        { child: 'transactions', parent: 'accounts' },
      ],
    );
    expect(order).toEqual(['accounts', 'transactions', 'journal_lines']);
    expect(cyclic).toEqual([]);
  });

  it('handles diamonds deterministically', () => {
    const { order } = topoOrderTables(
      ['d', 'b', 'c', 'a'],
      [
        { child: 'b', parent: 'a' },
        { child: 'c', parent: 'a' },
        { child: 'd', parent: 'b' },
        { child: 'd', parent: 'c' },
      ],
    );
    expect(order).toEqual(['a', 'b', 'c', 'd']);
  });

  it('reports cycles and still returns every table', () => {
    const { order, cyclic } = topoOrderTables(
      ['x', 'y', 'z'],
      [
        { child: 'x', parent: 'y' },
        { child: 'y', parent: 'x' },
      ],
    );
    expect(order).toHaveLength(3);
    expect(order[0]).toBe('z');
    expect(cyclic).toEqual(['x', 'y']);
  });

  it('ignores edges pointing outside the table set', () => {
    const { order, cyclic } = topoOrderTables(['a'], [{ child: 'a', parent: 'not_in_bundle' }]);
    expect(order).toEqual(['a']);
    expect(cyclic).toEqual([]);
  });
});

describe('restoreRows', () => {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();

  afterEach(async () => {
    await db.execute(sql`DELETE FROM users WHERE id = ${userId}`);
    await db.execute(sql`DELETE FROM tenants WHERE id = ${tenantId}`);
    await db.execute(sql`DELETE FROM system_settings WHERE key IN ('smtp_host', 'smtp_pass')`);
    await db.execute(sql`DELETE FROM plaid_config WHERE webhook_url = 'https://restore-test.example.com'`);
  });

  it('restores FK-dependent tables regardless of map order and reports stats', async () => {
    // users depends on tenants via FK; feed users FIRST to prove ordering.
    const report = await restoreInTx({
      users: [
        {
          id: userId,
          tenant_id: tenantId,
          email: `restore-test-${userId}@example.com`,
          password_hash: 'x'.repeat(20),
        },
      ],
      tenants: [{ id: tenantId, name: 'Restore Test', slug: `restore-test-${tenantId.slice(0, 8)}` }],
    });

    expect(report.totals.failed).toBe(0);
    expect(report.perTable['tenants']!.inserted).toBe(1);
    expect(report.perTable['users']!.inserted).toBe(1);

    const check = await db.execute(sql`SELECT id FROM users WHERE id = ${userId}`);
    expect(check.rows).toHaveLength(1);
  });

  it('reports (not swallows) rows that keep failing, without blocking others', async () => {
    const report = await restoreInTx({
      tenants: [{ id: tenantId, name: 'Restore Test', slug: `restore-test-${tenantId.slice(0, 8)}` }],
      users: [
        {
          id: userId,
          // Dangling FK: this tenant id does not exist and is not in the bundle.
          tenant_id: crypto.randomUUID(),
          email: `restore-test-${userId}@example.com`,
          password_hash: 'x'.repeat(20),
        },
      ],
    });

    expect(report.perTable['tenants']!.inserted).toBe(1);
    expect(report.perTable['users']!.failed).toBe(1);
    expect(report.perTable['users']!.sampleErrors.length).toBeGreaterThan(0);
    expect(report.totals.failed).toBe(1);
  });

  it('a failing row does not poison later rows in the transaction (no 25P02 cascade)', async () => {
    const badUser = crypto.randomUUID();
    const goodUser = crypto.randomUUID();
    try {
      const report = await restoreInTx({
        tenants: [{ id: tenantId, name: 'Restore Test', slug: `restore-test-${tenantId.slice(0, 8)}` }],
        users: [
          // First row FAILS (dangling tenant FK). Without a per-row savepoint
          // this aborts the transaction and the NEXT row dies with 25P02.
          { id: badUser, tenant_id: crypto.randomUUID(), email: `bad-${badUser}@example.com`, password_hash: 'x'.repeat(20) },
          // Second row is valid (references the restored tenant) and MUST still
          // insert — proving the earlier failure did not cascade.
          { id: goodUser, tenant_id: tenantId, email: `good-${goodUser}@example.com`, password_hash: 'x'.repeat(20) },
        ],
      });

      expect(report.perTable['users']!.failed).toBe(1);
      expect(report.perTable['users']!.inserted).toBe(1);
      const check = await db.execute(sql`SELECT id FROM users WHERE id = ${goodUser}`);
      expect(check.rows).toHaveLength(1);
    } finally {
      await db.execute(sql`DELETE FROM users WHERE id IN (${badUser}, ${goodUser})`);
    }
  });

  it('a later row can be the parent of an earlier one, and a big table is split only around the bad row', async () => {
    const t = `rr_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    await db.execute(sql.raw(`CREATE TABLE ${t} (id int PRIMARY KEY, parent int REFERENCES ${t}(id), name text NOT NULL)`));
    try {
      const list = Array.from({ length: 2500 }, (_, i) => ({ id: i, parent: i < 2499 ? 2499 : null, name: i === 1700 ? null : `secret ${i}` }));
      const report = await restoreInTx({ [t]: list });
      expect(report.perTable[t]).toMatchObject({ attempted: 2500, inserted: 2499, failed: 1, conflicts: 0 });
      // The reason, without the person's data in it.
      expect(report.perTable[t]!.sampleErrors.join(' ')).not.toContain('secret');
      const n = await db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${t} WHERE parent = 2499`));
      expect((n.rows[0] as { n: number }).n).toBe(2498);
    } finally {
      await db.execute(sql.raw(`DROP TABLE ${t}`));
    }
  });

  it('names columns and tables of a newer version instead of dropping their values in silence', async () => {
    const report = await restoreInTx({
      tenants: [{ id: tenantId, name: 'Restore Test', slug: `restore-test-${tenantId.slice(0, 8)}`, from_the_future: 'x', also_new: null }],
      table_of_the_future: [{ id: 1 }],
    });
    expect(report.unknownColumns).toEqual(['tenants.from_the_future']);
    expect(report.perTable['table_of_the_future']!.failed).toBe(1);
  });

  it('checklist probes credential decryptability and flags a key mismatch', async () => {
    // Decryptable with the current PLAID_ENCRYPTION_KEY → ok.
    await restoreInTx({
      plaid_config: [
        {
          id: crypto.randomUUID(),
          environment: 'sandbox',
          client_id_encrypted: encrypt('plaid-client-id'),
          webhook_url: 'https://restore-test.example.com',
        },
      ],
    });
    let checklist = await buildRestoreChecklist(db);
    expect(checklist['plaid']!.status).toBe('ok');
    expect(checklist['encryption']!.status).toBe('ok');

    // Ciphertext from a DIFFERENT key → warning.
    await db.execute(sql`
      UPDATE plaid_config
      SET client_id_encrypted = ${Buffer.from('aaaaaaaaaaaa').toString('base64') + ':' + Buffer.from('bbbbbbbbbbbbbbbb').toString('base64') + ':' + Buffer.from('cccc').toString('base64')}
      WHERE webhook_url = 'https://restore-test.example.com'
    `);
    checklist = await buildRestoreChecklist(db);
    expect(checklist['encryption']!.status).toBe('warning');
  });
});

describe('resyncOwnedSequences', () => {
  const madeTables: string[] = [];
  afterEach(async () => {
    for (const t of madeTables.splice(0)) {
      await db.execute(sql.raw(`DROP TABLE IF EXISTS ${t} CASCADE`));
    }
  });
  const uniq = (p: string) => p + crypto.randomUUID().replace(/-/g, '').slice(0, 10);

  it('advances an owned sequence past the max existing id', async () => {
    const t = uniq('rzs_ok_');
    madeTables.push(t);
    await db.execute(sql.raw(`CREATE TABLE ${t} (id bigserial PRIMARY KEY, v int)`));
    await db.execute(sql.raw(`INSERT INTO ${t} (id, v) VALUES (500, 1)`));

    await resyncOwnedSequences(db);

    const r = await db.execute(sql.raw(`SELECT nextval(pg_get_serial_sequence('${t}', 'id')) AS n`));
    expect(Number((r.rows[0] as { n: string }).n)).toBeGreaterThan(500);
  });

  it('skips an un-settable sequence instead of aborting, and still resyncs the good ones', async () => {
    const good = uniq('rzs_good_');
    const bad = uniq('rzs_bad_');
    madeTables.push(good, bad);
    await db.execute(sql.raw(`CREATE TABLE ${good} (id bigserial PRIMARY KEY)`));
    await db.execute(sql.raw(`INSERT INTO ${good} (id) VALUES (250)`));
    // An owned sequence capped at MAXVALUE 5, but a column value of 999 above
    // it — setval(seq, 999) throws "out of bounds", the class of failure that
    // used to roll back the entire restore.
    await db.execute(sql.raw(`CREATE TABLE ${bad} (id int PRIMARY KEY)`));
    await db.execute(sql.raw(`CREATE SEQUENCE ${bad}_seq MAXVALUE 5 OWNED BY ${bad}.id`));
    await db.execute(sql.raw(`INSERT INTO ${bad} (id) VALUES (999)`));

    // Must NOT throw despite the un-settable sequence.
    await expect(resyncOwnedSequences(db)).resolves.toBeUndefined();

    // The good sequence was still resynced past its max.
    const r = await db.execute(sql.raw(`SELECT nextval(pg_get_serial_sequence('${good}', 'id')) AS n`));
    expect(Number((r.rows[0] as { n: string }).n)).toBeGreaterThan(250);
  });
});

describe('findUndecryptableTotpUsers (integration)', () => {
  const tenantId = crypto.randomUUID();
  const lockedId = crypto.randomUUID();
  const fineId = crypto.randomUUID();
  const legacyId = crypto.randomUUID();
  const foreignCiphertext =
    Buffer.from('aaaaaaaaaaaa').toString('base64') + ':' +
    Buffer.from('bbbbbbbbbbbbbbbb').toString('base64') + ':' +
    Buffer.from('cccc').toString('base64');

  afterEach(async () => {
    await db.execute(sql`DELETE FROM users WHERE tenant_id = ${tenantId}`);
    await db.execute(sql`DELETE FROM tenants WHERE id = ${tenantId}`);
  });

  it('lists only users whose TOTP ciphertext this server cannot open, super admins first', async () => {
    await db.execute(sql`INSERT INTO tenants (id, name, slug) VALUES (${tenantId}, 'totp-probe', ${'totp-' + tenantId.slice(0, 8)})`);
    const insertUser = (id: string, email: string, superAdmin: boolean, secret: string) => db.execute(sql`
      INSERT INTO users (id, tenant_id, email, password_hash, role, is_super_admin, tfa_enabled, tfa_methods, tfa_totp_secret_encrypted, tfa_totp_verified)
      VALUES (${id}, ${tenantId}, ${email}, 'x', 'owner', ${superAdmin}, true, 'totp', ${secret}, true)
    `);
    await insertUser(lockedId, `locked-${lockedId.slice(0, 8)}@example.com`, true, foreignCiphertext);
    await insertUser(fineId, `fine-${fineId.slice(0, 8)}@example.com`, false, encrypt('JBSWY3DPEHPK3PXP'));
    // pre-hardening plaintext base32 secret — still verifies, must not be flagged
    await insertUser(legacyId, `legacy-${legacyId.slice(0, 8)}@example.com`, false, 'JBSWY3DPEHPK3PXP');

    const locked = await findUndecryptableTotpUsers(db);
    const mine = locked.filter((u) => u.email.includes(lockedId.slice(0, 8)) || u.email.includes(fineId.slice(0, 8)) || u.email.includes(legacyId.slice(0, 8)));
    expect(mine).toEqual([{ email: `locked-${lockedId.slice(0, 8)}@example.com`, isSuperAdmin: true }]);

    const checklist = await buildRestoreChecklist(db);
    expect(checklist['tfa']?.status).toBe('error');
    expect(checklist['tfa']?.message).toContain(`locked-${lockedId.slice(0, 8)}@example.com`);
  });
});
