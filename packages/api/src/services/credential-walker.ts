// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Finds everything encrypted under one PLAID_ENCRYPTION_KEY and writes it again
// under another. Used by the restore (a new server has its own key) and by
// scripts/rotate-encryption-keys.ts.
//
// Ciphertext lives in three places:
//   1. text columns, whatever their name (system_settings holds the scheduled
//      backup passphrase as a plain value);
//   2. JSON, as a json/jsonb column or as text (off-site backup and file
//      storage settings);
//   3. check-signature images, $UPLOAD_DIR/signatures/**/*.enc.
//
// A value is recognised by its shape and only rewritten when AES-GCM accepts
// it under the old key, so looking at every column is safe.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/index.js';
import { encrypt, encryptBuffer } from '../utils/encryption.js';
import { writeAtomicSync } from '../utils/atomic-write.js';

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
// iv (12 bytes) : tag (16 bytes) : ciphertext, base64. The last may be empty: encrypt('') is legal.
export const CIPHERTEXT_RE = /^[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]*={0,2}$/;
// The same shape for Postgres, anywhere inside a text.
const PG_PREFILTER = '[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:';

/** The key-derivation rule of utils/encryption.ts, for any key string. */
export function deriveStorageKey(keyMaterial: string): Buffer {
  if (keyMaterial.length === 64 && /^[0-9a-f]+$/i.test(keyMaterial)) return Buffer.from(keyMaterial, 'hex');
  return crypto.createHash('sha256').update(keyMaterial).digest();
}

function open(key: Buffer, ciphertext: string): Buffer {
  const [iv, tag, body] = ciphertext.split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv!, 'base64'));
  decipher.setAuthTag(Buffer.from(tag!, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(body!, 'base64')), decipher.final()]);
}

export type Verdict = 'rotate' | 'current' | 'unreadable';
export interface WalkReport {
  /** `table.column`, or `files:signatures`. */
  perSite: Record<string, Record<Verdict, number>>;
  totals: Record<Verdict, number>;
  /** Where values are that neither key opens (a few). */
  unreadableSamples: string[];
}

export const emptyWalkReport = (): WalkReport => ({ perSite: {}, totals: { rotate: 0, current: 0, unreadable: 0 }, unreadableSamples: [] });

/** Rewrites from `oldKey` to the key in PLAID_ENCRYPTION_KEY. `apply: false` only counts. */
export class CredentialWalker {
  constructor(
    private readonly oldKey: Buffer,
    private readonly newKey: Buffer,
    private readonly apply: boolean,
    readonly report: WalkReport = emptyWalkReport(),
  ) {}

  private count(site: string, v: Verdict, where: string): void {
    (this.report.perSite[site] ??= { rotate: 0, current: 0, unreadable: 0 })[v] += 1;
    this.report.totals[v] += 1;
    if (v === 'unreadable' && this.report.unreadableSamples.length < 20) this.report.unreadableSamples.push(where);
  }

  /** The plaintext when the value has to be rewritten, else null. */
  private classify(site: string, value: string, where: string): Buffer | null {
    let plain: Buffer | null = null;
    let verdict: Verdict = 'current';
    try { open(this.newKey, value); } catch {
      try { plain = open(this.oldKey, value); verdict = 'rotate'; } catch { verdict = 'unreadable'; }
    }
    this.count(site, verdict, where);
    return plain;
  }

  private json(site: string, node: unknown, where: string): { value: unknown; changed: boolean } {
    if (typeof node === 'string') {
      if (!CIPHERTEXT_RE.test(node)) return { value: node, changed: false };
      const plain = this.classify(site, node, where);
      return plain ? { value: encrypt(plain.toString('utf8')), changed: true } : { value: node, changed: false };
    }
    if (!node || typeof node !== 'object') return { value: node, changed: false };
    let changed = false;
    const walk = (n: unknown) => { const r = this.json(site, n, where); changed ||= r.changed; return r.value; };
    const value = Array.isArray(node) ? node.map(walk) : Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    return { value, changed };
  }

  /** Every text and JSON column of the public schema. Run it inside a transaction. */
  async database(tx: DbOrTx): Promise<void> {
    const res = await tx.execute(sql`
      SELECT c.table_name, c.column_name, c.data_type
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.data_type IN ('text', 'character varying', 'json', 'jsonb')
      ORDER BY c.table_name, c.ordinal_position`);
    const byTable = new Map<string, Array<{ name: string; type: string }>>();
    for (const r of res.rows as Array<{ table_name: string; column_name: string; data_type: string }>) {
      if (!IDENT_RE.test(r.table_name) || !IDENT_RE.test(r.column_name)) continue;
      (byTable.get(r.table_name) ?? byTable.set(r.table_name, []).get(r.table_name)!).push({ name: r.column_name, type: r.data_type });
    }
    for (const [table, columns] of byTable) await this.table(tx, table, columns);
  }

  private async table(tx: DbOrTx, table: string, columns: Array<{ name: string; type: string }>): Promise<void> {
    // One pass over the table; rows without ciphertext never leave the database.
    const hit = sql.join(columns.map((c) => sql`${sql.identifier(c.name)}::text ~ ${PG_PREFILTER}`), sql` OR `);
    const list = sql.join(columns.map((c) => sql`${sql.identifier(c.name)}::text AS ${sql.identifier(c.name)}`), sql`, `);
    // Rows are addressed by ctid: not every table has an id, and it holds for this statement's snapshot.
    const rows = (await tx.execute(sql`SELECT ctid::text AS "_rid", ${list} FROM ${sql.identifier(table)} WHERE ${hit}`)).rows as Array<Record<string, string | null>>;
    for (const row of rows) {
      const set: ReturnType<typeof sql>[] = [];
      for (const { name, type } of columns) {
        const value = row[name];
        if (value === null || value === undefined) continue;
        const site = `${table}.${name}`;
        const where = `${site} ctid=${row['_rid']}`;
        const isJson = type === 'json' || type === 'jsonb';
        if (!isJson && CIPHERTEXT_RE.test(value)) {
          const plain = this.classify(site, value, where);
          if (plain) set.push(sql`${sql.identifier(name)} = ${encrypt(plain.toString('utf8'))}`);
          continue;
        }
        if (!isJson && !/^\s*[[{"]/.test(value)) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(value); } catch { continue; }
        const r = this.json(site, parsed, where);
        if (r.changed) set.push(sql`${sql.identifier(name)} = ${JSON.stringify(r.value)}${type === 'jsonb' ? sql`::jsonb` : type === 'json' ? sql`::json` : sql``}`);
      }
      // All columns of a row in one update: a second one would need the row's new address.
      if (set.length > 0 && this.apply) {
        await tx.execute(sql`UPDATE ${sql.identifier(table)} SET ${sql.join(set, sql`, `)} WHERE ctid = ${row['_rid']}::tid`);
      }
    }
  }

  /** Check-signature images. `keepOldAs` keeps the old ciphertext beside the file under that suffix. */
  signatureFiles(uploadDir: string, keepOldAs?: string): void {
    const files: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile() && e.name.endsWith('.enc')) files.push(p);
      }
    };
    walk(path.join(uploadDir, 'signatures'));
    for (const f of files) {
      const raw = fs.readFileSync(f, 'utf8').trim();
      if (!CIPHERTEXT_RE.test(raw)) { this.count('files:signatures', 'unreadable', f); continue; }
      const plain = this.classify('files:signatures', raw, f);
      if (!plain || !this.apply) continue;
      const mode = fs.statSync(f).mode & 0o777;
      if (keepOldAs) {
        // Never over an existing copy: a resumed run must not replace the original.
        const copy = `${f}.${keepOldAs}`;
        if (!fs.existsSync(copy)) fs.copyFileSync(f, copy);
        fs.chmodSync(copy, 0o600);
      }
      writeAtomicSync(f, encryptBuffer(plain), mode);
    }
  }
}
