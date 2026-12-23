// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Phase 7: default grouping seed, sign-off ordering (preparer before
// reviewer), staleness on GL change, re-sign invalidation chains, and
// the tb_status completion gate.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, pool } from '../../db/index.js';
import {
  accounts, auditLog, companies, journalLines, tbGroupingAccounts, tbGroupings,
  tbLeadsheetSignoffs, tenants, transactions, users,
} from '../../db/schema/index.js';
import { seedDefaultGroupings, listGroupings, setAccountGrouping, seedStandardTickmarks, listTickmarks } from './groupings.service.js';
import { checkCompletionGate, listSignoffs, setWorkflowState, sign, unsign } from './signoffs.service.js';
import { resolvePeriodScope } from './period-scope.js';

let tenantId: string;
let companyId: string;
let userId: string;
let cashId: string;
let revenueId: string;

beforeAll(async () => {
  const [t] = await db.insert(tenants).values({ name: 'tb-signoff-test', slug: `tb-so-${Date.now()}` }).returning();
  tenantId = t!.id;
  const [c] = await db.insert(companies).values({ tenantId, businessName: 'Signoff Co', fiscalYearStartMonth: 1 }).returning();
  companyId = c!.id;
  const [u] = await db.insert(users).values({
    tenantId, email: `tb-so-${Date.now()}@test.local`, passwordHash: 'x', displayName: 'TB Tester', role: 'accountant',
  }).returning();
  userId = u!.id;
  const [cash] = await db.insert(accounts).values({ tenantId, companyId, accountNumber: '1000', name: 'Cash', accountType: 'asset', detailType: 'bank' }).returning();
  const [rev] = await db.insert(accounts).values({ tenantId, companyId, accountNumber: '4000', name: 'Revenue', accountType: 'revenue' }).returning();
  cashId = cash!.id;
  revenueId = rev!.id;
});

afterAll(async () => {
  await db.delete(journalLines).where(eq(journalLines.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.delete(tbLeadsheetSignoffs).where(eq(tbLeadsheetSignoffs.tenantId, tenantId));
  await db.delete(tbGroupingAccounts).where(eq(tbGroupingAccounts.tenantId, tenantId));
  await db.delete(tbGroupings).where(eq(tbGroupings.tenantId, tenantId));
  await db.execute(sql`DELETE FROM tb_tickmarks WHERE tenant_id = ${tenantId}`);
  await db.execute(sql`DELETE FROM tb_status WHERE tenant_id = ${tenantId}`);
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.execute(sql`DELETE FROM gl_version_stamps WHERE tenant_id = ${tenantId}`);
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await pool.end();
});

describe('groupings + tickmarks seed', () => {
  it('seeds default leadsheets with auto-membership, idempotently', async () => {
    const first = await seedDefaultGroupings(tenantId, companyId, userId);
    expect(first.seeded).toBe(true);
    const again = await seedDefaultGroupings(tenantId, companyId, userId);
    expect(again.seeded).toBe(false);

    const { groupings } = await listGroupings(tenantId, companyId);
    const cashGroup = groupings.find((g) => g.leadsheetCode === 'A');
    const revGroup = groupings.find((g) => g.leadsheetCode === 'K');
    expect(cashGroup?.accountIds).toContain(cashId);
    expect(revGroup?.accountIds).toContain(revenueId);

    // Move cash to another grouping — membership is exclusive.
    await setAccountGrouping(tenantId, companyId, cashId, revGroup!.id, userId);
    const after = await listGroupings(tenantId, companyId);
    expect(after.groupings.find((g) => g.leadsheetCode === 'A')?.accountIds).not.toContain(cashId);
    expect(after.groupings.find((g) => g.leadsheetCode === 'K')?.accountIds).toContain(cashId);
    await setAccountGrouping(tenantId, companyId, cashId, cashGroup!.id, userId);
  });

  it('seeds the standard tickmark library idempotently', async () => {
    const first = await seedStandardTickmarks(tenantId, userId);
    expect(first.seeded).toBeGreaterThanOrEqual(12);
    const again = await seedStandardTickmarks(tenantId, userId);
    expect(again.seeded).toBe(0);
    const marks = await listTickmarks(tenantId);
    expect(marks.map((m) => m.symbol)).toEqual(expect.arrayContaining(['✓', 'F', 'P']));
  });
});

describe('sign-off workflow (7.6–7.8)', () => {
  // Sign-offs are period-end scoped (0208); the FY-end period is what
  // the tb_status completion gate reads.
  const TY = '2026-12-31';

  it('enforces preparer-before-reviewer and gates completion', async () => {
    const { groupings } = await listGroupings(tenantId, companyId);
    const target = groupings[0]!;

    // Reviewer first → refused.
    await expect(sign(tenantId, companyId, { periodEnd: TY, groupingId: target.id, role: 'reviewer' }, userId))
      .rejects.toMatchObject({ statusCode: 422, code: 'TB_SIGNOFF_ORDER' });

    await sign(tenantId, companyId, { periodEnd: TY, groupingId: target.id, role: 'preparer' }, userId);
    await sign(tenantId, companyId, { periodEnd: TY, groupingId: target.id, role: 'reviewer' }, userId);

    // Gate: only one of many groupings reviewer-signed → not ok.
    const gate = await checkCompletionGate(tenantId, companyId, TY);
    expect(gate.ok).toBe(false);
    expect(gate.missing.length).toBe(groupings.length - 1);

    // Sign the rest → gate passes.
    for (const g of groupings.slice(1)) {
      await sign(tenantId, companyId, { periodEnd: TY, groupingId: g.id, role: 'preparer' }, userId);
      await sign(tenantId, companyId, { periodEnd: TY, groupingId: g.id, role: 'reviewer' }, userId);
    }
    expect((await checkCompletionGate(tenantId, companyId, TY)).ok).toBe(true);
  });

  it('flags sign-offs stale after GL activity and supports re-sign', async () => {
    const fresh = await listSignoffs(tenantId, companyId, TY);
    expect(fresh.signoffs.every((s) => !s.stale)).toBe(true);

    // Post GL activity → stamp bumps → everything signed goes stale.
    const [txn] = await db.insert(transactions).values({
      tenantId, companyId, txnType: 'journal_entry', txnDate: '2026-05-01', status: 'posted', basis: 'both',
    }).returning();
    await db.insert(journalLines).values([
      { tenantId, transactionId: txn!.id, accountId: cashId, debit: '100', credit: '0', lineOrder: 0 },
      { tenantId, transactionId: txn!.id, accountId: revenueId, debit: '0', credit: '100', lineOrder: 1 },
    ]);

    const stale = await listSignoffs(tenantId, companyId, TY);
    expect(stale.signoffs.every((s) => s.stale)).toBe(true);

    // One-click re-sign refreshes the stamp; preparer re-sign also
    // invalidates the reviewer (review must follow prep).
    const { groupings } = await listGroupings(tenantId, companyId);
    const target = groupings[0]!;
    await sign(tenantId, companyId, { periodEnd: TY, groupingId: target.id, role: 'preparer' }, userId);
    const after = await listSignoffs(tenantId, companyId, TY);
    const targetSignoffs = after.signoffs.filter((s) => s.groupingId === target.id);
    expect(targetSignoffs).toHaveLength(1); // reviewer invalidated
    expect(targetSignoffs[0]!.role).toBe('preparer');
    expect(targetSignoffs[0]!.stale).toBe(false);
    expect((await checkCompletionGate(tenantId, companyId, TY)).ok).toBe(false);
  });

  it('unsign invalidates explicitly', async () => {
    const { groupings } = await listGroupings(tenantId, companyId);
    const other = groupings[1]!;
    const before = await listSignoffs(tenantId, companyId, TY);
    const reviewerSig = before.signoffs.find((s) => s.groupingId === other.id && s.role === 'reviewer')!;
    await unsign(tenantId, companyId, reviewerSig.id, userId);
    const after = await listSignoffs(tenantId, companyId, TY);
    expect(after.signoffs.find((s) => s.id === reviewerSig.id)).toBeUndefined();
  });
});

// Training bug-fix pass 0.9.247 (tb-tax item 3): a status change left no
// trace; only the owner's gate override was audited.
describe('workflow status changes are audited', () => {
  const statusAudit = () => db.select().from(auditLog)
    .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'tb_status')))
    .orderBy(auditLog.createdAt);

  it('records who moved the status, from what and to what, and skips a no-change save', async () => {
    const first = await setWorkflowState(tenantId, companyId, 2031, 'in_review', userId);
    expect(first['workflow_state']).toBe('in_review');
    expect(first['completed_at']).toBeNull();
    const done = await setWorkflowState(tenantId, companyId, 2031, 'complete', userId);
    expect(done['workflow_state']).toBe('complete');
    expect(done['completed_by']).toBe(userId);
    await setWorkflowState(tenantId, companyId, 2031, 'complete', userId); // same status again
    const reopened = await setWorkflowState(tenantId, companyId, 2031, 'open', userId);
    expect(reopened['completed_by']).toBeNull();

    const rows = await statusAudit();
    expect(rows.map((r) => r.action)).toEqual(['update', 'update', 'update']);
    expect(rows.every((r) => r.entityId === companyId && r.userId === userId)).toBe(true);
    const pairs = rows.map((r) => [
      (r.beforeData as { workflowState: string; taxYear: number }),
      (r.afterData as { workflowState: string; taxYear: number }),
    ]);
    expect(pairs.map(([b, a]) => `${b!.workflowState}>${a!.workflowState}`)).toEqual(['open>in_review', 'in_review>complete', 'complete>open']);
    expect(pairs.every(([b, a]) => b!.taxYear === 2031 && a!.taxYear === 2031)).toBe(true);
  });
});

describe('sign-offs are period-end scoped (0208)', () => {
  const TY_END = '2026-12-31';
  const JUL = '2026-07-31';
  const AUG = '2026-08-31';

  it('signing Aug does not satisfy Jul (list, order rule, gate)', async () => {
    const { groupings } = await listGroupings(tenantId, companyId);
    const g = groupings[2]!;
    const aug = await sign(tenantId, companyId, { periodEnd: AUG, groupingId: g.id, role: 'preparer' }, userId);
    expect(aug.periodEnd).toBe(AUG);
    expect(aug.taxYear).toBe(2026); // derived from the period end

    const julList = await listSignoffs(tenantId, companyId, JUL);
    expect(julList.signoffs.find((s) => s.groupingId === g.id)).toBeUndefined();
    const augList = await listSignoffs(tenantId, companyId, AUG);
    expect(augList.signoffs.filter((s) => s.groupingId === g.id).map((s) => s.role)).toEqual(['preparer']);

    // Aug's preparer does not unlock a Jul reviewer sign-off.
    await expect(sign(tenantId, companyId, { periodEnd: JUL, groupingId: g.id, role: 'reviewer' }, userId))
      .rejects.toMatchObject({ statusCode: 422, code: 'TB_SIGNOFF_ORDER' });

    // Interim sign-offs never complete the year: sign every grouping
    // (prep + review) on AUG only → the FY-end gate is unaffected.
    const fyBefore = await checkCompletionGate(tenantId, companyId, TY_END);
    for (const x of groupings) {
      await sign(tenantId, companyId, { periodEnd: AUG, groupingId: x.id, role: 'preparer' }, userId);
      await sign(tenantId, companyId, { periodEnd: AUG, groupingId: x.id, role: 'reviewer' }, userId);
    }
    expect((await checkCompletionGate(tenantId, companyId, AUG)).ok).toBe(true);
    expect((await checkCompletionGate(tenantId, companyId, JUL)).ok).toBe(false);
    expect((await checkCompletionGate(tenantId, companyId, TY_END)).missing).toEqual(fyBefore.missing);
  });

  it('uniqueness is one live sign-off per (grouping, period end, role)', async () => {
    const { groupings } = await listGroupings(tenantId, companyId);
    const g = groupings[3]!;
    // Live preparer on JUL, AUG and 12/31 (signed in the block above) at
    // the same time is fine — one per period end.
    await sign(tenantId, companyId, { periodEnd: JUL, groupingId: g.id, role: 'preparer' }, userId);
    const liveBoth = await db.select().from(tbLeadsheetSignoffs).where(and(
      eq(tbLeadsheetSignoffs.groupingId, g.id), eq(tbLeadsheetSignoffs.role, 'preparer'), isNull(tbLeadsheetSignoffs.invalidatedAt),
    ));
    expect(liveBoth.map((s) => s.periodEnd).sort()).toEqual([JUL, AUG, TY_END]);

    // Re-signing JUL invalidates only JUL's prior signature (and JUL's
    // reviewer chain), never AUG's.
    const augBefore = (await listSignoffs(tenantId, companyId, AUG)).signoffs.filter((s) => s.groupingId === g.id);
    await sign(tenantId, companyId, { periodEnd: JUL, groupingId: g.id, role: 'preparer' }, userId);
    const augAfter = (await listSignoffs(tenantId, companyId, AUG)).signoffs.filter((s) => s.groupingId === g.id);
    expect(augAfter.map((s) => s.id).sort()).toEqual(augBefore.map((s) => s.id).sort());
    expect((await listSignoffs(tenantId, companyId, JUL)).signoffs.filter((s) => s.groupingId === g.id)).toHaveLength(1);

    // The DB index itself refuses a second live row for the same period.
    const scope = await resolvePeriodScope(tenantId, companyId, { periodEnd: JUL });
    await expect(db.insert(tbLeadsheetSignoffs).values({
      tenantId, companyId, taxYear: scope.taxYear, periodEnd: JUL, groupingId: g.id, role: 'preparer', userId, glVersionStampAtSignoff: 0,
    })).rejects.toThrow();
  });

  it('staleness is still computed against the live GL stamp per period', async () => {
    const { groupings } = await listGroupings(tenantId, companyId);
    const g = groupings[4]!;
    await sign(tenantId, companyId, { periodEnd: JUL, groupingId: g.id, role: 'preparer' }, userId);
    expect((await listSignoffs(tenantId, companyId, JUL)).signoffs.find((s) => s.groupingId === g.id)!.stale).toBe(false);
    const [txn] = await db.insert(transactions).values({
      tenantId, companyId, txnType: 'journal_entry', txnDate: '2026-07-15', status: 'posted', basis: 'both',
    }).returning();
    await db.insert(journalLines).values([
      { tenantId, transactionId: txn!.id, accountId: cashId, debit: '5', credit: '0', lineOrder: 0 },
      { tenantId, transactionId: txn!.id, accountId: revenueId, debit: '0', credit: '5', lineOrder: 1 },
    ]);
    expect((await listSignoffs(tenantId, companyId, JUL)).signoffs.find((s) => s.groupingId === g.id)!.stale).toBe(true);
  });

  it('tenant isolation: another tenant sees no sign-offs and cannot sign this grouping', async () => {
    const [t2] = await db.insert(tenants).values({ name: 'tb-so-other', slug: `tb-so-o-${Date.now()}` }).returning();
    const [c2] = await db.insert(companies).values({ tenantId: t2!.id, businessName: 'Other Co', fiscalYearStartMonth: 1 }).returning();
    try {
      expect((await listSignoffs(t2!.id, c2!.id, JUL)).signoffs).toHaveLength(0);
      const { groupings } = await listGroupings(tenantId, companyId);
      await expect(sign(t2!.id, c2!.id, { periodEnd: JUL, groupingId: groupings[0]!.id, role: 'preparer' }, userId))
        .rejects.toMatchObject({ statusCode: 404 });
    } finally {
      await db.delete(companies).where(eq(companies.tenantId, t2!.id));
      await db.delete(tenants).where(eq(tenants.id, t2!.id));
    }
  });
});
