// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Changed copies of a tenant archive, for tests.

import crypto from 'node:crypto';
import fs from 'node:fs';
import archiver from 'archiver';
import * as unzipper from 'unzipper';
import { ArchiveReader } from './archive-reader.js';
import { encryptEntryBuffer, NoncePrefixRegistry, openEnvelope, validateEnvelope } from './archive-crypto.js';
import { ENVELOPE_ENTRY, MANIFEST_ENTRY, tablePartName, zipEntryName, type ArchiveManifest } from './format.js';
import { digestFor } from './remap.js';

/**
 * A copy of an archive with other rows: `edit` may return new lines for any
 * table or identity part (undefined keeps it); sizes, hashes, row counts and
 * content digests are recomputed, so only the engine's own rules can refuse it.
 * Only for tables whose digest covers every archived column (budgets, accounts;
 * not companies or audit_log), or with no lines at all.
 */
export async function rewriteParts(
  src: string,
  dst: string,
  passphrase: string,
  edit: (part: string, lines: string[]) => string[] | undefined,
  mutate: (m: ArchiveManifest) => void = () => undefined,
): Promise<void> {
  const d = await unzipper.Open.file(src);
  const envelope = validateEnvelope(JSON.parse((await d.files.find((f) => f.path === ENVELOPE_ENTRY)!.buffer()).toString('utf8')));
  const key = openEnvelope(envelope, passphrase);
  const reader = await ArchiveReader.open(src, passphrase);
  const manifest = JSON.parse(JSON.stringify(reader.manifest)) as ArchiveManifest;
  const changed: Record<string, Buffer> = {};
  const body = (lines: string[]) => Buffer.from(lines.map((l) => `${l}\n`).join(''), 'utf8');
  for (const t of manifest.tables) {
    const part = tablePartName(t.name);
    const lines: string[] = [];
    for await (const l of reader.lines(part)) lines.push(l);
    const next = edit(part, lines);
    if (!next) continue;
    const b = body(next);
    const digest = digestFor(t.pk);
    for (const l of next) digest.add(l);
    Object.assign(t, { sha256: crypto.createHash('sha256').update(b).digest('hex'), bytes: b.length, rows: next.length, contentDigest: digest.hex() });
    changed[part] = b;
  }
  for (const [part, p] of Object.entries(manifest.identity.parts)) {
    const lines: string[] = [];
    for await (const l of reader.lines(part)) lines.push(l);
    const next = edit(part, lines);
    if (!next) continue;
    const b = body(next);
    Object.assign(p, { sha256: crypto.createHash('sha256').update(b).digest('hex'), bytes: b.length, rows: next.length });
    changed[part] = b;
  }
  mutate(manifest);
  const out = archiver('zip', { store: true });
  const stream = fs.createWriteStream(dst);
  const done = new Promise<void>((resolve, reject) => {
    stream.on('close', resolve);
    out.on('error', reject);
  });
  out.pipe(stream);
  const registry = new NoncePrefixRegistry();
  const skip = new Set([MANIFEST_ENTRY, ...Object.keys(changed).map(zipEntryName)]);
  for (const f of d.files) if (!skip.has(f.path)) out.append(await f.buffer(), { name: f.path });
  for (const [part, b] of Object.entries(changed)) out.append(encryptEntryBuffer(key, envelope.archiveId, part, b, registry), { name: zipEntryName(part) });
  out.append(encryptEntryBuffer(key, envelope.archiveId, MANIFEST_ENTRY.slice(0, -'.enc'.length), Buffer.from(JSON.stringify(manifest), 'utf8'), registry), { name: MANIFEST_ENTRY });
  await out.finalize();
  await done;
}
