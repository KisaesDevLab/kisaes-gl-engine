// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Leadsheet sign-off workflow (Phase 7.6–7.8, D18): preparer signs,
// then reviewer; each sign-off stamps the glVersionStamp so later GL /
// AJE / tax-entry changes flag it "signed before subsequent changes"
// (7.7) with one-click re-sign. tb_status 'complete' requires reviewer
// sign-off on every grouping (7.8; firm-admin override, audited).
// Sign-offs are PERIOD-END scoped (migration 0208): one live sign-off per
// (grouping, period end, role); signing 08/31 never satisfies 07/31.

import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { tbGroupings, tbLeadsheetSignoffs, tbStatus, users } from '../../db/schema/index.js';
import { AppError } from '../../utils/errors.js';
import { auditLog } from '../../middleware/audit.js';
import { getGlVersionStamp } from './balance-engine.service.js';
import { resolvePeriodScope } from './period-scope.js';

export interface CompletionGate {
  ok: boolean;
  reason?: string;
  missing: string[];
}

// tb_status → 'complete' requires every grouping reviewer-signed (7.8).
// With no groupings defined the gate passes trivially. tb_status is per
// TAX YEAR, so the caller passes the tax year's fiscal-year-end period:
// interim (e.g. 07/31) sign-offs do not complete the year.
export async function checkCompletionGate(tenantId: string, companyId: string, periodEnd: string): Promise<CompletionGate> {
  const groupings = await db.select({ id: tbGroupings.id, name: tbGroupings.name }).from(tbGroupings)
    .where(and(eq(tbGroupings.tenantId, tenantId), eq(tbGroupings.companyId, companyId)));
  if (groupings.length === 0) return { ok: true, missing: [] };

  const signoffs = await db.select().from(tbLeadsheetSignoffs)
    .where(and(
      eq(tbLeadsheetSignoffs.tenantId, tenantId),
      eq(tbLeadsheetSignoffs.companyId, companyId),
      eq(tbLeadsheetSignoffs.periodEnd, periodEnd),
      eq(tbLeadsheetSignoffs.role, 'reviewer'),
      isNull(tbLeadsheetSignoffs.invalidatedAt),
    ));
  const signed = new Set(signoffs.map((s) => s.groupingId));
  const missing = groupings.filter((g) => !signed.has(g.id)).map((g) => g.name);
  if (missing.length > 0) {
    return { ok: false, reason: `Reviewer sign-off (period end ${periodEnd}) missing on: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? '…' : ''}`, missing };
  }
  return { ok: true, missing: [] };
}

/** A tax year's workflow status row; 'open' when none was ever set. */
export async function getWorkflowStatus(tenantId: string, companyId: string, taxYear: number) {
  const [status] = await db.select().from(tbStatus)
    .where(and(eq(tbStatus.tenantId, tenantId), eq(tbStatus.companyId, companyId), eq(tbStatus.taxYear, taxYear)))
    .limit(1);
  return status ?? { workflowState: 'open', taxYear };
}

export type TbWorkflowStateValue = 'open' | 'in_review' | 'complete';

// Set a tax year's workflow status (open | in_review | complete) and record
// the change in the audit log: who moved it, from what, to what. The status
// is a label; it locks nothing. The caller applies the completion gate.
// Setting the status it already has writes the row (timestamps move, as
// before) but no audit entry.
export async function setWorkflowState(
  tenantId: string, companyId: string, taxYear: number, workflowState: TbWorkflowStateValue, userId?: string,
) {
  return db.transaction(async (tx) => {
    const [prior] = await tx.select({ workflowState: tbStatus.workflowState }).from(tbStatus)
      .where(and(eq(tbStatus.tenantId, tenantId), eq(tbStatus.companyId, companyId), eq(tbStatus.taxYear, taxYear)))
      .limit(1);
    // Atomic upsert on (company, taxYear) — the select-then-insert form
    // raced to a unique-violation 500.
    const upsert = await tx.execute(sql`
      INSERT INTO tb_status (tenant_id, company_id, tax_year, workflow_state, completed_by, completed_at, updated_at)
      VALUES (${tenantId}, ${companyId}, ${taxYear}, ${workflowState},
        ${workflowState === 'complete' ? userId ?? null : null},
        ${workflowState === 'complete' ? new Date() : null}, now())
      ON CONFLICT (company_id, tax_year)
      DO UPDATE SET workflow_state = EXCLUDED.workflow_state,
        completed_by = EXCLUDED.completed_by,
        completed_at = EXCLUDED.completed_at,
        updated_at = now()
      WHERE tb_status.tenant_id = ${tenantId}
      RETURNING *
    `);
    const row = upsert.rows[0];
    if (!row) throw AppError.notFound('Company not found');
    const before = prior?.workflowState ?? 'open';
    if (before !== workflowState) {
      await auditLog(tenantId, 'update', 'tb_status', companyId,
        { taxYear, workflowState: before }, { taxYear, workflowState }, userId, tx);
    }
    return row;
  });
}

// Live sign-offs for a period end with staleness computed against the
// CURRENT stamp (7.7). "Stale" = GL/AJE/tax-entry activity after the
// signature. Tax RJEs never touch the GL, so the Phase-8 tax-entry
// service bumps gl_version_stamps itself — that keeps BOTH this
// staleness check and the workpaper cache key exact for RJE edits.
export async function listSignoffs(tenantId: string, companyId: string, periodEnd: string) {
  const [signoffs, currentStamp] = await Promise.all([
    db.select({ s: tbLeadsheetSignoffs, signedByName: sql<string | null>`COALESCE(${users.displayName}, (SELECT n.display_name || ' (ClientLedger)' FROM transfer_user_names n WHERE n.tenant_id = ${tbLeadsheetSignoffs.tenantId} AND n.user_id = ${tbLeadsheetSignoffs.userId}))` })
      .from(tbLeadsheetSignoffs)
      .leftJoin(users, eq(tbLeadsheetSignoffs.userId, users.id))
      .where(and(
        eq(tbLeadsheetSignoffs.tenantId, tenantId),
        eq(tbLeadsheetSignoffs.companyId, companyId),
        eq(tbLeadsheetSignoffs.periodEnd, periodEnd),
        isNull(tbLeadsheetSignoffs.invalidatedAt),
      )),
    getGlVersionStamp(tenantId, companyId),
  ]);
  return {
    signoffs: signoffs.map(({ s, signedByName }) => ({
      ...s,
      signedByName: signedByName ?? null,
      stale: Number(s.glVersionStampAtSignoff) < currentStamp,
    })),
    currentStamp,
  };
}

// Sign a grouping. Reviewer requires a live preparer sign-off first
// (7.6). Re-signing invalidates the prior signature of that role (and,
// for a preparer re-sign, the reviewer's too — review must follow prep).
export async function sign(tenantId: string, companyId: string, input: { periodEnd: string; groupingId: string; role: 'preparer' | 'reviewer' }, userId: string) {
  const scope = await resolvePeriodScope(tenantId, companyId, { periodEnd: input.periodEnd });
  const [grouping] = await db.select().from(tbGroupings)
    .where(and(eq(tbGroupings.id, input.groupingId), eq(tbGroupings.tenantId, tenantId), eq(tbGroupings.companyId, companyId)))
    .limit(1);
  if (!grouping) throw AppError.notFound('Grouping not found');

  return db.transaction(async (tx) => {
    const live = await tx.select().from(tbLeadsheetSignoffs)
      .where(and(
        eq(tbLeadsheetSignoffs.tenantId, tenantId),
        eq(tbLeadsheetSignoffs.groupingId, input.groupingId),
        eq(tbLeadsheetSignoffs.periodEnd, scope.periodEnd),
        isNull(tbLeadsheetSignoffs.invalidatedAt),
      ));
    if (input.role === 'reviewer' && !live.some((s) => s.role === 'preparer')) {
      throw AppError.unprocessableEntity('Preparer must sign off before the reviewer', 'TB_SIGNOFF_ORDER');
    }
    const invalidate = live.filter((s) =>
      s.role === input.role || (input.role === 'preparer' && s.role === 'reviewer'));
    for (const s of invalidate) {
      await tx.update(tbLeadsheetSignoffs).set({ invalidatedAt: new Date() })
        .where(eq(tbLeadsheetSignoffs.id, s.id));
    }
    const stamp = await getGlVersionStamp(tenantId, companyId);
    const [row] = await tx.insert(tbLeadsheetSignoffs).values({
      tenantId, companyId,
      taxYear: scope.taxYear,
      periodEnd: scope.periodEnd,
      groupingId: input.groupingId,
      role: input.role,
      userId,
      glVersionStampAtSignoff: stamp,
    }).returning();
    if (!row) throw AppError.internal('Sign-off insert failed');
    await auditLog(tenantId, 'signoff', 'tb_leadsheet_signoff', row.id,
      invalidate.length ? { invalidated: invalidate.map((s) => s.id) } : null,
      { groupingId: input.groupingId, role: input.role, periodEnd: scope.periodEnd, taxYear: scope.taxYear, stamp },
      userId, tx);
    return row;
  });
}

export async function unsign(tenantId: string, companyId: string, signoffId: string, userId: string) {
  const [before] = await db.select().from(tbLeadsheetSignoffs)
    .where(and(
      eq(tbLeadsheetSignoffs.id, signoffId),
      eq(tbLeadsheetSignoffs.tenantId, tenantId),
      eq(tbLeadsheetSignoffs.companyId, companyId),
    )).limit(1);
  if (!before) throw AppError.notFound('Sign-off not found');
  const [after] = await db.update(tbLeadsheetSignoffs).set({ invalidatedAt: new Date() })
    .where(eq(tbLeadsheetSignoffs.id, signoffId)).returning();
  await auditLog(tenantId, 'signoff', 'tb_leadsheet_signoff', signoffId, before, after ?? null, userId);
}
