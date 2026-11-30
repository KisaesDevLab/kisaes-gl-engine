// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Test support for U-300 B (mcp-step-ledger-v1): seed an `applying` action
// straight into mcp_actions (what propose + accept + apply would leave) and
// build the headers that bind an agent write to one of its steps. Suites
// written before the binding use `mcpAutoBind` so each agent write carries a
// one-step action of its own.

import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { db as Db } from '../db/index.js';
import { buildSteps, payloadOf } from '../services/mcp-store.service.js';
import { mcpAgentRuleOf } from '../desktop/route-classes.js';

export interface SeedStep { method: string; path: string; body?: string | null; file?: { sha256: string; name?: string | null; fields?: Record<string, string> | null } | null }

/** Inserts an applying action of `connectionId` with `steps`; returns its id. */
export async function seedApplying(
  db: typeof Db,
  at: { tenantId: string; companyId: string; connectionId: string },
  steps: SeedStep[],
  opts: { status?: string; summary?: string } = {},
): Promise<string> {
  const built = buildSteps({ summary: opts.summary ?? 'Seeded', steps });
  const payload = payloadOf(opts.summary ?? 'Seeded', built.steps, null);
  const arr = (ids: readonly string[]) => (ids.length === 0 ? sql`'{}'::uuid[]` : sql`ARRAY[${sql.join(ids.map((i) => sql`${i}`), sql`, `)}]::uuid[]`);
  const r = await db.execute<{ id: string }>(sql`INSERT INTO mcp_actions (tenant_id, company_id, connection_id, status, classes, summary,
      steps, payload, payload_sha256, account_ids, ref_ids)
    VALUES (${at.tenantId}, ${at.companyId}, ${at.connectionId}, ${opts.status ?? 'applying'},
      ${sql`ARRAY[${sql.join(built.classes.map((c) => sql`${c}`), sql`, `)}]::text[]`}, ${opts.summary ?? 'Seeded'},
      ${JSON.stringify(built.steps)}::jsonb, ${payload.text}, ${payload.sha}, ${arr(built.accountIds)}, ${arr(built.refIds)})
    RETURNING id`);
  return r.rows[0]!.id;
}

/** The headers of step `step` of action `actionId`. */
export function stepHeaders(actionId: string, step: number): Record<string, string> {
  return { 'x-cl-action': actionId, 'idempotency-key': `${actionId.replace(/-/g, '')}_${step}` };
}

/**
 * For an agent write (by API key) on an allow-listed non-read route: seeds a
 * one-step applying action for exactly this request and returns its headers;
 * {} for anything else (reads, unlisted routes, people).
 */
export async function mcpAutoBind(db: typeof Db, key: string | undefined, method: string, path: string, bodyText: string | undefined): Promise<Record<string, string>> {
  if (!key) return {};
  const rule = mcpAgentRuleOf(method, path);
  if (!rule || rule.cls === 'read') return {};
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  const r = await db.execute<{ user_id: string; tenant_id: string; allowed_companies: string | null }>(sql`
    SELECT k.user_id, k.tenant_id, k.allowed_companies FROM api_keys k JOIN users u ON u.id = k.user_id
    WHERE k.key_hash = ${hash} AND u.user_type = 'agent'`);
  const k = r.rows[0];
  if (!k || !k.allowed_companies) return {};
  // An earlier auto-bound write the engine refused leaves its row applying; close it, so it never
  // holds a later revoke open (a revoke waits for applying rows).
  await db.execute(sql`UPDATE mcp_actions SET status = 'rejected' WHERE connection_id = ${k.user_id} AND status = 'applying' AND summary = 'auto-bind'`);
  const id = await seedApplying(db, { tenantId: k.tenant_id, companyId: k.allowed_companies, connectionId: k.user_id },
    [{ method, path, body: bodyText ?? null }], { summary: 'auto-bind' });
  return stepHeaders(id, 0);
}

/** Closes the auto-bound rows of a connection still applying (a refused write leaves one), so a revoke ends the key at once. */
export async function closeAutoBound(db: typeof Db, connectionId: string): Promise<void> {
  await db.execute(sql`UPDATE mcp_actions SET status = 'rejected' WHERE connection_id = ${connectionId} AND status = 'applying' AND summary = 'auto-bind'`);
}
