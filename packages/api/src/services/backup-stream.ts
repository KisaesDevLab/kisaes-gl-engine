// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Streaming pieces for backups. A backup used to hold every row, the JSON text
// and the encrypted bytes in memory at once (a company with 300,000 journal
// lines peaked above 3 GB), so a large company's backup got its container
// killed. Rows now go from a database cursor through the cipher to disk a
// batch at a time. The file formats are unchanged.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/index.js';

/** Where serialized backup bytes go. Awaiting it is the backpressure. */
export type ByteSink = (chunk: Buffer) => Promise<void>;

const FLUSH_BYTES = 1024 * 1024;

/** Write all of `buf` (a FileHandle write may be partial) at the file's current end. */
async function writeFully(handle: fs.promises.FileHandle, buf: Buffer, position: number): Promise<void> {
  let done = 0;
  while (done < buf.length) {
    // eslint-disable-next-line no-await-in-loop -- sequential by nature
    const { bytesWritten } = await handle.write(buf, done, buf.length - done, position + done);
    done += bytesWritten;
  }
}

/** Collects small pieces of text into blocks of about 1 MiB and counts and hashes them. */
export class TextBlocks {
  private parts: string[] = [];
  private pending = 0;
  private readonly hash = crypto.createHash('sha256');
  bytes = 0;

  constructor(private readonly sink: ByteSink) {}

  async write(text: string): Promise<void> {
    this.parts.push(text);
    this.pending += text.length;
    if (this.pending >= FLUSH_BYTES) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.parts.length === 0) return;
    const block = Buffer.from(this.parts.join(''));
    this.parts = [];
    this.pending = 0;
    this.hash.update(block);
    this.bytes += block.length;
    await this.sink(block);
  }

  /** `sha256:<hex>` of everything written so far. */
  async checksum(): Promise<string> {
    await this.flush();
    return `sha256:${this.hash.copy().digest('hex')}`;
  }
}

const IV_LENGTH = 12;
const TAG_LENGTH = 16;

/**
 * Writes `[prefix][IV(12)][authTag(16)][ciphertext]` (AES-256-GCM) to a file
 * as the plaintext arrives. The tag is only known at the end, so its place is
 * left blank and filled in by finish(). With an empty prefix this is
 * byte-compatible with encryptEntry(); with the passphrase header it is
 * byte-compatible with encryptWithPassphrase().
 */
export class GcmFileWriter {
  private position: number;
  private readonly tagPosition: number;
  /** Plaintext bytes written. */
  plainBytes = 0;

  private constructor(
    private readonly handle: fs.promises.FileHandle,
    private readonly cipher: crypto.CipherGCM,
    prefixLength: number,
  ) {
    this.tagPosition = prefixLength + IV_LENGTH;
    this.position = this.tagPosition + TAG_LENGTH;
  }

  static async create(filePath: string, key: Buffer, prefix: Buffer = Buffer.alloc(0)): Promise<GcmFileWriter> {
    const iv = crypto.randomBytes(IV_LENGTH);
    const handle = await fs.promises.open(filePath, 'w', 0o600);
    try {
      await writeFully(handle, Buffer.concat([prefix, iv, Buffer.alloc(TAG_LENGTH)]), 0);
      return new GcmFileWriter(handle, crypto.createCipheriv('aes-256-gcm', key, iv), prefix.length);
    } catch (err) {
      await handle.close().catch(() => undefined);
      throw err;
    }
  }

  readonly write: ByteSink = async (chunk) => {
    const enc = this.cipher.update(chunk);
    await writeFully(this.handle, enc, this.position);
    this.position += enc.length;
    this.plainBytes += chunk.length;
  };

  /** Fill in the auth tag, flush to disk and close. Returns the file size. */
  async finish(): Promise<number> {
    const last = this.cipher.final();
    await writeFully(this.handle, last, this.position);
    this.position += last.length;
    await writeFully(this.handle, this.cipher.getAuthTag(), this.tagPosition);
    await this.handle.sync();
    await this.handle.close();
    return this.position;
  }

  /** Close without finishing (the caller deletes the file). */
  async abort(): Promise<void> {
    await this.handle.close().catch(() => undefined);
  }
}

/**
 * A temporary file holding data whose size must be known before it can be
 * written out (the multi-part package names each segment "k of n"). It is
 * encrypted with a random key that exists only in this object, so nothing
 * readable is left behind if the process dies.
 */
export class EncryptedSpool {
  private readonly key = crypto.randomBytes(32);
  private readonly iv = crypto.randomBytes(16);
  private readonly cipher = crypto.createCipheriv('aes-256-ctr', this.key, this.iv);
  length = 0;

  private constructor(private readonly filePath: string, private readonly handle: fs.promises.FileHandle) {}

  static async create(filePath: string): Promise<EncryptedSpool> {
    return new EncryptedSpool(filePath, await fs.promises.open(filePath, 'w+', 0o600));
  }

  readonly write: ByteSink = async (chunk) => {
    await writeFully(this.handle, this.cipher.update(chunk), this.length);
    this.length += chunk.length;
  };

  /** The contents from the start, in pieces of `size` bytes (the last may be shorter). */
  async *chunks(size: number): AsyncGenerator<Buffer> {
    const decipher = crypto.createDecipheriv('aes-256-ctr', this.key, this.iv);
    for (let at = 0; at < this.length; ) {
      const buf = Buffer.allocUnsafe(Math.min(size, this.length - at));
      let got = 0;
      while (got < buf.length) {
        // eslint-disable-next-line no-await-in-loop -- sequential by nature
        const { bytesRead } = await this.handle.read(buf, got, Math.min(buf.length - got, FLUSH_BYTES), at + got);
        if (bytesRead === 0) throw new Error('Backup temporary file is shorter than expected');
        decipher.update(buf.subarray(got, got + bytesRead)).copy(buf, got);
        got += bytesRead;
      }
      at += buf.length;
      yield buf;
    }
  }

  /** `length` bytes from `offset`, in any order. */
  async readAt(offset: number, length: number): Promise<Buffer> {
    const buf = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      // eslint-disable-next-line no-await-in-loop -- sequential by nature
      const { bytesRead } = await this.handle.read(buf, got, length - got, offset + got);
      if (bytesRead === 0) throw new Error('Backup temporary file is shorter than expected');
      got += bytesRead;
    }
    // CTR: the counter block for `offset` is the IV plus the block number.
    const counter = (BigInt(`0x${this.iv.toString('hex')}`) + BigInt(Math.floor(offset / 16))) % (1n << 128n);
    const decipher = crypto.createDecipheriv('aes-256-ctr', this.key, Buffer.from(counter.toString(16).padStart(32, '0'), 'hex'));
    decipher.update(Buffer.alloc(offset % 16));
    return decipher.update(buf);
  }

  async dispose(): Promise<void> {
    await this.handle.close().catch(() => undefined);
    await fs.promises.rm(this.filePath, { force: true }).catch(() => undefined);
  }
}

/**
 * Decrypts `[IV][authTag][ciphertext]` (AES-256-GCM) as it arrives and passes
 * the plaintext on. GCM can only vouch for the data at the very end, so an
 * error from `sink` before that is held back: with a wrong passphrase the
 * plaintext is noise, and "wrong passphrase" is the answer to give. The caller
 * must not act on the data until this returns.
 */
export async function decryptGcmStream(
  source: AsyncIterable<Buffer>,
  key: Buffer,
  sink: ByteSink,
  failure: string,
  ivLength = IV_LENGTH,
): Promise<void> {
  let head: Buffer = Buffer.alloc(0);
  let decipher: crypto.DecipherGCM | null = null;
  let sinkError: unknown;
  let sinkFailed = false;
  const pass = async (chunk: Buffer) => {
    if (sinkFailed || chunk.length === 0) return;
    try { await sink(chunk); } catch (err) { sinkError = err; sinkFailed = true; }
  };
  for await (const part of source) {
    let chunk = part;
    if (!decipher) {
      head = Buffer.concat([head, chunk]);
      if (head.length < ivLength + TAG_LENGTH) continue;
      decipher = crypto.createDecipheriv('aes-256-gcm', key, head.subarray(0, ivLength));
      decipher.setAuthTag(head.subarray(ivLength, ivLength + TAG_LENGTH));
      chunk = head.subarray(ivLength + TAG_LENGTH);
    }
    await pass(decipher.update(chunk));
  }
  if (!decipher) throw new Error('File is too small to be a valid encrypted backup');
  let last: Buffer;
  try { last = decipher.final(); } catch { throw new Error(failure); }
  await pass(last);
  if (sinkFailed) throw sinkError;
}

// ── rows ──────────────────────────────────────────────────────────

const FIRST_BATCH = 100;
const MAX_BATCH = 2000;
const TARGET_BATCH_BYTES = 4 * 1024 * 1024;

/** One row and its JSON text. */
export interface DumpRow {
  row: Record<string, unknown>;
  json: string;
}

/**
 * Every row of a query, through a cursor. The batch size follows the rows'
 * measured size (about 4 MiB a batch), so wide rows (stored OCR text) don't
 * pile up and narrow ones don't cost a round trip each. Run inside a
 * transaction; the values are parsed exactly as a plain db.execute() does.
 */
export async function* cursorRows(
  tx: DbOrTx,
  query: ReturnType<typeof sql>,
): AsyncGenerator<DumpRow[]> {
  await tx.execute(sql`DECLARE backup_rows NO SCROLL CURSOR FOR ${query}`);
  try {
    let batch = FIRST_BATCH;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- a cursor is sequential
      const { rows } = await tx.execute(sql.raw(`FETCH FORWARD ${batch} FROM backup_rows`));
      if (rows.length === 0) return;
      let chars = 0;
      const out = (rows as Record<string, unknown>[]).map((row) => {
        const json = JSON.stringify(row);
        chars += json.length;
        return { row, json };
      });
      yield out;
      if (rows.length < batch) return;
      batch = Math.max(1, Math.min(MAX_BATCH, Math.floor(TARGET_BATCH_BYTES / Math.max(1, chars / rows.length))));
    }
  } finally {
    // After a failed statement the transaction is already lost; closing then
    // fails too and must not hide the first error.
    await tx.execute(sql`CLOSE backup_rows`).catch(() => undefined);
  }
}

// ── leftovers ─────────────────────────────────────────────────────

const STALE_TEMP_MS = 24 * 60 * 60 * 1000;

/** Temporary files start with '.', contain '.tmp' and so are never listed, mirrored or verified as backups. */
export function backupTempPath(dir: string, name: string): string {
  return path.join(dir, `.${name}.tmp`);
}

/** Delete temporary files a killed process left behind (older than a day, so never a running backup's). */
export function removeStaleBackupTemps(dir: string): void {
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/^\.kis-books-.*\.tmp/.test(f)) continue;
      const p = path.join(dir, f);
      if (Date.now() - fs.statSync(p).mtimeMs > STALE_TEMP_MS) fs.rmSync(p, { force: true });
    }
  } catch { /* best effort: never fails a backup */ }
}
