// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Account merge (account-merge-v1, U-31). Moves everything that names the
// merged-away account (the source) onto the kept account (the target), in one
// database transaction:
//   1. Both accounts are locked (id order) and re-read; the refusals run
//      before anything is written.
//   2. The closing-date guard (U-47) locks the transactions whose lines or
//      transaction-owned rows name the source and applies the closing date:
//      423 TB_PERIOD_LOCKED / 403 CLOSING_PASSWORD_INVALID, nothing changed.
//   3. Every reference in ACCOUNT_REFS is re-pointed, combined (budgets) or
//      dropped on a unique-key clash (the target's row wins).
//   4. Both balances are recomputed from posted journal lines (the rule
//      validateTenantBalances and the integrity check use); the source must
//      end with no lines and a zero balance.
//   5. The source is made inactive (name and number unchanged), names the
//      target in merged_into_id (account-merge-guard-v1, U-356) and one audit
//      row records the before image, what moved, the transaction ids and any
//      closed-period override.
// Journal lines move as they are: a transaction with lines on both accounts
// keeps them as separate lines, so no amount is changed or re-derived.

import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db, type Tx } from '../db/index.js';
import { transactionWithRetry } from '../db/transaction.js';
import { accounts } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { lockItemStamps } from './stale-context.js';
import { claimAndRecord } from './idempotency.service.js';
import { assertAccountNotInventory } from './inventory.service.js';
import { isBankDetailType } from './bank-account-types.js';
import { isHiddenAccount } from './visibility.js';
import { guardMergeTransactions, type MergeAffected } from './merge-lock.service.js';
import { repointDefinitionRefs } from './report-definition-refs.js';
import { ACCOUNT_REFS, activeRefs, type AccountRef } from './account-merge-refs.js';
import { mergeCheckSettings, rewriteFsLayout, rewriteJson } from './account-merge-json.js';

type AccountRow = typeof accounts.$inferSelect;

export interface AccountMergeResult {
  account: AccountRow;
  /** "<table>.<column>" -> rows re-pointed or combined into the target (zero counts left out). */
  moved: Record<string, number>;
  /** "<table>.<column>" -> source rows deleted because the target already had that key (zero counts left out). */
  dropped: Record<string, number>;
  /** Transactions whose lines or rows were rewritten. */
  transactions: number;
  /** Whether the merge rewrote a transaction dated on or before the closing date (with the password or confirmation). */
  closedPeriodOverride: boolean;
}

/** Where the source and target are a bank register or a card: references such as bank rules and check settings need the same kind. */
function registerKind(a: Pick<AccountRow, 'accountType' | 'detailType'>): 'bank' | 'card' | null {
  if (a.accountType === 'asset' && isBankDetailType(a.detailType)) return 'bank';
  if (a.detailType === 'credit_card') return 'card';
  return null;
}

const id = (name: string) => sql.identifier(name);

/** The scope condition of a reference (the table's rows that belong to this tenant). */
function scopeOf(ref: AccountRef, tenantId: string, alias?: string): SQL {
  const col = (c: string) => (alias ? sql`${id(alias)}.${id(c)}` : id(c));
  switch (ref.scope ?? 'tenant') {
    case 'tenant': return sql`${col('tenant_id')} = ${tenantId}`;
    case 'budget': return sql`${col('budget_id')} IN (SELECT b.id FROM budgets b WHERE b.tenant_id = ${tenantId})`;
    case 'company': return sql`${col('company_id')} IN (SELECT c.id FROM companies c WHERE c.tenant_id = ${tenantId})`;
    case 'pack': return sql`${col('pack_id')} IN (SELECT p.id FROM report_packs p WHERE p.tenant_id = ${tenantId})`;
    case 'global': return sql`${col('tenant_id')} IS NULL`;
  }
}

function extraOf(ref: AccountRef): SQL {
  return ref.where ? sql`AND (${sql.raw(ref.where)})` : sql``;
}

/**
 * 409 when any refuse-row names the source: ACCOUNT_MERGE_RECONCILED (its register is reconciled, imported or
 * connected), ACCOUNT_MERGE_FIRM_RULE (a firm-wide rule shared with other clients names it).
 */
async function assertNoRefusedRows(tx: Tx, tenantId: string, sourceId: string): Promise<void> {
  const found = new Map<string, string[]>();
  for (const ref of ACCOUNT_REFS.filter((r) => r.action === 'refuse')) {
    const match = ref.inJson
      ? sql`position(${sourceId} in lower(${id(ref.column)}::text)) > 0`
      : sql`${id(ref.column)} = ${sourceId}`;
    const r = await tx.execute(sql`SELECT 1 FROM ${id(ref.table)} WHERE ${scopeOf(ref, tenantId)} AND ${match} LIMIT 1`);
    if (r.rows.length === 0) continue;
    const code = ref.code ?? 'ACCOUNT_MERGE_RECONCILED';
    const uses = found.get(code) ?? [];
    const use = ref.reason ?? ref.table;
    if (!uses.includes(use)) uses.push(use);
    found.set(code, uses);
  }
  const firm = found.get('ACCOUNT_MERGE_FIRM_RULE');
  if (firm) {
    throw AppError.conflict('A firm-wide rule uses this account. Ask the firm to change the rule first.', 'ACCOUNT_MERGE_FIRM_RULE', { uses: firm });
  }
  const reconciled = found.get('ACCOUNT_MERGE_RECONCILED');
  if (reconciled) {
    throw AppError.conflict(
      `This account has ${reconciled.join(', ')}. Merge another account into it instead, or keep both.`,
      'ACCOUNT_MERGE_RECONCILED', { uses: reconciled },
    );
  }
}

/** True when `maybeChild` sits under `ancestor` in the chart (parent chain, cycle safe). */
async function isDescendant(tx: Tx, tenantId: string, maybeChild: string, ancestor: string): Promise<boolean> {
  const r = await tx.execute(sql`
    WITH RECURSIVE up(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM accounts WHERE tenant_id = ${tenantId} AND id = ${maybeChild}
      UNION ALL
      SELECT a.id, a.parent_id, up.depth + 1 FROM accounts a JOIN up ON a.id = up.parent_id
      WHERE a.tenant_id = ${tenantId} AND up.depth < 64
    )
    SELECT 1 FROM up WHERE parent_id = ${ancestor} LIMIT 1`);
  return r.rows.length > 0;
}

async function refuseOrThrow(tx: Tx, tenantId: string, source: AccountRow, target: AccountRow, companyId?: string | null) {
  if (source.id === target.id) throw AppError.badRequest('Cannot merge an account with itself');
  if (companyId) {
    for (const a of [source, target]) {
      if (a.companyId && a.companyId !== companyId) throw AppError.notFound('Account not found');
    }
  }
  // Inventory accounts (U-156, S12): 409 ACCOUNT_IN_USE, first (the inventory asset account is also built in,
  // and may be a shared chart-template account adopted by turning inventory on).
  await assertAccountNotInventory(tx, tenantId, [source.id]);
  // An inventory asset account takes only inventory postings (INVENTORY_ACCOUNT_DIRECT): no merged lines either.
  if (target.accountType === 'asset') await assertAccountNotInventory(tx, tenantId, [target.id]);
  if ((source.companyId ?? null) !== (target.companyId ?? null)) {
    throw new AppError(400, 'Both accounts must belong to the same company (or both be shared)', 'ACCOUNT_MERGE_COMPANY');
  }
  if (source.accountType !== target.accountType) throw AppError.badRequest('Cannot merge accounts of different types');
  // The kept account must be in use: postings moved into an inactive account would vanish from the pickers.
  // (An inactive, already merged source may be merged again: that sweeps lines saved to it late.)
  if (target.isActive === false) {
    throw AppError.conflict('Make the account you keep active first.', 'ACCOUNT_MERGE_INACTIVE_TARGET', { accountId: target.id });
  }
  for (const a of [source, target]) {
    if (a.isSystem || a.systemTag) {
      throw AppError.conflict('A built-in account can not be merged, or merged into.', 'ACCOUNT_MERGE_SYSTEM', { accountId: a.id });
    }
  }
  await assertNoRefusedRows(tx, tenantId, source.id);
  if (source.isSensitive !== target.isSensitive) {
    throw AppError.conflict('Only two hidden accounts, or two accounts that are not hidden, can be merged.', 'ACCOUNT_MERGE_SENSITIVE');
  }
  // Both ways: a bank or card register only merges with its own kind, and nothing else merges into one
  // (its postings would show up in the register and on the next reconciliation).
  const kind = registerKind(source) ?? registerKind(target);
  if (registerKind(source) !== registerKind(target)) {
    throw new AppError(400, kind === 'bank'
      ? 'A bank account can only be merged with another bank account'
      : 'A credit card account can only be merged with another credit card account', 'ACCOUNT_MERGE_REGISTER');
  }
  if (await isDescendant(tx, tenantId, target.id, source.id)) {
    throw new AppError(400, 'The account kept is a sub-account of the one merged away. Move it out first.', 'ACCOUNT_MERGE_DESCENDANT');
  }
}

/** The transactions the merge rewrites: those owning a row that names the source. */
function affectedTransactions(tenantId: string, sourceId: string): SQL {
  const parts = ACCOUNT_REFS.filter((r) => r.txnColumn).map((r) =>
    sql`SELECT ${id(r.txnColumn!)} FROM ${id(r.table)} WHERE ${scopeOf(r, tenantId)} AND ${id(r.column)} = ${sourceId} AND ${id(r.txnColumn!)} IS NOT NULL`);
  return sql.join(parts, sql` UNION `);
}

async function count(tx: Tx, statement: SQL): Promise<number> {
  const r = await tx.execute(statement);
  return r.rowCount ?? 0;
}

interface RefResult {
  moved: number;
  dropped: number;
  /** Other counts, "<table>.<column>" (or "<table>.skipped") -> n, reported with moved or dropped. */
  more?: Array<{ label: string; kind: 'moved' | 'dropped'; n: number }>;
}

/**
 * The JSON actions: each row naming the source is locked, rewritten in TypeScript (account-merge-json.ts) and
 * written back. Text columns holding JSON are parsed; one that does not parse gets a plain text replace.
 */
async function rewriteRows(
  tx: Tx, ref: AccountRef, tenantId: string, src: string, tgt: string,
  rewrite: (v: unknown) => { value: unknown; changed: boolean; kept?: number },
  opts: { touch?: boolean } = {},
): Promise<{ changed: number; kept: number }> {
  const t = id(ref.table);
  const c = id(ref.column);
  const asText = ref.textJson ? c : sql`${c}::text`;
  const rows = (await tx.execute(sql`SELECT id, ${c} AS v FROM ${t} WHERE ${scopeOf(ref, tenantId)} AND ${c} IS NOT NULL
    AND position(${src} in lower(${asText})) > 0 ORDER BY id FOR UPDATE`)).rows as Array<{ id: string; v: unknown }>;
  const touch = opts.touch ? sql`, updated_at = now()` : sql``;
  let changed = 0;
  let kept = 0;
  for (const row of rows) {
    let next: SQL;
    if (ref.textJson) {
      const text = String(row.v);
      let parsed: unknown;
      let ok = true;
      try { parsed = JSON.parse(text); } catch { ok = false; }
      if (!ok) {
        // Not JSON after all: a uuid names one row of the whole database, so replacing its text is exact.
        next = sql`${text.replace(new RegExp(src, 'gi'), tgt)}`;
      } else {
        const r = rewrite(parsed);
        kept += r.kept ?? 0;
        if (!r.changed) continue;
        next = sql`${JSON.stringify(r.value)}`;
      }
    } else {
      const r = rewrite(row.v);
      kept += r.kept ?? 0;
      if (!r.changed) continue;
      next = sql`${JSON.stringify(r.value)}::jsonb`;
    }
    await tx.execute(sql`UPDATE ${t} SET ${c} = ${next}${touch} WHERE id = ${row.id}`);
    changed++;
  }
  return { changed, kept };
}

const plain = (f: (v: unknown, src: string, tgt: string) => unknown, src: string, tgt: string) => (v: unknown) => {
  const value = f(v, src, tgt);
  return { value, changed: value !== v };
};

async function applyRef(tx: Tx, ref: AccountRef, tenantId: string, src: string, tgt: string, userId?: string): Promise<RefResult> {
  const t = id(ref.table);
  const c = id(ref.column);
  const scope = scopeOf(ref, tenantId);
  const extra = extraOf(ref);
  switch (ref.action) {
    case 'repoint':
      return { moved: await count(tx, sql`UPDATE ${t} SET ${c} = ${tgt} WHERE ${scope} AND ${c} = ${src} ${extra}`), dropped: 0 };
    case 'repoint_unique': {
      const same = (ref.key ?? []).map((k) => sql`AND x.${id(k)} IS NOT DISTINCT FROM s.${id(k)}`);
      const clash = sql`${scopeOf(ref, tenantId, 's')} AND s.${c} = ${src}
        AND EXISTS (SELECT 1 FROM ${t} x WHERE x.${c} = ${tgt} ${ref.scope === 'tenant' ? sql`AND x.tenant_id = s.tenant_id` : sql``} ${sql.join(same, sql` `)})`;
      // Child rows the drop deletes with it (ON DELETE CASCADE), counted for the reply and the audit row.
      const more: RefResult['more'] = [];
      for (const k of ref.cascades ?? []) {
        const r = await tx.execute(sql`SELECT count(*)::int AS n FROM ${id(k.table)} WHERE ${id(k.column)} IN (SELECT s.id FROM ${t} s WHERE ${clash})`);
        const n = Number((r.rows[0] as { n: number }).n);
        if (n > 0) more.push({ label: `${k.table}.${k.column}`, kind: 'dropped', n });
      }
      const dropped = await count(tx, sql`DELETE FROM ${t} s WHERE ${clash}`);
      const moved = await count(tx, sql`UPDATE ${t} SET ${c} = ${tgt} WHERE ${scope} AND ${c} = ${src}`);
      return { moved, dropped, more };
    }
    case 'combine': {
      // Both accounts budgeted in the same budget (and period): the amounts are added, exact decimal(19,4) SQL.
      let combined: number;
      if (ref.table === 'budget_lines') {
        const months = Array.from({ length: 12 }, (_, i) => `month_${i + 1}`);
        const sets = months.map((m) => sql`${id(m)} = COALESCE(t.${id(m)}, 0) + COALESCE(s.${id(m)}, 0)`);
        combined = await count(tx, sql`UPDATE budget_lines t SET ${sql.join(sets, sql`, `)}
          FROM budget_lines s WHERE s.budget_id = t.budget_id AND s.account_id = ${src} AND t.account_id = ${tgt}
            AND ${scopeOf(ref, tenantId, 't')}`);
        await count(tx, sql`DELETE FROM budget_lines s WHERE ${scopeOf(ref, tenantId, 's')} AND s.account_id = ${src}
          AND EXISTS (SELECT 1 FROM budget_lines t WHERE t.budget_id = s.budget_id AND t.account_id = ${tgt})`);
      } else if (ref.table === 'budget_periods') {
        combined = await count(tx, sql`UPDATE budget_periods t SET amount = t.amount + s.amount, note = COALESCE(t.note, s.note), updated_at = now()
          FROM budget_periods s WHERE s.budget_id = t.budget_id AND s.period_index = t.period_index
            AND s.account_id = ${src} AND t.account_id = ${tgt} AND ${scopeOf(ref, tenantId, 't')}`);
        await count(tx, sql`DELETE FROM budget_periods s WHERE ${scopeOf(ref, tenantId, 's')} AND s.account_id = ${src}
          AND EXISTS (SELECT 1 FROM budget_periods t WHERE t.budget_id = s.budget_id AND t.period_index = s.period_index AND t.account_id = ${tgt})`);
      } else {
        throw AppError.internal(`No combine rule for ${ref.table}`);
      }
      const repointed = await count(tx, sql`UPDATE ${t} SET ${c} = ${tgt} WHERE ${scope} AND ${c} = ${src}`);
      return { moved: combined + repointed, dropped: 0 };
    }
    case 'json':
      // Values, keys (the target's entry wins) and id lists (no duplicate target): rewriteJson.
      return { moved: (await rewriteRows(tx, ref, tenantId, src, tgt, plain(rewriteJson, src, tgt))).changed, dropped: 0 };
    case 'check_settings':
      return { moved: (await rewriteRows(tx, ref, tenantId, src, tgt, plain(mergeCheckSettings, src, tgt))).changed, dropped: 0 };
    case 'fs_layout': {
      const r = await rewriteRows(tx, ref, tenantId, src, tgt, (v) => rewriteFsLayout(v, src, tgt), { touch: true });
      return { moved: r.changed, dropped: 0, more: r.kept > 0 ? [{ label: `${ref.table}.skipped`, kind: 'moved', n: r.kept }] : [] };
    }
    case 'json_key':
      // Keyed by account id: the target's own entry wins; otherwise the source's entry moves to the target's key.
      return {
        moved: await count(tx, sql`UPDATE ${t} SET ${c} = CASE WHEN ${c} ? ${tgt}::text THEN ${c} - ${src}::text
            ELSE (${c} - ${src}::text) || jsonb_build_object(${tgt}::text, ${c} -> ${src}::text) END
          WHERE ${scope} AND jsonb_typeof(${c}) = 'object' AND ${c} ? ${src}::text`),
        dropped: 0,
      };
    case 'report_refs': {
      const r = await repointDefinitionRefs(tx, tenantId, 'account', src, tgt, userId);
      // Reports the merge could not rewrite (see repointDefinitionRefs), as the contact merge reports them.
      return { moved: r.updated, dropped: 0, more: r.skipped > 0 ? [{ label: `${ref.table}.skipped`, kind: 'moved', n: r.skipped }] : [] };
    }
    default:
      return { moved: 0, dropped: 0 };
  }
}

/** Both balances from posted journal lines (validateTenantBalances' rule); returns them as exact decimal strings. */
async function recomputeBalances(tx: Tx, tenantId: string, ids: string[]): Promise<Map<string, string>> {
  const r = await tx.execute(sql`
    UPDATE accounts a SET balance = COALESCE((
      SELECT SUM(jl.debit - jl.credit) FROM journal_lines jl JOIN transactions t ON t.id = jl.transaction_id
      WHERE jl.tenant_id = ${tenantId} AND jl.account_id = a.id AND t.status = 'posted'
    ), 0), updated_at = now()
    WHERE a.tenant_id = ${tenantId} AND a.id IN (${sql.join(ids.map((x) => sql`${x}`), sql`, `)})
    RETURNING a.id, a.balance::numeric::text AS balance`);
  return new Map((r.rows as Array<{ id: string; balance: string }>).map((x) => [x.id, x.balance]));
}

/** The budgets holding a line or a cell of the source: locked (id order) before their lines are combined. */
async function lockSourceBudgets(tx: Tx, tenantId: string, src: string): Promise<string[]> {
  const r = await tx.execute(sql`SELECT id FROM budgets WHERE tenant_id = ${tenantId} AND id IN (
      SELECT budget_id FROM budget_lines WHERE account_id = ${src}
      UNION SELECT budget_id FROM budget_periods WHERE account_id = ${src})
    ORDER BY id FOR UPDATE`);
  return (r.rows as Array<{ id: string }>).map((x) => x.id);
}

export async function mergeAccounts(
  tenantId: string, sourceId: string, targetId: string,
  opts: { userId?: string; companyId?: string | null } = {},
): Promise<AccountMergeResult> {
  if (sourceId.toLowerCase() === targetId.toLowerCase()) throw AppError.badRequest('Cannot merge an account with itself');
  // Unknown, hidden (U-33) or another tenant's: 404 before anything is locked.
  for (const a of [sourceId, targetId]) {
    const [row] = await db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, a))).limit(1);
    if (!row || (await isHiddenAccount(row.id))) throw AppError.notFound('Account not found');
  }
  const src = sourceId.toLowerCase();
  const tgt = targetId.toLowerCase();

  // A deadlock with a ledger edit (it locks the transaction, then the accounts; the merge the other way round)
  // runs the whole merge once more before the caller sees 409 RETRY (U-197).
  return transactionWithRetry(async (tx) => {
    const moved: Record<string, number> = {};
    const dropped: Record<string, number> = {};
    // Bulk stamps (stale-all-v1) first (409 STALE), then both rows locked in id order: a posting's balance
    // update on either account waits for this merge.
    await lockItemStamps(tx, 'accounts', [src, tgt], { tenantId });
    const rows = await tx.execute(sql`SELECT id FROM accounts WHERE tenant_id = ${tenantId} AND id IN (${src}, ${tgt}) ORDER BY id FOR NO KEY UPDATE`);
    if (rows.rows.length !== 2) throw AppError.notFound('Account not found');
    const [source] = await tx.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, src)));
    const [target] = await tx.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, tgt)));
    await refuseOrThrow(tx, tenantId, source!, target!, opts.companyId);
    // Idempotency-Key (U-18): claimed in the merge's own transaction.
    await claimAndRecord(tx, 'account', tgt);

    const before = await tx.execute(sql`SELECT id, balance::numeric::text AS balance FROM accounts WHERE tenant_id = ${tenantId} AND id IN (${src}, ${tgt})`);
    const balancesBefore = new Map((before.rows as Array<{ id: string; balance: string }>).map((x) => [x.id, x.balance]));

    const affected: MergeAffected = await guardMergeTransactions(tx, tenantId, affectedTransactions(tenantId, src),
      { kind: 'account_merge', sourceId: src, targetId: tgt, userId: opts.userId });

    // Budgets (U-203): an open budget grid saves with the version it read, so combined lines bump the version
    // and a grid read before the merge gets 409 STALE_VERSION instead of writing the old cells back.
    const budgetIds = await lockSourceBudgets(tx, tenantId, src);

    for (const ref of activeRefs()) {
      if (ref.action === 'refuse') continue;
      const r = await applyRef(tx, ref, tenantId, src, tgt, opts.userId);
      const label = `${ref.table}.${ref.column}`;
      if (r.moved > 0) moved[label] = (moved[label] ?? 0) + r.moved;
      if (r.dropped > 0) dropped[label] = (dropped[label] ?? 0) + r.dropped;
      for (const m of r.more ?? []) {
        const into = m.kind === 'moved' ? moved : dropped;
        into[m.label] = (into[m.label] ?? 0) + m.n;
      }
    }
    if (budgetIds.length > 0) {
      await tx.execute(sql`UPDATE budgets SET version = version + 1, updated_at = now()
        WHERE tenant_id = ${tenantId} AND id IN (${sql.join(budgetIds.map((b) => sql`${b}`), sql`, `)})`);
    }

    const balancesAfter = await recomputeBalances(tx, tenantId, [src, tgt]);
    const left = await tx.execute(sql`SELECT count(*)::int AS n FROM journal_lines WHERE tenant_id = ${tenantId} AND account_id = ${src}`);
    const zero = /^-?0(\.0*)?$/;
    if (Number((left.rows[0] as { n: number }).n) !== 0 || !zero.test(balancesAfter.get(src) ?? '')) {
      // A line saved to the source while the merge ran (a draft or an entry that nets to zero on it never
      // waits for the account row): roll back; merging again moves it too.
      throw AppError.conflict('Someone saved a transaction to this account while it was being merged. Nothing was changed; try again.', 'RETRY');
    }

    // account-merge-guard-v1 (U-356): the source names the account it was merged into, so a late posting or
    // reference to it is refused (409 ACCOUNT_MERGED) and it can not be made active again. A source merged
    // before (an inactive one swept again) takes the new target.
    await tx.update(accounts).set({ isActive: false, mergedIntoId: tgt, updatedAt: new Date() })
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, src)));
    const [kept] = await tx.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, tgt)));

    const expected = (await tx.execute(sql`SELECT (${balancesBefore.get(src) ?? '0'}::numeric + ${balancesBefore.get(tgt) ?? '0'}::numeric)::text AS v`)).rows[0] as { v: string };
    await auditLog(tenantId, 'update', 'account', src, source, {
      merged_into: tgt,
      moved,
      dropped,
      balances: {
        sourceBefore: balancesBefore.get(src), targetBefore: balancesBefore.get(tgt),
        sourceAfter: balancesAfter.get(src), targetAfter: balancesAfter.get(tgt),
        // What the target would hold if both stored balances were right; a difference is a repaired drift.
        targetExpected: expected.v,
      },
      transactions: affected.transactions,
      closedPeriodOverride: affected.closedPeriodOverride,
    }, opts.userId, tx);

    return {
      account: kept!,
      moved,
      dropped,
      transactions: affected.transactions.count,
      closedPeriodOverride: affected.closedPeriodOverride !== null,
    };
  }, { label: 'account_merge' });
}
