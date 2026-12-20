// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Reads the database part of any backup into rows grouped by table, in a small
// amount of memory. Restoring used to build the whole dump as one object, so a
// 500 MB backup needed several times that and crashed a default 1 GB server:
// the backup existed but could not be restored there.
//
// Two dump formats exist: lines (system-dump-codec, one JSON object per row)
// and one JSON document (company backups, and system backups of older
// versions). Both end up in a RowSpool: an encrypted temporary file plus an
// index of which parts belong to which table.

import crypto from 'node:crypto';
import { EncryptedSpool } from './backup-stream.js';

const TABLE_RE = /^[a-z_][a-z0-9_]*$/;
const BLOCK_BYTES = 1024 * 1024;
const BUFFERED_BYTES = 16 * 1024 * 1024;
const BATCH_ROWS = 1000;
/** One row is parsed as one string; V8 allows no longer one. */
const MAX_ROW_BYTES = 0x1fffffe8;

interface Block { offset: number; length: number; rows: number }
interface TableRows { blocks: Block[]; rows: number; pending: Buffer[]; pendingBytes: number }

/** Rows (as JSON text) by table, on disk. */
export class RowSpool {
  private readonly tables = new Map<string, TableRows>();
  private buffered = 0;

  private constructor(private readonly spool: EncryptedSpool) {}

  static async create(filePath: string): Promise<RowSpool> {
    return new RowSpool(await EncryptedSpool.create(filePath));
  }

  /** Remember a table, even one without rows. */
  table(name: string): TableRows {
    let t = this.tables.get(name);
    if (!t) { t = { blocks: [], rows: 0, pending: [], pendingBytes: 0 }; this.tables.set(name, t); }
    return t;
  }

  async add(name: string, json: Buffer): Promise<void> {
    const t = this.table(name);
    t.pending.push(json);
    t.pendingBytes += json.length + 1;
    t.rows += 1;
    this.buffered += json.length + 1;
    if (t.pendingBytes >= BLOCK_BYTES) await this.flushTable(t);
    else if (this.buffered >= BUFFERED_BYTES) await this.flush();
  }

  private async flushTable(t: TableRows): Promise<void> {
    if (t.pending.length === 0) return;
    const parts: Buffer[] = [];
    for (const p of t.pending) parts.push(p, NEWLINE);
    const block = Buffer.concat(parts);
    t.blocks.push({ offset: this.spool.length, length: block.length, rows: t.pending.length });
    this.buffered -= t.pendingBytes;
    t.pending = [];
    t.pendingBytes = 0;
    await this.spool.write(block);
  }

  /** Write what is still in memory. Call before reading. */
  async flush(): Promise<void> {
    for (const t of this.tables.values()) await this.flushTable(t);
  }

  names(): string[] { return [...this.tables.keys()]; }
  count(name: string): number { return this.tables.get(name)?.rows ?? 0; }
  total(): number { return [...this.tables.values()].reduce((n, t) => n + t.rows, 0); }

  /** Move a table's rows under another name (no data is copied). */
  rename(from: string, to: string): void {
    const t = this.tables.get(from);
    if (!t) return;
    this.tables.delete(from);
    const into = this.table(to);
    into.blocks.push(...t.blocks);
    into.rows += t.rows;
  }

  drop(name: string): void { this.tables.delete(name); }

  /** The rows of a table, a batch (at most 1,000 rows or about 1 MB) at a time. */
  async *batches(name: string): AsyncGenerator<string[]> {
    const blocks = this.tables.get(name)?.blocks ?? [];
    for (let i = 0; i < blocks.length;) {
      // Small blocks (one per company) are read together.
      const batch: string[] = [];
      let bytes = 0;
      do {
        const b = blocks[i]!;
        const buf = await this.spool.readAt(b.offset, b.length);
        for (let at = 0; at < buf.length;) {
          const end = buf.indexOf(0x0a, at);
          batch.push(buf.toString('utf8', at, end));
          at = end + 1;
        }
        bytes += b.length;
        i += 1;
      } while (i < blocks.length && bytes + blocks[i]!.length <= BLOCK_BYTES && batch.length + blocks[i]!.rows <= BATCH_ROWS);
      for (let k = 0; k < batch.length; k += BATCH_ROWS) yield batch.slice(k, k + BATCH_ROWS);
    }
  }

  dispose(): Promise<void> { return this.spool.dispose(); }
}

const NEWLINE = Buffer.from('\n');

/** What a dump says besides its rows. */
export interface DumpHead {
  metadata: Record<string, unknown>;
  installationFiles: Record<string, unknown>;
}

/**
 * Takes a dump's plaintext in pieces of any size and fills a RowSpool. The
 * format is recognised from the first bytes.
 */
export class DumpReader {
  readonly head: DumpHead = { metadata: {}, installationFiles: {} };
  private impl: { push(chunk: Buffer): Promise<void>; end(): Promise<void> } | null = null;
  private start: Buffer = Buffer.alloc(0);

  constructor(private readonly rows: RowSpool) {}

  readonly write = async (chunk: Buffer): Promise<void> => {
    if (this.impl) return this.impl.push(chunk);
    this.start = Buffer.concat([this.start, chunk]);
    if (this.start.length < 128) return;
    await this.open();
  };

  private async open(): Promise<void> {
    const lines = this.start.subarray(0, 128).toString('latin1').startsWith('{"vmdump"');
    this.impl = lines ? new LineDump(this.rows, this.head) : new DocumentDump(this.rows, this.head);
    const first = this.start;
    this.start = Buffer.alloc(0);
    await this.impl.push(first);
  }

  async end(): Promise<void> {
    if (!this.impl) await this.open();
    await this.impl!.end();
    await this.rows.flush();
    // Version 1 system backups kept their settings in system_config; when the
    // newer section is there too, it is the complete one.
    const hasGlobal = this.rows.names().some((n) => n.startsWith('global:'));
    for (const n of this.rows.names()) {
      if (n.startsWith('global:')) this.rows.rename(n, n.slice(7));
      else if (n.startsWith('config:')) { if (hasGlobal) this.rows.drop(n); else this.rows.rename(n, n.slice(7)); }
    }
  }
}

/** The line format: a header, then `{k, t, id, row}` objects. */
class LineDump {
  private rest: Buffer[] = [];
  private restBytes = 0;
  private readonly hash = crypto.createHash('sha256');
  private checksumOk: boolean | null = null;
  // Lines read after the metadata line. A checksum counts only when its
  // metadata line is the last one: that is how today's writer ends a dump,
  // with the hash of every line before it. The 0.9.x writer put the metadata
  // second, with checksum '' (filled in only after encoding), so nothing
  // there was ever a checksum of the dump; checking it refused every 0.9.x
  // system backup as damaged.
  private linesAfterMeta = 0;

  constructor(private readonly rows: RowSpool, private readonly head: DumpHead) {}

  async push(chunk: Buffer): Promise<void> {
    let at = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, at);
      if (nl === -1) break;
      const tail = chunk.subarray(at, nl);
      const line = this.restBytes ? Buffer.concat([...this.rest, tail]) : tail;
      this.rest = [];
      this.restBytes = 0;
      at = nl + 1;
      await this.line(line);
    }
    if (at < chunk.length) {
      const left = Buffer.from(chunk.subarray(at));
      this.rest.push(left);
      this.restBytes += left.length;
      if (this.restBytes > MAX_ROW_BYTES) throw new Error('A row in this backup is too large to read');
    }
  }

  async end(): Promise<void> {
    if (this.restBytes) await this.line(Buffer.concat(this.rest));
    if (this.checksumOk === false && this.linesAfterMeta === 0) {
      throw new Error('The backup file does not match its own checksum; it is damaged.');
    }
  }

  private async line(line: Buffer): Promise<void> {
    if (line.length === 0) return;
    const obj = JSON.parse(line.toString('utf8')) as { vmdump?: string; k?: string; t?: string; id?: string; v?: unknown; row?: unknown };
    if (obj.k === 'meta') {
      this.head.metadata = (obj.v ?? {}) as Record<string, unknown>;
      const said = this.head.metadata['checksum'];
      // Streamed dumps end with the metadata and the hash of all lines before it.
      this.checksumOk = typeof said === 'string' && said !== ''
        ? said === `sha256:${this.hash.copy().digest('hex')}`
        : null;
      this.linesAfterMeta = 0;
    } else if (this.checksumOk !== null) {
      this.linesAfterMeta += 1;
    }
    this.hash.update(line).update(NEWLINE);
    if (obj.vmdump || obj.k === 'meta') return;
    if (obj.k === 'inst') { this.head.installationFiles = (obj.v ?? {}) as Record<string, unknown>; return; }
    const table = obj.k === 'uta' ? 'user_tenant_access' : obj.k === 'g' || obj.k === 'td' ? obj.t : obj.k;
    if (!table) return;
    if (!TABLE_RE.test(table)) throw new Error('This backup names an invalid table');
    if (obj.row === undefined) this.rows.table(table);
    else await this.rows.add(table, Buffer.from(JSON.stringify(obj.row)));
  }
}

type Frame = { kind: 'object'; key: string | null; expectKey: boolean } | { kind: 'array' };

/**
 * The single-document format, scanned byte by byte: each row is cut out as it
 * passes and only it is parsed. Outside rows only names and nesting matter.
 */
class DocumentDump {
  private readonly stack: Frame[] = [];
  private capture: { to: string; parts: Buffer[]; bytes: number; depth: number } | null = null;
  private scalar = false;
  private inString = false;
  private escaped = false;
  private key: number[] | null = null;
  private done = false;

  constructor(private readonly rows: RowSpool, private readonly head: DumpHead) {}

  /** Where the value that starts here belongs, or null to look inside it. */
  private target(opens: boolean): string | null {
    const path = this.stack.map((f) => (f.kind === 'object' ? f.key ?? '' : '*'));
    const top = path[0];
    if (path.length === 1 && (top === 'metadata' || top === 'installation_files')) return `@${top}`;
    if (path.at(-1) !== '*') {
      // Keep the name of a table that has no rows.
      if (opens && path.length === 2 && (top === 'tables' || top === 'global_tables')) this.rows.table(this.named(path[1]!, top === 'tables' ? '' : 'global:'));
      if (opens && path.length === 3 && top === 'tenant_data') this.rows.table(this.named(path[2]!, ''));
      return null;
    }
    if (path.length === 2 && (top === 'tenants' || top === 'users' || top === 'user_tenant_access')) return top;
    if (path.length === 3 && top === 'tables') return this.named(path[1]!, '');
    if (path.length === 3 && top === 'global_tables') return this.named(path[1]!, 'global:');
    if (path.length === 3 && top === 'system_config') return this.named(path[1]!, 'config:');
    if (path.length === 4 && top === 'tenant_data') return this.named(path[2]!, '');
    return null;
  }

  private named(table: string, prefix: string): string {
    if (!TABLE_RE.test(table)) throw new Error('This backup names an invalid table');
    return prefix + table;
  }

  async push(chunk: Buffer): Promise<void> {
    let from = 0; // where the captured value (re)starts in this chunk
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i]!;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === 0x5c) this.escaped = true;
        else if (c === 0x22) {
          this.inString = false;
          if (this.key) {
            this.key.push(c);
            const top = this.stack.at(-1) as Extract<Frame, { kind: 'object' }>;
            top.key = JSON.parse(Buffer.from(this.key).toString('utf8')) as string;
            top.expectKey = false;
            this.key = null;
            continue;
          }
        }
        if (this.key) this.key.push(c);
        continue;
      }
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) continue;
      if (this.capture) {
        if (c === 0x22) this.inString = true;
        else if (c === 0x7b || c === 0x5b) this.capture.depth += 1;
        else if (c === 0x7d || c === 0x5d) {
          this.capture.depth -= 1;
          if (this.capture.depth === 0) { await this.finish(chunk.subarray(from, i + 1)); continue; }
        }
        continue;
      }
      switch (c) {
        case 0x7b: case 0x5b: { // { [
          if (this.done) throw new Error('This backup has data after its end');
          const to = this.target(c === 0x5b);
          if (to !== null) { this.capture = { to, parts: [], bytes: 0, depth: 1 }; from = i; }
          else this.stack.push(c === 0x7b ? { kind: 'object', key: null, expectKey: true } : { kind: 'array' });
          break;
        }
        case 0x7d: case 0x5d: // } ]
          this.scalar = false;
          if (!this.stack.pop()) throw new Error('This backup is not valid JSON');
          if (this.stack.length === 0) this.done = true;
          break;
        case 0x2c: { // ,
          this.scalar = false;
          const top = this.stack.at(-1);
          if (top?.kind === 'object') { top.key = null; top.expectKey = true; }
          break;
        }
        case 0x3a: break; // :
        case 0x22: { // "
          const top = this.stack.at(-1);
          if (!top) throw new Error('This backup is not valid JSON');
          this.inString = true;
          if (top.kind === 'object' && top.expectKey) this.key = [c];
          break;
        }
        default: // a number, true, false or null outside rows
          if (!this.stack.length && !this.scalar) throw new Error('This backup is not valid JSON');
          this.scalar = true;
      }
    }
    if (this.capture) {
      const part = Buffer.from(chunk.subarray(from));
      this.capture.parts.push(part);
      this.capture.bytes += part.length;
      if (this.capture.bytes > MAX_ROW_BYTES) throw new Error('A row in this backup is too large to read');
    }
  }

  private async finish(last: Buffer): Promise<void> {
    const { to, parts } = this.capture!;
    this.capture = null;
    // Parsed and written again: proves it is valid, and leaves no line break in it.
    const value = JSON.parse(Buffer.concat([...parts, last]).toString('utf8')) as Record<string, unknown>;
    if (to === '@metadata') this.head.metadata = value;
    else if (to === '@installation_files') this.head.installationFiles = value;
    else await this.rows.add(to, Buffer.from(JSON.stringify(value)));
  }

  async end(): Promise<void> {
    if (!this.done || this.capture) throw new Error('This backup ends in the middle of its data');
  }
}
