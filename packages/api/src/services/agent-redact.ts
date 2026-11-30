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
 * Bank account numbers nested under these keys (check printing settings use a
 * plain `accountNumber`, which elsewhere is a chart-of-accounts number).
 */
const BANK_PARENTS: ReadonlySet<string> = new Set(['checkSettings', 'check_settings']);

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
    if (AGENT_REDACTED_FIELDS.has(k) || bank) {
      out[suffix(k)] = last4(v);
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

/** Wraps `res.json` so every JSON answer to this (agent) request is redacted. */
export function redactAgentResponses(req: Request): void {
  const res = req.res as (Response & { clAgentRedact?: boolean }) | undefined;
  if (!res || res.clAgentRedact) return;
  res.clAgentRedact = true;
  const json = res.json.bind(res);
  res.json = ((body: unknown) => json(redactForAgent(body))) as typeof res.json;
}
