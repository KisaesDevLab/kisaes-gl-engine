// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Adjusting journal entries (Phase 5, D10/D17, rule TB3). AJEs are
// REAL GL transactions (txn_type 'aje') posted through the ledger
// choke point — they appear in every register, report, and the client
// portal's published reports, read-only. CRUD is firm-only (the tb
// router is the sole path that reaches this service) and independent
// of the closing date (ledger.service exempts 'aje' from the lock).
//
// Numbering (D17): AJE-001 per company per fiscal year, claimed
// atomically from tb_aje_sequences inside the posting transaction via
// an upsert bump — concurrent posts serialize on the sequence row, and
// a rolled-back post at worst burns a gap (uniqueness is what matters).

import { and, desc, eq, notInArray, sql } from 'drizzle-orm';
import { db, type DbOrTx, type Tx } from '../../db/index.js';
import { companies, journalLines, transactions } from '../../db/schema/index.js';
import type { z } from 'zod';
import type { createAjeSchema } from '@kis-books/shared';
import * as ledger from '../ledger.service.js';
import { taxYearOf } from './tax-profile.service.js';
import { AppError } from '../../utils/errors.js';

type AjeInput = z.infer<typeof createAjeSchema>;

export function formatAjeNumber(n: number): string {
  return `AJE-${String(n).padStart(3, '0')}`;
}

async function fiscalYearFor(tenantId: string, companyId: string, dateIso: string): Promise<number> {
  const [c] = await db.select({ m: companies.fiscalYearStartMonth }).from(companies)
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId))).limit(1);
  if (!c) throw AppError.notFound('Company not found');
  return taxYearOf(dateIso, c.m ?? 1);
}

// Atomic number claim: insert-or-bump returns the claimed value.
async function claimAjeNumber(tx: Tx, tenantId: string, companyId: string, fiscalYear: number): Promise<number> {
  const res = await tx.execute(sql`
    INSERT INTO tb_aje_sequences (tenant_id, company_id, fiscal_year, next_number)
    VALUES (${tenantId}, ${companyId}, ${fiscalYear}, 2)
    ON CONFLICT (company_id, fiscal_year)
    DO UPDATE SET next_number = tb_aje_sequences.next_number + 1
    RETURNING next_number
  `);
  const next = Number((res.rows as Array<{ next_number: number }>)[0]?.next_number ?? 0);
  if (!next) throw AppError.internal('AJE number claim failed');
  return next - 1;
}

// copy (projects-v1, Q-P47af): a duplicate or reversal keeps its lines' projects even when one is now inactive.
// reversesTransactionId: the AJE this one reverses (reverseAje only). executor: post inside the caller's
// database transaction instead of a new one.
export async function createAje(
  tenantId: string, companyId: string, input: AjeInput, userId?: string,
  opts: { copy?: boolean; reversesTransactionId?: string; executor?: Tx } = {},
) {
  const fiscalYear = await fiscalYearFor(tenantId, companyId, input.txnDate);
  const post = async (tx: Tx) => {
    const ajeNumber = await claimAjeNumber(tx, tenantId, companyId, fiscalYear);
    const txn = await ledger.postTransaction(tenantId, {
      txnType: 'aje',
      txnDate: input.txnDate,
      memo: input.memo,
      basis: input.basis ?? 'both',
      ...(opts.reversesTransactionId ? { reversesTransactionId: opts.reversesTransactionId } : {}),
      lines: input.lines,
    }, userId, companyId, tx, { copy: opts.copy === true });
    await tx.update(transactions).set({ ajeNumber })
      .where(eq(transactions.id, txn.id));
    return { ...txn, ajeNumber, ajeNumberLabel: formatAjeNumber(ajeNumber) };
  };
  return opts.executor ? post(opts.executor) : db.transaction(post);
}

export async function updateAje(tenantId: string, companyId: string, txnId: string, input: AjeInput, userId?: string) {
  await loadAje(tenantId, companyId, txnId);
  const txn = await ledger.updateTransaction(tenantId, txnId, {
    txnType: 'aje',
    txnDate: input.txnDate,
    memo: input.memo,
    basis: input.basis ?? 'both',
    lines: input.lines,
    projectsComplete: input.projectsComplete, // projects-v1
  }, userId, companyId);
  return txn;
}

export async function voidAje(tenantId: string, companyId: string, txnId: string, reason: string, userId?: string) {
  await loadAje(tenantId, companyId, txnId);
  return ledger.voidTransaction(tenantId, txnId, reason, userId);
}

async function loadAje(tenantId: string, companyId: string, txnId: string) {
  const [txn] = await db.select().from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId)))
    .limit(1);
  // The company assertion matters: update/reverse/duplicate post lines
  // under the REQUEST's company — a mismatched X-Company-Id header must
  // not let entries tear across entities.
  if (!txn || txn.txnType !== 'aje' || txn.companyId !== companyId) {
    throw AppError.notFound('AJE not found');
  }
  return txn;
}

async function loadLines(tenantId: string, txnId: string) {
  return db.select().from(journalLines)
    .where(and(
      eq(journalLines.tenantId, tenantId),
      eq(journalLines.transactionId, txnId),
      eq(journalLines.isVoidReversal, false),
    ))
    .orderBy(journalLines.lineOrder);
}

/** The posted reversal of an AJE (one at most, see reverseAje), if any. */
async function liveReversalOf(executor: DbOrTx, tenantId: string, ajeId: string) {
  const [live] = await executor.select({ id: transactions.id, ajeNumber: transactions.ajeNumber, txnDate: transactions.txnDate })
    .from(transactions)
    .where(and(
      eq(transactions.tenantId, tenantId),
      eq(transactions.txnType, 'aje'),
      eq(transactions.reversesTransactionId, ajeId),
      notInArray(transactions.status, ['void', 'deleted']),
    ))
    .orderBy(transactions.createdAt, transactions.id)
    .limit(1);
  return live;
}

/** One AJE of this company with its lines and its live reversal; 404 for any other id. */
export async function getAje(tenantId: string, companyId: string, txnId: string) {
  const txn = await loadAje(tenantId, companyId, txnId);
  const [lines, reversal] = await Promise.all([loadLines(tenantId, txnId), liveReversalOf(db, tenantId, txnId)]);
  return { ...txn, ajeNumberLabel: txn.ajeNumber ? formatAjeNumber(txn.ajeNumber) : null, lines, reversal: reversal ?? null };
}

// First day of the month after the AJE's date — the accountant's
// standard auto-reversing date (plan 5.5).
export function firstOfNextMonth(dateIso: string): string {
  const d = new Date(dateIso + 'T00:00:00Z');
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  return next.toISOString().slice(0, 10);
}

/**
 * Post the reversing entry of an AJE. One live reversal per AJE: the reversal
 * is linked to its original (transactions.reverses_transaction_id), and while
 * a reversal that is not void exists a second one is refused with 409
 * AJE_ALREADY_REVERSED (details: reversalId, reversalNumber, reversalDate).
 * Void the reversal and the AJE can be reversed again. The original's row is
 * locked first, so two requests at the same moment post one entry.
 *
 * The link is only this guard. The automatic-reversal life cycle of journal
 * entries (ledger.service: void / edit of the original follows through to its
 * reversal) reads the same column but only for txn_type 'journal_entry', so
 * an AJE and its reversal are still edited and voided on their own.
 * Reversals posted before this guard carry no link and are not counted.
 */
export async function reverseAje(tenantId: string, companyId: string, txnId: string, userId?: string) {
  await loadAje(tenantId, companyId, txnId);
  return db.transaction((tx) => reverseAjeIn(tx, tenantId, companyId, txnId, userId));
}

async function reverseAjeIn(tx: Tx, tenantId: string, companyId: string, txnId: string, userId?: string) {
  const [original] = await tx.select().from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId)))
    .for('update')
    .limit(1);
  if (!original || original.txnType !== 'aje' || original.companyId !== companyId) {
    throw AppError.notFound('AJE not found');
  }
  if (original.status === 'void') throw AppError.badRequest('Cannot reverse a void AJE');
  const label = original.ajeNumber ? formatAjeNumber(original.ajeNumber) : 'AJE';
  const live = await liveReversalOf(tx, tenantId, original.id);
  if (live) {
    const reversalNumber = live.ajeNumber ? formatAjeNumber(live.ajeNumber) : null;
    const name = reversalNumber ?? 'an entry';
    throw AppError.conflict(
      `${label} is already reversed by ${name}, dated ${live.txnDate}. Void ${reversalNumber ?? 'that entry'} first if you need to reverse ${label} again.`,
      'AJE_ALREADY_REVERSED',
      { reversalId: live.id, reversalNumber, reversalDate: live.txnDate },
    );
  }
  const lines = await tx.select().from(journalLines)
    .where(and(
      eq(journalLines.tenantId, tenantId),
      eq(journalLines.transactionId, txnId),
      eq(journalLines.isVoidReversal, false),
    ))
    .orderBy(journalLines.lineOrder);
  return createAje(tenantId, companyId, {
    txnDate: firstOfNextMonth(original.txnDate),
    memo: `Reversal of ${label}${original.memo ? ` — ${original.memo}` : ''}`,
    basis: (original.basis as 'cash' | 'accrual' | 'both') ?? 'both',
    lines: lines.map((l) => ({
      accountId: l.accountId,
      debit: l.credit ?? '0',
      credit: l.debit ?? '0',
      description: l.description ?? undefined,
      tagId: l.tagId,
      projectId: l.projectId, // projects-v1: the copy keeps each line's project
      customValues: l.customValues ?? undefined, // and its custom values (RS3)
      isTaxable: false,
      taxRate: '0',
      taxAmount: '0',
    })),
  }, userId, { copy: true, reversesTransactionId: original.id, executor: tx });
}

export async function duplicateAje(tenantId: string, companyId: string, txnId: string, userId?: string) {
  const original = await loadAje(tenantId, companyId, txnId);
  const lines = await loadLines(tenantId, txnId);
  return createAje(tenantId, companyId, {
    txnDate: original.txnDate,
    memo: original.memo ?? undefined,
    basis: (original.basis as 'cash' | 'accrual' | 'both') ?? 'both',
    lines: lines.map((l) => ({
      accountId: l.accountId,
      debit: l.debit ?? '0',
      credit: l.credit ?? '0',
      description: l.description ?? undefined,
      tagId: l.tagId,
      projectId: l.projectId, // projects-v1: the copy keeps each line's project
      customValues: l.customValues ?? undefined, // and its custom values (RS3)
      isTaxable: false,
      taxRate: '0',
      taxAmount: '0',
    })),
  }, userId, { copy: true });
}

export const AJE_SORT_KEYS = ['ajeNumber', 'txnDate', 'memo', 'basis', 'total', 'status'] as const;
export type AjeSortKey = (typeof AJE_SORT_KEYS)[number];

export interface AjeListFilters {
  fiscalYear?: number;
  includeVoid?: boolean;
  // Server-side column sort (the list paginates). Default: date desc, number desc.
  sortBy?: AjeSortKey;
  sortDir?: 'asc' | 'desc';
  limit: number;
  offset: number;
}

function ajeOrderExpr(key: AjeSortKey) {
  switch (key) {
    case 'ajeNumber': return sql`${transactions.ajeNumber}`;
    case 'memo': return sql`LOWER(${transactions.memo})`;
    case 'basis': return sql`${transactions.basis}`;
    case 'total': return sql`CAST(${transactions.total} AS DECIMAL)`;
    case 'status': return sql`${transactions.status}`;
    case 'txnDate':
    default: return sql`${transactions.txnDate}`;
  }
}

export async function listAjes(tenantId: string, companyId: string, f: AjeListFilters) {
  const conds = [
    eq(transactions.tenantId, tenantId),
    eq(transactions.companyId, companyId),
    eq(transactions.txnType, 'aje'),
  ];
  if (!f.includeVoid) conds.push(eq(transactions.status, 'posted'));
  if (f.fiscalYear) {
    const [c] = await db.select({ m: companies.fiscalYearStartMonth }).from(companies)
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId))).limit(1);
    const m = c?.m ?? 1;
    const start = m === 1 ? `${f.fiscalYear}-01-01` : `${f.fiscalYear - 1}-${String(m).padStart(2, '0')}-01`;
    const endMonth = m === 1 ? 12 : m - 1;
    const endDay = new Date(Date.UTC(f.fiscalYear, endMonth, 0)).getUTCDate();
    const end = `${f.fiscalYear}-${String(endMonth).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`;
    conds.push(sql`${transactions.txnDate} >= ${start}`);
    conds.push(sql`${transactions.txnDate} <= ${end}`);
  }
  const where = and(...conds);
  const [rows, countRows] = await Promise.all([
    db.select().from(transactions).where(where)
      .orderBy(
        sql`${ajeOrderExpr(f.sortBy ?? 'txnDate')} ${(f.sortDir ?? 'desc') === 'asc' ? sql`ASC` : sql`DESC`} NULLS LAST`,
        desc(transactions.txnDate), desc(transactions.ajeNumber), desc(transactions.id),
      )
      .limit(f.limit).offset(f.offset),
    db.select({ count: sql<number>`count(*)::int` }).from(transactions).where(where),
  ]);
  // Attach lines for register display (bounded by pagination).
  const ids = rows.map((r) => r.id);
  const lines = ids.length
    ? await db.select().from(journalLines)
      .where(and(
        eq(journalLines.tenantId, tenantId),
        sql`${journalLines.transactionId} IN ${ids}`,
        eq(journalLines.isVoidReversal, false),
      ))
      .orderBy(journalLines.lineOrder)
    : [];
  const byTxn = new Map<string, typeof lines>();
  for (const l of lines) {
    const arr = byTxn.get(l.transactionId) ?? [];
    arr.push(l);
    byTxn.set(l.transactionId, arr);
  }
  return {
    ajes: rows.map((r) => ({
      ...r,
      ajeNumberLabel: r.ajeNumber ? formatAjeNumber(r.ajeNumber) : null,
      lines: byTxn.get(r.id) ?? [],
    })),
    total: countRows[0]?.count ?? 0,
  };
}
