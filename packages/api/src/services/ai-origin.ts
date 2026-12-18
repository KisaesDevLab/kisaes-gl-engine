// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * PR-A3 (security SF-2, mcp-pra3-v1): whether an AI connection created a
 * list record, read from the audit trail as emailSetByAiUnreviewed does, so a
 * review can say "added by the AI assistant on <date>" next to a name that
 * may imitate another record's. No migration.
 *
 *   createdByAi          the record's create audit row carries an agent origin;
 *   createdByAiAt        that row's time (ISO), else null;
 *   createdByAiAccepted  a person accepted the change that created it (review on);
 *   aiUnreviewed         createdByAi and no person-written audit row of the
 *                        record since (a person's save, inactivate or merge).
 */

import { sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../db/index.js';

export interface AiOrigin {
  createdByAi: boolean;
  createdByAiAt: string | null;
  createdByAiAccepted: boolean;
  aiUnreviewed: boolean;
}

const NONE: AiOrigin = { createdByAi: false, createdByAiAt: null, createdByAiAccepted: false, aiUnreviewed: false };

/**
 * PR-A3 (owner 2026-11-30): of `ids` (any uuids), the contacts that are
 * aiUnreviewed, also through a transaction among `ids` (a bill a payment
 * names): its contact_id. Set-based, on idx_audit_entity.
 */
export async function aiUnreviewedContacts(exec: DbOrTx, tenantId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const arr = sql`ARRAY[${sql.join(ids.map((i) => sql`${i}`), sql`, `)}]::uuid[]`;
  const r = await exec.execute<{ id: string }>(sql`
    WITH named AS (
      SELECT id FROM contacts WHERE tenant_id = ${tenantId} AND id = ANY(${arr})
      UNION
      SELECT contact_id FROM transactions WHERE tenant_id = ${tenantId} AND id = ANY(${arr}) AND contact_id IS NOT NULL),
    c AS (
      SELECT DISTINCT ON (a.entity_id) a.id, a.entity_id, a.origin FROM audit_log a JOIN named n ON n.id = a.entity_id
      WHERE a.tenant_id = ${tenantId} AND a.entity_type = 'contact' AND a.action = 'create'
      ORDER BY a.entity_id, a.id)
    SELECT c.entity_id::text AS id FROM c
    WHERE c.origin IS NOT NULL AND NOT EXISTS (SELECT 1 FROM audit_log l WHERE l.tenant_id = ${tenantId} AND l.entity_type = 'contact'
      AND l.entity_id = c.entity_id AND l.id > c.id AND l.origin IS NULL AND l.user_id IS NOT NULL)`);
  return r.rows.map((x) => x.id);
}

/** One indexed lookup (idx_audit_entity) for one record. */
export async function aiOriginOf(tenantId: string, entityType: 'contact' | 'account', id: string, exec: DbOrTx = db): Promise<AiOrigin> {
  const r = await exec.execute<{ origin: string | null; created_at: Date | string | null; accepted: boolean; person_since: boolean }>(sql`
    WITH c AS (
      SELECT id, origin, action_id, created_at FROM audit_log
      WHERE tenant_id = ${tenantId} AND entity_type = ${entityType} AND entity_id = ${id} AND action = 'create'
      ORDER BY id LIMIT 1)
    SELECT c.origin, c.created_at, (m.accepted_by IS NOT NULL) AS accepted,
      EXISTS (SELECT 1 FROM audit_log l WHERE l.tenant_id = ${tenantId} AND l.entity_type = ${entityType} AND l.entity_id = ${id}
        AND l.id > c.id AND l.origin IS NULL AND l.user_id IS NOT NULL) AS person_since
    FROM c LEFT JOIN mcp_actions m ON m.id = c.action_id AND m.tenant_id = ${tenantId}`);
  const row = r.rows[0];
  if (!row || row.origin === null) return NONE;
  const at = row.created_at === null ? null : new Date(row.created_at).toISOString();
  return { createdByAi: true, createdByAiAt: at, createdByAiAccepted: row.accepted === true, aiUnreviewed: row.person_since !== true };
}
