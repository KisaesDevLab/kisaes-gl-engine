// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Closed-period drift (Phase 10.5): transactions dated inside the closed
// period but created or changed after it was closed. Read by the workpaper
// banner (GET /tb/closed-period-changes) and the MCP tools.

import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { companies } from '../../db/schema/index.js';

export interface ClosedPeriodChange {
  id: string;
  txn_type: string;
  txn_date: string;
  memo: string | null;
  total: string | null;
  updated_at: string | null;
  created_at: string | null;
}

/** The newest 50 changes and the full count; none while the company has no closing date. */
export async function listClosedPeriodChanges(tenantId: string, companyId: string) {
  const [company] = await db.select({
    lockDate: companies.lockDate,
    setAt: companies.lockDateSetAt,
  }).from(companies)
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)))
    .limit(1);
  if (!company?.lockDate || !company.setAt) {
    return { closingDate: company?.lockDate ?? null, changes: [], total: 0 };
  }
  const changed = sql`
    FROM transactions
    WHERE tenant_id = ${tenantId}
      AND (company_id = ${companyId} OR company_id IS NULL)
      AND txn_date <= ${company.lockDate}
      AND GREATEST(created_at, COALESCE(updated_at, created_at)) > ${company.setAt}`;
  const rows = await db.execute(sql`
    SELECT id, txn_type, txn_date, memo, total, updated_at, created_at
    ${changed}
    ORDER BY txn_date DESC
    LIMIT 50
  `);
  const countRes = await db.execute(sql`SELECT COUNT(*)::int AS n ${changed}`);
  return {
    closingDate: company.lockDate,
    closedAt: company.setAt,
    changes: rows.rows as unknown as ClosedPeriodChange[],
    total: (countRes.rows as Array<{ n: number }>)[0]?.n ?? 0,
  };
}
