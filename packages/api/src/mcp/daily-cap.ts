// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Daily limits on what one person may do through MCP, counted in the
// database (mcp_daily_counts) so a restart or a second API process does not
// reset them. Keys and connected apps of one person share one count.

import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { McpToolError, type DailyCap } from './registry.js';

export interface CapSubject {
  userId: string;
  /** null when the tool runs in no client. */
  client: { tenantId: string; companyId: string } | null;
}

const UTC_DAY = sql`(now() AT TIME ZONE 'UTC')::date`;
const NO_COMPANY = '00000000-0000-0000-0000-000000000000';

/** The client the count belongs to, or null for a per-person cap. */
function countedClient(cap: DailyCap, who: CapSubject): CapSubject['client'] {
  if (!cap.perCompany) return null;
  if (!who.client) throw new Error(`MCP daily cap ${cap.purpose} is per company, but the tool runs in no client`);
  return who.client;
}

function capReached(cap: DailyCap): McpToolError {
  return new McpToolError('DAILY_LIMIT_REACHED', `You have reached today's limit of ${cap.limit} ${cap.what}. It starts again at midnight UTC. More can be done in the app.`);
}

/** Refuses when nothing is left today. For the preview; reserveOne is what holds the limit. */
export async function assertUnderCap(cap: DailyCap, who: CapSubject): Promise<void> {
  const client = countedClient(cap, who);
  const { rows } = await db.execute<{ count: number }>(sql`
    SELECT count FROM mcp_daily_counts
    WHERE user_id = ${who.userId} AND purpose = ${cap.purpose} AND day = ${UTC_DAY}
      AND COALESCE(company_id, ${NO_COMPANY}::uuid) = ${client?.companyId ?? NO_COMPANY}::uuid`);
  if ((rows[0]?.count ?? 0) >= cap.limit) throw capReached(cap);
}

/**
 * Takes one of today's uses, just before the attempt. One statement, so
 * parallel calls cannot pass the limit together. Never given back: a failed
 * attempt may still have reached the client.
 */
export async function reserveOne(cap: DailyCap, who: CapSubject): Promise<void> {
  const client = countedClient(cap, who);
  const { rows } = await db.execute(sql`
    INSERT INTO mcp_daily_counts AS c (user_id, tenant_id, company_id, purpose, day, count)
    VALUES (${who.userId}, ${client?.tenantId ?? null}, ${client?.companyId ?? null}, ${cap.purpose}, ${UTC_DAY}, 1)
    ON CONFLICT (user_id, purpose, day, COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid))
    DO UPDATE SET count = c.count + 1 WHERE c.count < ${cap.limit}
    RETURNING c.count`);
  if (rows.length === 0) throw capReached(cap);
}
