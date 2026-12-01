// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * A11 security review S1: what an AI connection (agent principal) reads never
 * carries a full tax ID (SSN / EIN / TIN) or bank account / routing number.
 * Every JSON answer to an agent passes through redactForAgent: each sensitive
 * field is removed and replaced by `<field>Last4` (`<field>_last4` for
 * snake_case rows), the last four digits, as reports already do with
 * `tinLast4`. The masked form does not round-trip: a body that sends
 * `taxIdLast4` back is refused as an unknown field (validate(), MCP-bound
 * requests), so an agent's edit can never write the mask over the real
 * value. People's answers are unchanged.
 */

import type { Request, Response } from 'express';

/** Field names (camelCase and snake_case) whose values are tax IDs or bank numbers. */
export const AGENT_REDACTED_FIELDS: ReadonlySet<string> = new Set([
  'taxId', 'tax_id', 'tin', 'ssn', 'ein', 'tinEncrypted', 'tin_encrypted',
  'routingNumber', 'routing_number', 'fractionalRouting', 'fractional_routing',
  'bankAccountNumber', 'bank_account_number',
]);

/**
 * A11 last gaps: names a document reading may give a bank number. Masked only
 * when the value is a string or number (elsewhere `bankAccount` can be an
 * account record object, which stays).
 */
export const AGENT_REDACTED_SCALAR_FIELDS: ReadonlySet<string> = new Set(['bankAccount', 'bank_account', 'iban']);

/**
 * Bank account numbers nested under these keys (check printing settings use a
 * plain `accountNumber`, which elsewhere is a chart-of-accounts number).
 */
const BANK_PARENTS: ReadonlySet<string> = new Set(['checkSettings', 'check_settings']);

/**
 * Free text read from a document (bill capture `extraction.rawText`, OCR text,
 * a document draft reading's whole-page text): null for an agent, whether a
 * string or a list (per page). A11 last gaps added the full-text names a
 * document draft's free-form `fields` / `lines` / `checks` may carry; the
 * structured fields (vendor, date, totals, line descriptions) are kept.
 */
export const AGENT_DROPPED_TEXT: ReadonlySet<string> = new Set([
  'rawText', 'raw_text', 'ocrText', 'ocr_text',
  'fullText', 'full_text', 'pageText', 'page_text', 'pagesText', 'pages_text', 'extractedText', 'extracted_text',
  'plainText', 'plain_text', 'documentText', 'document_text', 'textLayer', 'text_layer',
]);

export function last4(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const digits = String(v).replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

function suffix(key: string): string {
  return key.includes('_') ? `${key}_last4` : `${key}Last4`;
}

/** A copy of `value` with every sensitive field replaced by its last four digits. */
export function redactForAgent(value: unknown, parent: string | null = null, depth = 0): unknown {
  if (depth > 64 || value === null || typeof value !== 'object') return value;
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) return value.map((v) => redactForAgent(v, parent, depth + 1));
  const src = (typeof (value as { toJSON?: unknown }).toJSON === 'function'
    ? (value as { toJSON: () => unknown }).toJSON() : value) as Record<string, unknown>;
  if (src === null || typeof src !== 'object') return src;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    const bank = parent !== null && BANK_PARENTS.has(parent) && (k === 'accountNumber' || k === 'account_number');
    const scalar = (x: unknown) => typeof x === 'string' || typeof x === 'number';
    const scalarBank = AGENT_REDACTED_SCALAR_FIELDS.has(k) && scalar(v);
    // A document reading wraps a field as {value, ...}: mask the value, keep the rest.
    const wrapped = (AGENT_REDACTED_FIELDS.has(k) || AGENT_REDACTED_SCALAR_FIELDS.has(k)) && v !== null && typeof v === 'object'
      && !Array.isArray(v) && scalar((v as Record<string, unknown>)['value']);
    if (wrapped) {
      const { value, ...rest } = v as Record<string, unknown>;
      out[suffix(k)] = { ...(redactForAgent(rest, k, depth + 1) as Record<string, unknown>), value: last4(value) };
      continue;
    }
    if (AGENT_REDACTED_FIELDS.has(k) || bank || scalarBank) {
      out[suffix(k)] = last4(v);
      continue;
    }
    if (AGENT_DROPPED_TEXT.has(k) && (typeof v === 'string' || Array.isArray(v))) {
      // Security review 2 (item 8): full OCR text of a document can hold a tax ID or bank number in any form.
      out[k] = null;
      continue;
    }
    if (k === 'before' && typeof v === 'string') {
      // The engine-built `before` (S3) is a read of the record made for people (the Waiting diff, an undo); the
      // agent never gets it, so propose cannot read a record the agent's switches or company would not let it read.
      out[k] = null;
      continue;
    }
    out[k] = JSON_TEXT_FIELDS.has(k) && typeof v === 'string' ? redactJsonText(v, depth) : redactForAgent(v, k, depth + 1);
  }
  return out;
}

/**
 * MCP action views carry JSON *text*: `before` (the record as the engine read
 * it, stored in full for a person's undo) and `payload` (which embeds
 * `before`). Agents get them redacted too. Step `body` text is left as the
 * agent sent it: the applier sends it byte for byte.
 */
const JSON_TEXT_FIELDS: ReadonlySet<string> = new Set(['before', 'payload']);

function redactJsonText(text: string, depth: number): string {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return text; }
  if (parsed === null || typeof parsed !== 'object') return text;
  return JSON.stringify(redactForAgent(parsed, null, depth + 1));
}

/**
 * Wraps `res.json` so every JSON answer to this (agent) request is redacted.
 * PR-A3 (security M-2): `res.send` of a string or Buffer whose content type
 * is JSON (a handler serialising itself, an idempotent replay) is parsed and
 * redacted the same way; a body that does not parse is refused as non-JSON
 * (403 MCP_OFF_LIMITS {reason: 'not_json'}). Bytes written straight to
 * res.write / res.end with a JSON type bypass both and are refused too
 * (reason 'not_redacted'), so every JSON byte an agent receives went through
 * redactForAgent.
 */
export function redactAgentResponses(req: Request): void {
  const res = req.res as (Response & { clAgentRedact?: boolean }) | undefined;
  if (!res || res.clAgentRedact) return;
  res.clAgentRedact = true;
  const state: RedactState = { inJson: false, inSend: false };
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    state.inJson = true;
    try { return json(redactForAgent(body)); } finally { state.inJson = false; }
  }) as typeof res.json;
  const send = res.send.bind(res);
  res.send = ((body?: unknown) => {
    if (state.inJson || state.inSend) return send(body);
    let out = body;
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      const ct = res.getHeader('content-type');
      if (ct !== undefined && isJsonType(String(ct))) {
        let parsed: unknown;
        try { parsed = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : body); } catch { return blockAgentAnswer(res, 'not_json'); }
        out = JSON.stringify(redactForAgent(parsed));
      }
    }
    state.inSend = true;
    try { return send(out); } finally { state.inSend = false; }
  }) as typeof res.send;
  refuseNonJsonForAgent(res, state);
}

interface RedactState { inJson: boolean; inSend: boolean }

/** Refuses the answer (403 MCP_OFF_LIMITS {reason}) through the non-JSON backstop below. */
function blockAgentAnswer(res: Response, reason: string): Response {
  const block = (res as Response & { clAgentBlock?: (reason: string) => void }).clAgentBlock;
  if (block) block(reason);
  else res.destroy();
  return res;
}

const isJsonType = (ct: string) => /^application\/([a-z0-9.+-]*\+)?json\b/i.test(ct.trim());

function headerArgType(args: unknown[]): string | undefined {
  for (const a of args) {
    if (!a || typeof a !== 'object') continue;
    if (Array.isArray(a)) {
      for (let i = 0; i + 1 < a.length; i += 2) if (String(a[i]).toLowerCase() === 'content-type') return String(a[i + 1]);
      continue;
    }
    for (const [k, v] of Object.entries(a as Record<string, unknown>)) if (k.toLowerCase() === 'content-type') return String(v);
  }
  return undefined;
}

const hasBytes = (chunk: unknown) => chunk != null && typeof chunk !== 'function' && (chunk as { length?: number }).length !== 0;

/**
 * A11 security review 2 (M1), the backstop: redaction covers only JSON, so
 * an agent never receives any other body (a CSV or PDF report, a file).
 * The gate refuses those routes and formats up front (MCP_AGENT_REFUSED,
 * MCP_FORMAT); should a handler still start a non-JSON body (a content type
 * that is not JSON, or bytes with none), the body is dropped and the answer
 * becomes 403 MCP_OFF_LIMITS {reason: 'not_json'}. Bodiless answers (204,
 * HEAD) pass.
 */
export function refuseNonJsonForAgent(res: Response, redact?: RedactState): void {
  const r = res as Response & { clAgentNonJson?: boolean; clAgentBlock?: (reason: string) => void };
  if (r.clAgentNonJson) return;
  r.clAgentNonJson = true;
  const origWriteHead = res.writeHead.bind(res) as (...a: unknown[]) => Response;
  const origWrite = res.write.bind(res) as (...a: unknown[]) => boolean;
  const origEnd = res.end.bind(res) as (...a: unknown[]) => Response;
  let decided = false;
  let blocked = false;
  let reason = 'not_json';
  let sending = false;

  const decide = (bytes: boolean, argType?: string) => {
    // PR-A3 (M-2): JSON bytes that did not come through res.json / res.send were never redacted.
    if (bytes && redact && !redact.inJson && !redact.inSend && !blocked) {
      const t = argType ?? (res.getHeader('content-type') as string | undefined);
      if (t !== undefined && isJsonType(String(t))) { decided = true; blocked = true; reason = 'not_redacted'; return; }
    }
    if (decided || res.headersSent) return;
    const ct = argType ?? (res.getHeader('content-type') as string | undefined);
    if (ct !== undefined) { decided = true; blocked = !isJsonType(String(ct)); return; }
    if (bytes) { decided = true; blocked = true; }
  };
  const sendBlock = () => {
    if (sending) return;
    sending = true;
    // Headers already out (writeHead, then raw JSON bytes): no 403 is possible; end the connection with no body.
    if (res.headersSent) { res.destroy(); return; }
    for (const h of res.getHeaderNames()) if (h !== 'x-request-id') res.removeHeader(h);
    const body = JSON.stringify({ error: {
      message: 'An AI connection reads data only. A person can open files and printouts in ClientLedger.',
      code: 'MCP_OFF_LIMITS', details: { reason },
    } });
    res.statusCode = 403;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('content-length', Buffer.byteLength(body));
    origEnd(body);
  };
  r.clAgentBlock = (why: string) => { decided = true; blocked = true; reason = why; sendBlock(); };

  res.writeHead =((...args: unknown[]) => {
    if (sending) return origWriteHead(...args);
    decide(false, headerArgType(args.slice(1)));
    if (blocked) { sendBlock(); return res; }
    return origWriteHead(...args);
  }) as typeof res.writeHead;
  res.write = ((...args: unknown[]) => {
    if (sending) return false;
    decide(hasBytes(args[0]));
    if (blocked) { sendBlock(); return false; }
    return origWrite(...args);
  }) as typeof res.write;
  res.end = ((...args: unknown[]) => {
    if (sending) return res;
    decide(hasBytes(args[0]));
    if (blocked) { sendBlock(); return res; }
    return origEnd(...args);
  }) as typeof res.end;
}
