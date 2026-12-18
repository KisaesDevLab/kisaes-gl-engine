// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The body parser of POST /api/v1/imports/batches/:id/stage (U-274;
 * P35.1 review E-S1, E-S2; imports-review-fixes-v2).
 *
 * - Its own limit (IMPORT_STAGE_BODY_MAX_BYTES, a chunk's 2 MiB plus the
 *   envelope) instead of the global 10 MB: 413 IMPORT_STAGE_TOO_LARGE.
 * - The chunk's `sha256` is the SHA-256 of the exact bytes of the body's
 *   top-level `part` value, as the client sent them (the desktop hashes the
 *   `part` JSON it writes into the body). A parsed object can not give those
 *   bytes back (1.0 becomes 1, integer-like keys reorder), so the hash is
 *   taken here, from the raw body, before it is parsed:
 *   req.importStagePart {sha256, bytes} (null when the body has no single
 *   top-level `part`; the route refuses that).
 *
 * Mount with app.use(importStageJson) (no path: not a route family of its
 * own) ahead of the global JSON parser; it parses that route only and passes
 * everything else on. The MCP raw-body hash is kept (mcpRawBodyVerify).
 */

import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import express, { type Request, type RequestHandler } from 'express';
import { mcpRawBodyVerify } from '../services/mcp-step-ledger.js';
import { AppError } from '../utils/errors.js';

declare global {
  namespace Express {
    interface Request {
      /** The stage route's `part` as received: SHA-256 and length of its exact bytes; null when the body has none (or two). */
      importStagePart?: { sha256: string; bytes: number } | null;
    }
  }
}

/** The most bytes one staged chunk's part may hold (its JSON). */
export const IMPORT_STAGE_PART_MAX_BYTES = 2 * 1024 * 1024;
/** The stage route's body limit: one part plus the envelope ({"seq":…,"sha256":…,"part":…}) and some whitespace. */
export const IMPORT_STAGE_BODY_MAX_BYTES = IMPORT_STAGE_PART_MAX_BYTES + 64 * 1024;

const STAGE_PATH = /^\/api\/v1\/imports\/batches\/[^/]+\/stage\/?$/;

const WS = new Set([0x20, 0x09, 0x0a, 0x0d]);
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

function skipWs(b: Buffer, i: number): number {
  while (i < b.length && WS.has(b[i]!)) i++;
  return i;
}

/** The index after the string token starting at b[i] (a quote), or -1. */
function skipString(b: Buffer, i: number): number {
  if (b[i] !== QUOTE) return -1;
  i++;
  while (i < b.length) {
    const c = b[i]!;
    if (c === BACKSLASH) { i += 2; continue; }
    if (c === QUOTE) return i + 1;
    i++;
  }
  return -1;
}

/** The index after the JSON value starting at b[i], or -1 (strings skipped whole, so brackets inside them do not count). */
function skipValue(b: Buffer, i: number): number {
  const c = b[i];
  if (c === undefined) return -1;
  if (c === QUOTE) return skipString(b, i);
  if (c === 0x7b || c === 0x5b) {
    let depth = 0;
    while (i < b.length) {
      const x = b[i]!;
      if (x === QUOTE) {
        i = skipString(b, i);
        if (i < 0) return -1;
        continue;
      }
      if (x === 0x7b || x === 0x5b) depth++;
      else if (x === 0x7d || x === 0x5d) {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return -1;
  }
  // A literal or a number: up to the next delimiter.
  while (i < b.length && !WS.has(b[i]!) && b[i] !== 0x2c && b[i] !== 0x7d && b[i] !== 0x5d) i++;
  return i;
}

/**
 * The byte span of the value of `key` in the top-level JSON object `b`:
 * null when `b` is not an object, the key is missing, appears twice
 * (decoded, so "part" is "part") or the text is malformed (the parser
 * refuses it then).
 */
export function topLevelValueSpan(b: Buffer, key: string): { start: number; end: number } | null {
  let i = skipWs(b, 0);
  if (b[i] !== 0x7b) return null;
  i = skipWs(b, i + 1);
  let found: { start: number; end: number } | null = null;
  if (b[i] === 0x7d) return null;
  for (;;) {
    const ks = i;
    const ke = skipString(b, i);
    if (ke < 0) return null;
    let name: unknown;
    try { name = JSON.parse(b.subarray(ks, ke).toString('utf8')); } catch { return null; }
    i = skipWs(b, ke);
    if (b[i] !== 0x3a) return null;
    i = skipWs(b, i + 1);
    const vs = i;
    const ve = skipValue(b, i);
    if (ve < 0) return null;
    if (name === key) {
      if (found) return null;
      found = { start: vs, end: ve };
    }
    i = skipWs(b, ve);
    if (b[i] === 0x2c) { i = skipWs(b, i + 1); continue; }
    if (b[i] === 0x7d) return found;
    return null;
  }
}

function stageVerify(req: IncomingMessage, res: ServerResponse, buf: Buffer): void {
  mcpRawBodyVerify(req, res, buf);
  const span = topLevelValueSpan(buf, 'part');
  (req as Request).importStagePart = span
    ? { sha256: crypto.createHash('sha256').update(buf.subarray(span.start, span.end)).digest('hex'), bytes: span.end - span.start }
    : null;
}

const stageJsonParser = express.json({ limit: IMPORT_STAGE_BODY_MAX_BYTES, verify: stageVerify });

export const importStageJson: RequestHandler = (req, res, next) => {
  if (req.method !== 'POST' || !STAGE_PATH.test(req.path)) { next(); return; }
  stageJsonParser(req, res, (err?: unknown) => {
    if ((err as { type?: string } | undefined)?.type === 'entity.too.large') {
      const len = Number(req.headers['content-length']);
      next(new AppError(413, `A staged chunk may hold at most ${IMPORT_STAGE_PART_MAX_BYTES} bytes; send smaller chunks.`,
        'IMPORT_STAGE_TOO_LARGE', {
          ...(Number.isFinite(len) ? { bytes: len } : {}), maxBytes: IMPORT_STAGE_PART_MAX_BYTES, maxBodyBytes: IMPORT_STAGE_BODY_MAX_BYTES,
        }));
      return;
    }
    next(err as Error | undefined);
  });
};
