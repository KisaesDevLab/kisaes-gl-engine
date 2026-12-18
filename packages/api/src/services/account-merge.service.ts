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
//   5. The source is made inactive (name and number unchanged) and one audit
//      row records the before image, what moved, the transaction ids and any
//      closed-period override.
// Journal lines move as they are: a transaction with lines on both accounts
// keeps them as separate lines, so no amount is changed or re-derived.

import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db, type Tx } from '../db/index.js';
import { accounts } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { lockItemStamps } from './stale-context.js';
import { assertAccountNotInventory } from './inventory.service.js';
import { isBankDetailType } from './bank-account-types.js';
import { isHiddenAccount } from './visibility.js';
import { guardMergeTransactions, type MergeAffected } from './merge-lock.service.js';
import { repointDefinitionRefs } from './report-definition-refs.js';
import { ACCOUNT_REFS, activeRefs, type AccountRef } from './account-merge-refs.js';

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
  if ((source.companyId ?? null) !== (target.companyId ?? null)) {
    throw new AppError(400, 'Both accounts must belong to the same company (or both be shared)', 'ACCOUNT_MERGE_COMPANY');
  }
  if (source.accountType !== target.accountType) throw AppError.badRequest('Cannot merge accounts of different types');
  // Inventory accounts (U-156, S12): 409 ACCOUNT_IN_USE, first (the inventory asset account is also built in).
  await assertAccountNotInventory(tx, tenantId, [source.id]);
  // An inventory asset account takes only inventory postings (INVENTORY_ACCOUNT_DIRECT): no merged lines either.
  if (target.accountType === 'asset') await assertAccountNotInventory(tx, tenantId, [target.id]);
  for (const a of [source, target]) {
    if (a.isSystem || a.systemTag) {
      throw AppError.conflict('A built-in account can not be merged, or merged into.', 'ACCOUNT_MERGE_SYSTEM', { accountId: a.id });
    }
  }
  await assertNoRefusedRows(tx, tenantId, source.id);
  if (source.isSensitive !== target.isSensitive) {
    throw AppError.conflict('Only two hidden accounts, or two accounts that are not hidden, can be merged.', 'ACCOUNT_MERGE_SENSITIVE');
  }
  const kind = registerKind(source);
  if (kind !== null && registerKind(target) !== kind) {
    throw new AppError(400, kind === 'bank'
      ? 'A bank account can only be merged into another bank account'
      : 'A credit card account can only be merged into another credit card account', 'ACCOUNT_MERGE_REGISTER');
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

async function applyRef(tx: Tx, ref: AccountRef, tenantId: string, src: string, tgt: string, userId?: string): Promise<{ moved: number; dropped: number }> {
  const t = id(ref.table);
  const c = id(ref.column);
  const scope = scopeOf(ref, tenantId);
  const extra = extraOf(ref);
  switch (ref.action) {
    case 'repoint':
      return { moved: await count(tx, sql`UPDATE ${t} SET ${c} = ${tgt} WHERE ${scope} AND ${c} = ${src} ${extra}`), dropped: 0 };
    case 'repoint_unique': {
      const same = (ref.key ?? []).map((k) => sql`AND x.${id(k)} IS NOT DISTINCT FROM s.${id(k)}`);
      const dropped = await count(tx, sql`DELETE FROM ${t} s WHERE ${scopeOf(ref, tenantId, 's')} AND s.${c} = ${src}
        AND EXISTS (SELECT 1 FROM ${t} x WHERE x.${c} = ${tgt} ${ref.scope === 'tenant' ? sql`AND x.tenant_id = s.tenant_id` : sql``} ${sql.join(same, sql` `)})`);
      const moved = await count(tx, sql`UPDATE ${t} SET ${c} = ${tgt} WHERE ${scope} AND ${c} = ${src}`);
      return { moved, dropped };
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
    case 'json': {
      // A uuid names one row of the whole database, so replacing its text (any case) is exact.
      const asText = ref.textJson ? c : sql`${c}::text`;
      const back = ref.textJson ? sql`` : sql`::jsonb`;
      return {
        moved: await count(tx, sql`UPDATE ${t} SET ${c} = regexp_replace(${asText}, ${src}, ${tgt}, 'gi')${back}
          WHERE ${scope} AND ${c} IS NOT NULL AND position(${src} in lower(${asText})) > 0`),
        dropped: 0,
      };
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
      return { moved: r.updated, dropped: 0 };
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
  const moved: Record<string, number> = {};
  const dropped: Record<string, number> = {};
  let affected: MergeAffected = { transactions: { count: 0, ids: [], truncated: false }, closedPeriodOverride: null };
  let kept: AccountRow | undefined;

  await db.transaction(async (tx) => {
    // Bulk stamps (stale-all-v1) first (409 STALE), then both rows locked in id order: a posting's balance
    // update on either account waits for this merge.
    await lockItemStamps(tx, 'accounts', [src, tgt], { tenantId });
    const rows = await tx.execute(sql`SELECT id FROM accounts WHERE tenant_id = ${tenantId} AND id IN (${src}, ${tgt}) ORDER BY id FOR NO KEY UPDATE`);
    if (rows.rows.length !== 2) throw AppError.notFound('Account not found');
    const [source] = await tx.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, src)));
    const [target] = await tx.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, tgt)));
    await refuseOrThrow(tx, tenantId, source!, target!, opts.companyId);

    const before = await tx.execute(sql`SELECT id, balance::numeric::text AS balance FROM accounts WHERE tenant_id = ${tenantId} AND id IN (${src}, ${tgt})`);
    const balancesBefore = new Map((before.rows as Array<{ id: string; balance: string }>).map((x) => [x.id, x.balance]));

    affected = await guardMergeTransactions(tx, tenantId, affectedTransactions(tenantId, src),
      { kind: 'account_merge', sourceId: src, targetId: tgt, userId: opts.userId });

    for (const ref of activeRefs()) {
      if (ref.action === 'refuse') continue;
      const r = await applyRef(tx, ref, tenantId, src, tgt, opts.userId);
      const label = `${ref.table}.${ref.column}`;
      if (r.moved > 0) moved[label] = (moved[label] ?? 0) + r.moved;
      if (r.dropped > 0) dropped[label] = (dropped[label] ?? 0) + r.dropped;
    }

    const balancesAfter = await recomputeBalances(tx, tenantId, [src, tgt]);
    const left = await tx.execute(sql`SELECT count(*)::int AS n FROM journal_lines WHERE tenant_id = ${tenantId} AND account_id = ${src}`);
    const zero = /^-?0(\.0*)?$/;
    if (Number((left.rows[0] as { n: number }).n) !== 0 || !zero.test(balancesAfter.get(src) ?? '')) {
      throw AppError.internal('Account merge left lines or a balance on the merged account');
    }

    await tx.update(accounts).set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, src)));
    [kept] = await tx.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, tgt)));

    await auditLog(tenantId, 'update', 'account', src, source, {
      merged_into: tgt,
      moved,
      dropped,
      balances: {
        sourceBefore: balancesBefore.get(src), targetBefore: balancesBefore.get(tgt),
        sourceAfter: balancesAfter.get(src), targetAfter: balancesAfter.get(tgt),
      },
      transactions: affected.transactions,
      closedPeriodOverride: affected.closedPeriodOverride,
    }, opts.userId, tx);
  });

  return {
    account: kept!,
    moved,
    dropped,
    transactions: affected.transactions.count,
    closedPeriodOverride: affected.closedPeriodOverride !== null,
  };
}
