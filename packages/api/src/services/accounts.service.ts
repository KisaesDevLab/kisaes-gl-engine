// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { takeExpectedStamp, staleCondition, staleConflict, assertCurrentStamp, lockItemStamps } from './stale-context.js';
import { rotateFeedEpochInTx } from './change-feed.service.js';
import { eq, and, ilike, sql, count, inArray, asc, desc, type SQL } from 'drizzle-orm';
import type { CreateAccountInput, UpdateAccountInput, AccountFilters, BulkUpdateAccountsInput, ImportAccountRow } from '@kis-books/shared';
import { COA_TEMPLATES, standardTagsForTemplate } from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { claimIdempotency, recordIdempotentEntity } from './idempotency.service.js';
import * as coaTemplatesService from './coa-templates.service.js';
import { toCsvRow } from './export.service.js';
import { escapeLike } from '../utils/sql-like.js';
import { assertAccountNotInventory } from './inventory.service.js';
import { mergeAccounts } from './account-merge.service.js';
import { isBankDetailType } from './bank-account-types.js';
import { hiddenAccountIds, isHiddenAccount, visibleAccount } from './visibility.js';
import { accountMergedError, assertAccountsNotMerged } from './account-merged-guard.js';

/**
 * `companyId` (company-scope-v2, an AI connection's company): only that
 * company's accounts and the shared ones (no company). People list the whole
 * chart (none passed).
 */
export async function list(tenantId: string, filters: AccountFilters, companyId?: string | null) {
  const conditions = [eq(accounts.tenantId, tenantId)];
  if (companyId) conditions.push(sql`(${accounts.companyId} IS NULL OR ${accounts.companyId} = ${companyId})`);
  // Sensitive accounts (U-33): left out for a viewer without the right.
  const hidden = visibleAccount(await hiddenAccountIds(), accounts.id);
  if (hidden) conditions.push(hidden);

  if (Array.isArray(filters.accountType)) {
    if (filters.accountType.length > 0) conditions.push(inArray(accounts.accountType, filters.accountType));
  } else if (filters.accountType) {
    conditions.push(eq(accounts.accountType, filters.accountType));
  }
  if (filters.isActive !== undefined) {
    conditions.push(eq(accounts.isActive, filters.isActive));
  }
  if (filters.search) {
    conditions.push(
      sql`(${accounts.name} ILIKE ${'%' + escapeLike(filters.search) + '%'} OR ${accounts.accountNumber} ILIKE ${'%' + escapeLike(filters.search) + '%'})`,
    );
  }

  const where = and(...conditions);

  // Whitelisted column sort; number + name + id keep pages deterministic.
  const dir = filters.sortDir === 'asc' ? asc : desc;
  const nulls = filters.sortDir === 'asc' ? sql`ASC NULLS LAST` : sql`DESC NULLS LAST`;
  const orderBy: SQL[] = (() => {
    switch (filters.sortBy) {
      case 'number': return [sql`${accounts.accountNumber} ${nulls}`];
      case 'name': return [dir(accounts.name)];
      case 'type': return [dir(accounts.accountType)];
      case 'detailType': return [sql`${accounts.detailType} ${nulls}`];
      case 'balance': return [sql`CAST(${accounts.balance} AS DECIMAL) ${nulls}`];
      case 'status': return [dir(accounts.isActive)];
      default: return [];
    }
  })();

  const [data, total] = await Promise.all([
    db
      .select()
      .from(accounts)
      .where(where)
      .orderBy(...orderBy, asc(accounts.accountNumber), asc(accounts.name), asc(accounts.id))
      .limit(filters.limit ?? 100)
      .offset(filters.offset ?? 0),
    db
      .select({ count: count() })
      .from(accounts)
      .where(where),
  ]);

  return { data, total: total[0]?.count ?? 0 };
}

export async function getById(tenantId: string, id: string, companyId?: string | null) {
  const account = await db.query.accounts.findFirst({
    where: and(eq(accounts.tenantId, tenantId), eq(accounts.id, id)),
  });
  // A hidden account (U-33) is not found, with no existence hint; with `companyId` (company-scope-v2) so is another company's.
  if (!account || (await isHiddenAccount(account.id)) || (companyId && account.companyId && account.companyId !== companyId)) {
    throw AppError.notFound('Account not found');
  }
  return account;
}

/**
 * The writes by id keep to the request's company (security PR after A11):
 * an account stamped with another company of the tenant is 404, checked
 * before any stamp so a stale stamp tells nothing either. An account with no
 * company is shared and allowed; no `companyId` skips the check.
 */
async function assertAccountInCompany(tenantId: string, id: string, companyId?: string) {
  if (!companyId) return;
  const [row] = await db.select({ companyId: accounts.companyId }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, id))).limit(1);
  if (row?.companyId && row.companyId !== companyId) throw AppError.notFound('Account not found');
}

export async function create(tenantId: string, input: CreateAccountInput, userId?: string) {
  // Check unique account number
  if (input.accountNumber) {
    const existing = await db.query.accounts.findFirst({
      where: and(
        eq(accounts.tenantId, tenantId),
        eq(accounts.accountNumber, input.accountNumber),
      ),
    });
    if (existing) {
      throw AppError.conflict(`Account number ${input.accountNumber} already exists`, 'ACCOUNT_NUMBER_EXISTS');
    }
  }

  // A merged account is no parent (account-merge-guard-v1, U-356): 409 ACCOUNT_MERGED.
  if (input.parentId) await assertAccountsNotMerged(db, tenantId, [input.parentId]);

  // Sensitive accounts (U-33, review S4): no bank, card or built-in account under a sensitive ancestor.
  await assertSensitivePlacement(tenantId, null, input.parentId ?? null, {
    accountType: input.accountType, detailType: input.detailType ?? null, systemTag: (input as { systemTag?: string | null }).systemTag ?? null,
  });

  // The insert, its audit row and an Idempotency-Key (U-18) commit together.
  return await db.transaction(async (tx) => {
    await claimIdempotency(tx);
    const [account] = await tx.insert(accounts).values({
      tenantId,
      ...input,
      // Marked only through setSensitive (U-33); never on create.
      isSensitive: false,
    }).returning();

    if (!account) {
      throw AppError.internal('Failed to create account');
    }
    await recordIdempotentEntity(tx, 'account', account.id);

    await auditLog(tenantId, 'create', 'account', account.id, null, account, userId, tx);
    return account;
  });
}

export async function update(tenantId: string, id: string, input: UpdateAccountInput, userId?: string, companyId?: string) {
  await assertAccountInCompany(tenantId, id, companyId);
  const expectedStamp = takeExpectedStamp('accounts', id);
  if (expectedStamp !== undefined) await assertCurrentStamp('accounts', id, expectedStamp, 'This account', tenantId); // U-291
  const existing = await getById(tenantId, id);

  // Scrub fields that are never legitimately set by a caller. Previously
  // the spread-into-update below would let a client payload set
  // `isSystem: false` on a system account (neutralizing its protection and
  // unlocking deactivate), or write a `balance` directly, bypassing the
  // ledger. Keep the defense here even though the Zod schema should already
  // reject them, because schemas drift and this cost is one line.
  const sanitized: Record<string, unknown> = { ...(input as unknown as Record<string, unknown>) };
  delete sanitized['isSystem'];
  delete sanitized['is_system'];
  delete sanitized['balance'];
  delete sanitized['tenantId'];
  delete sanitized['companyId'];
  // The sensitive flag (U-33) changes only through setSensitive (Admin).
  delete sanitized['isSensitive'];
  delete sanitized['is_sensitive'];
  // The standard tag comes only from the starter chart, and it describes an
  // account of one type: a type change drops it (migration 0311).
  delete sanitized['standardTag'];
  delete sanitized['standard_tag'];
  // Merged accounts (account-merge-guard-v1, U-356): only the merge sets merged_into_id.
  delete sanitized['mergedIntoId'];
  delete sanitized['merged_into_id'];
  // A merged account stays inactive: making it active again is 409 ACCOUNT_MERGED (naming the kept account), and
  // so is moving an account under a merged one. Other edits of a merged account (its name, number) are allowed.
  if (input.isActive === true && existing.mergedIntoId) {
    const [into] = await db.select({ accountNumber: accounts.accountNumber, name: accounts.name }).from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, existing.mergedIntoId))).limit(1);
    throw await accountMergedError({ accountId: id, mergedInto: { id: existing.mergedIntoId, accountNumber: into?.accountNumber ?? null, name: into?.name ?? null } });
  }
  if (input.parentId) await assertAccountsNotMerged(db, tenantId, [input.parentId]);
  if (input.accountType && input.accountType !== existing.accountType) sanitized['standardTag'] = null;

  // Inventory accounts stay active and keep their type (U-156, S12): 409 ACCOUNT_IN_USE.
  if (input.isActive === false || (input.accountType && input.accountType !== existing.accountType)) {
    await assertAccountNotInventory(db, tenantId, [id]);
  }

  // Block type change on system accounts
  if (existing.isSystem && input.accountType && input.accountType !== existing.accountType) {
    throw AppError.badRequest('Cannot change the type of a system account');
  }

  // Card last 4 (U-92): only on a credit card account. An edit that moves
  // the account off detail type credit_card clears it.
  const nextDetailType = input.detailType !== undefined ? input.detailType : existing.detailType;
  if (input.cardLast4 && nextDetailType !== 'credit_card') {
    throw AppError.badRequest('Only a credit card account can have card digits', 'VALIDATION_ERROR', { path: 'cardLast4' });
  }
  if (nextDetailType !== 'credit_card' && existing.cardLast4) sanitized['cardLast4'] = null;

  // Check unique account number if changing
  if (input.accountNumber && input.accountNumber !== existing.accountNumber) {
    const duplicate = await db.query.accounts.findFirst({
      where: and(
        eq(accounts.tenantId, tenantId),
        eq(accounts.accountNumber, input.accountNumber),
      ),
    });
    if (duplicate) {
      throw AppError.conflict(`Account number ${input.accountNumber} already exists`, 'ACCOUNT_NUMBER_EXISTS');
    }
  }

  // Sensitive accounts (U-33, review S4): a move or a type change may not put a bank, card or built-in account under
  // a sensitive ancestor (or keep one marked).
  const parentChanged = input.parentId !== undefined && (input.parentId ?? null) !== (existing.parentId ?? null);
  if (parentChanged || input.accountType !== undefined || input.detailType !== undefined) {
    await assertSensitivePlacement(tenantId, parentChanged ? id : null,
      input.parentId !== undefined ? input.parentId ?? null : existing.parentId ?? null,
      { accountType: input.accountType ?? existing.accountType, detailType: nextDetailType ?? null, systemTag: existing.systemTag ?? null },
      existing.isSensitive === true);
  }

  // A re-parent can move sub-accounts into or out of a sensitive branch: the
  // desktop change feed rotates its epoch in the same transaction (P33 review M5).
  const [updated] = await db.transaction(async (tx) => {
    const rows = await tx
      .update(accounts)
      .set({ ...sanitized, updatedAt: new Date() })
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, id), staleCondition(accounts.updatedAt, expectedStamp)))
      .returning();
    if (rows.length > 0 && parentChanged) await rotateFeedEpochInTx(tx, tenantId);
    if (rows[0]) {
      // U-300: the edit, its audit row and the MCP step commit together.
      await claimIdempotency(tx);
      await recordIdempotentEntity(tx, 'account', id);
      await auditLog(tenantId, 'update', 'account', id, existing, rows[0], userId, tx);
    }
    return rows;
  });

  if (!updated && expectedStamp !== undefined) throw staleConflict(null, 'This account');
  if (!updated) {
    throw AppError.internal('Failed to update account');
  }

  return updated;
}

/**
 * Bulk inline edit from the COA Bulk Edit table. Applies the same
 * protections as the single-account update() (system accounts keep their
 * type; isSystem/balance are not editable — the schema only admits
 * number/name/type/detail), plus batch-level uniqueness checks on
 * account numbers.
 *
 * Number swaps (A↔B) are supported: inside the transaction, all edited
 * rows whose number changes are first set to NULL, then the new numbers
 * are applied — otherwise the (tenant_id, account_number) unique index
 * rejects the first UPDATE of a swap before the second frees the value.
 * Audit rows are written with the tx executor so they commit atomically
 * with the change (or roll back with it).
 */
export async function bulkUpdate(tenantId: string, input: BulkUpdateAccountsInput, userId?: string) {
  const { updates: requested } = input;

  // Reject duplicate targets — two edits to the same account would make
  // the result order-dependent.
  const ids = requested.map((u) => u.id);
  if (new Set(ids).size !== ids.length) {
    throw AppError.badRequest('Duplicate account ids in bulk update');
  }

  const hidden = await hiddenAccountIds();
  // One database transaction from the first read: bulk stamps (stale-all-v1)
  // are compared under the row locks, so an edit that committed after the
  // caller read is skipped, never overwritten (P33 review S4).
  return db.transaction(async (tx) => {
  const existing = await tx.select().from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), inArray(accounts.id, ids), visibleAccount(hidden, accounts.id)));
  const byId = new Map(existing.map((a) => [a.id, a]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw AppError.notFound(`Account(s) not found: ${missing.join(', ')}`);
  }
  const stale = await lockItemStamps(tx, 'accounts', ids, { tenantId });
  // A record whose stamp still matches under the lock is as the first read saw it.
  const updates = requested.filter((u) => !stale.has(u.id.toLowerCase()));

  // Per-account guards + compute each account's FINAL number for the
  // uniqueness checks below (undefined = unchanged).
  const finalNumbers = new Map<string, string | null>();
  for (const u of updates) {
    const acct = byId.get(u.id)!;
    if (acct.isSystem && u.accountType && u.accountType !== acct.accountType) {
      throw AppError.badRequest(`Cannot change the type of system account "${acct.name}"`);
    }
    if (u.accountType && u.accountType !== acct.accountType) await assertAccountNotInventory(tx, tenantId, [u.id]);
    const finalNumber = u.accountNumber !== undefined ? (u.accountNumber || null) : acct.accountNumber;
    finalNumbers.set(u.id, finalNumber);
  }

  // Uniqueness within the batch…
  const seen = new Map<string, string>();
  for (const [id, num] of finalNumbers) {
    if (!num) continue;
    const holder = seen.get(num);
    if (holder) {
      throw AppError.conflict(`Account number ${num} assigned to more than one account in this edit`, 'ACCOUNT_NUMBER_EXISTS');
    }
    seen.set(num, id);
  }
  // …and against tenant accounts NOT edited here (a skipped stale account keeps its number).
  const editing = new Set(updates.map((u) => u.id));
  const claimed = [...seen.keys()];
  if (claimed.length > 0) {
    const outside = await tx.select({ id: accounts.id, accountNumber: accounts.accountNumber })
      .from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), inArray(accounts.accountNumber, claimed)));
    for (const o of outside) {
      if (!editing.has(o.id)) {
        throw AppError.conflict(`Account number ${o.accountNumber} already exists`, 'ACCOUNT_NUMBER_EXISTS');
      }
    }
  }

  {
    // Phase 1: free the numbers of every edited row whose number changes,
    // so renumber shuffles/swaps can't trip the unique index mid-flight.
    const renumbered = updates.filter((u) => {
      const acct = byId.get(u.id)!;
      return u.accountNumber !== undefined && (u.accountNumber || null) !== acct.accountNumber;
    });
    if (renumbered.length > 0) {
      await tx.update(accounts)
        .set({ accountNumber: null })
        .where(and(eq(accounts.tenantId, tenantId), inArray(accounts.id, renumbered.map((u) => u.id))));
    }

    // Phase 2: apply each edit and audit it atomically.
    const results = [];
    for (const u of updates) {
      const before = byId.get(u.id)!;
      const [after] = await tx.update(accounts)
        .set({
          ...(u.name !== undefined ? { name: u.name } : {}),
          ...(u.accountType !== undefined ? { accountType: u.accountType } : {}),
          // A standard tag (migration 0311) describes an account of one type.
          ...(u.accountType !== undefined && u.accountType !== before.accountType ? { standardTag: null } : {}),
          ...(u.detailType !== undefined ? { detailType: u.detailType || null } : {}),
          // Card last 4 (U-92) belongs to credit card accounts only.
          ...(u.detailType !== undefined && u.detailType !== 'credit_card' && before.cardLast4 ? { cardLast4: null } : {}),
          ...(u.accountNumber !== undefined ? { accountNumber: u.accountNumber || null } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, u.id)))
        .returning();
      if (!after) throw AppError.internal(`Failed to update account ${u.id}`);
      await auditLog(tenantId, 'update', 'account', u.id, before, after, userId, tx);
      results.push(after);
    }
    return results;
  }
  });
}

export async function deactivate(tenantId: string, id: string, userId?: string, companyId?: string) {
  await assertAccountInCompany(tenantId, id, companyId);
  const expectedStamp = takeExpectedStamp('accounts', id);
  if (expectedStamp !== undefined) await assertCurrentStamp('accounts', id, expectedStamp, 'This account', tenantId); // U-291
  const existing = await getById(tenantId, id);
  // Inventory accounts (U-156, S12): 409 ACCOUNT_IN_USE.
  await assertAccountNotInventory(db, tenantId, [id]);

  if (existing.isSystem) {
    throw AppError.badRequest('Cannot deactivate a system account');
  }

  if (existing.balance && parseFloat(existing.balance) !== 0) {
    throw AppError.badRequest('Cannot deactivate an account with a non-zero balance');
  }

  const [updated] = await db
    .update(accounts)
    .set({ isActive: false, updatedAt: new Date() })
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, id), staleCondition(accounts.updatedAt, expectedStamp)))
    .returning();
  if (!updated && expectedStamp !== undefined) throw staleConflict(null, 'This account');

  await auditLog(tenantId, 'update', 'account', id, existing, updated, userId);
  return updated;
}

/**
 * Resolve a chart-of-accounts template the same way `seedFromTemplate` does
 * and throw if it does not exist. First-run setup calls this BEFORE writing
 * any tenant/user row so an unknown `businessType` can never leave a
 * half-provisioned installation behind.
 */
export async function assertTemplateExists(templateName: string): Promise<void> {
  const template =
    (await coaTemplatesService.getAccountsForSeed(templateName)) ??
    COA_TEMPLATES[templateName] ??
    (templateName === 'default' ? COA_TEMPLATES['default'] : undefined);
  if (!template) {
    throw AppError.badRequest(`Unknown chart-of-accounts template: ${templateName}`);
  }
}

export async function seedFromTemplate(
  tenantId: string,
  templateName: string = 'default',
  companyId?: string,
  options: { systemOnly?: boolean } = {},
) {
  // DB-first: super admins can edit templates at runtime via /admin/coa-templates,
  // and those edits live in the coa_templates table. Fall back to the static
  // BUSINESS_TEMPLATES constant for legacy aliases (`default`/`service`/etc.)
  // and for the brief window before bootstrapBuiltins has populated the table.
  let template = await coaTemplatesService.getAccountsForSeed(templateName);
  if (!template) {
    const fallback = COA_TEMPLATES[templateName] || COA_TEMPLATES['default'];
    template = fallback ?? null;
  }
  if (!template) {
    throw AppError.badRequest(`Unknown template: ${templateName}`);
  }

  // `systemOnly` seeds just the required accounts (A/R, A/P, Payments
  // Clearing, Sales Tax Payable, Opening Balances, Retained Earnings,
  // Cash, …) — the ones services look up by systemTag — and skips the
  // rest of the business-type template. Used when a tenant is created
  // with "don't create the full chart of accounts".
  const source = options.systemOnly ? template.filter((t) => t.isSystem) : template;

  // Skip any template row whose account number already exists for this
  // tenant. On a fresh tenant this is a no-op (nothing exists yet); after a
  // COA delete+reapply it skips the preserved system accounts so we neither
  // collide on the (tenant_id, account_number) unique index nor create a
  // duplicate "Payments Clearing" / A/R / A/P. Account numbers are unique
  // per tenant regardless of company, so the check is tenant-scoped.
  const existingRows = await db
    .select({ accountNumber: accounts.accountNumber })
    .from(accounts)
    .where(eq(accounts.tenantId, tenantId));
  const existingNumbers = new Set(
    existingRows.map((r) => r.accountNumber).filter((n): n is string => !!n),
  );

  // Standard tags by name and type, at most one account per tag (migration 0311).
  const standardTags = standardTagsForTemplate(source);
  const values = source
    .map((t, i) => ({ t, standardTag: standardTags[i] ?? null }))
    // Rows without an account number can't collide (NULLs are distinct in a
    // Postgres unique index), so they always seed.
    .filter(({ t }) => !t.accountNumber || !existingNumbers.has(t.accountNumber))
    .map(({ t, standardTag }) => ({
      tenantId,
      companyId: companyId || null,
      accountNumber: t.accountNumber,
      name: t.name,
      accountType: t.accountType,
      detailType: t.detailType,
      isSystem: t.isSystem,
      systemTag: t.systemTag,
      standardTag,
    }));

  if (values.length === 0) return;

  // Wrap in a db.transaction so a partial failure (e.g., a unique
  // constraint collision on (tenant_id, account_number) caused by a
  // re-seed of an already-seeded tenant) rolls back cleanly instead of
  // leaving the tenant with a half-populated chart of accounts.
  await db.transaction(async (tx) => {
    await tx.insert(accounts).values(values);
  });
}

export interface AccountImportSkip {
  row: number;
  accountNumber: string | null;
  name: string;
  reason: string;
}

export interface AccountImportResult {
  imported: number;
  updated: number;
  skipped: AccountImportSkip[];
  accounts: Array<typeof accounts.$inferSelect>;
}

/**
 * Bulk-import rows parsed from a chart-of-accounts CSV.
 *
 * Account numbers are unique per tenant (idx_accounts_tenant_number), and a
 * file exported from one client almost always collides with the seeded
 * accounts of another (10100 Cash, 20200 Credit Cards Payable, …). This used
 * to insert blind, so the first collision surfaced as a 500 and left whatever
 * had already been inserted behind. Collisions are now reported per row —
 * skipped by default, overwritten when the operator passes `updateExisting` —
 * and the whole file commits or rolls back as one transaction.
 *
 * Rows without an account number are always inserted; nothing makes them
 * unique, so de-duplicating them is the operator's call (same rule as the
 * Imports module's CoA commit).
 */
export async function importFromCsv(
  tenantId: string,
  input: { accounts: ImportAccountRow[]; updateExisting?: boolean },
  userId?: string,
): Promise<AccountImportResult> {
  const rows = input.accounts;
  const updateExisting = input.updateExisting ?? false;

  const numbers = [...new Set(
    rows.map((r) => r.accountNumber?.trim()).filter((n): n is string => !!n),
  )];
  const existing = numbers.length
    ? await db
        .select({ id: accounts.id, accountNumber: accounts.accountNumber, isSystem: accounts.isSystem, accountType: accounts.accountType })
        .from(accounts)
        // A hidden account (U-33) is never overwritten: its number reports
        // as taken (the insert below conflicts and skips).
        .where(and(eq(accounts.tenantId, tenantId), inArray(accounts.accountNumber, numbers), visibleAccount(await hiddenAccountIds(), accounts.id)))
    : [];
  const existingByNumber = new Map(existing.map((a) => [a.accountNumber as string, a]));

  const created: Array<typeof accounts.$inferSelect> = [];
  const skipped: AccountImportSkip[] = [];
  const seenInFile = new Set<string>();
  let updated = 0;

  await db.transaction(async (tx) => {
    for (const [i, row] of rows.entries()) {
      const rowNumber = i + 1;
      const accountNumber = row.accountNumber?.trim() || null;
      const name = row.name.trim();
      const detailType = row.detailType?.trim() || null;
      // accounts-import-description-v1: undefined = not sent (keep on update).
      const description = row.description === undefined ? undefined : (row.description?.trim() || null);

      if (accountNumber && seenInFile.has(accountNumber)) {
        skipped.push({ row: rowNumber, accountNumber, name, reason: 'Duplicate account number within the file' });
        continue;
      }
      if (accountNumber) seenInFile.add(accountNumber);

      const match = accountNumber ? existingByNumber.get(accountNumber) : undefined;
      if (match) {
        if (!updateExisting) {
          skipped.push({ row: rowNumber, accountNumber, name, reason: `Account number ${accountNumber} already exists` });
          continue;
        }
        if (match.isSystem) {
          skipped.push({ row: rowNumber, accountNumber, name, reason: `Account number ${accountNumber} is a system account and cannot be overwritten` });
          continue;
        }
        await tx
          .update(accounts)
          .set({ name, accountType: row.accountType, detailType, ...(description !== undefined ? { description } : {}), updatedAt: new Date(),
            ...(row.accountType !== match.accountType ? { standardTag: null } : {}) })
          .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, match.id)));
        updated++;
        continue;
      }

      // onConflictDoNothing covers a number created between the lookup above
      // and this insert — a race reports as a skip, never a 500.
      const [account] = await tx
        .insert(accounts)
        .values({ tenantId, name, accountNumber, accountType: row.accountType, detailType, description: description ?? null })
        .onConflictDoNothing()
        .returning();

      if (account) {
        created.push(account);
      } else {
        skipped.push({ row: rowNumber, accountNumber, name, reason: `Account number ${accountNumber} already exists` });
      }
    }
  });

  if (userId) {
    await auditLog(tenantId, 'create', 'account', null, null, {
      imported: created.length,
      updated,
      skipped: skipped.length,
    }, userId);
  }

  return { imported: created.length, updated, skipped, accounts: created };
}

/**
 * Built-in accounts that can never be marked sensitive (U-33, Q-P29d): every
 * bank feed, reconcile, open-item and sales-tax surface reads them, so hiding
 * them would hide (or break) those screens rather than one account.
 */
export const SENSITIVE_REFUSED_SYSTEM_TAGS: readonly string[] = [
  'accounts_receivable', 'accounts_payable', 'undeposited_funds', 'payments_clearing', 'retained_earnings',
  'opening_balances', 'sales_tax_payable', 'customer_deposits', 'unapplied_receipts', 'inventory_asset', 'suspense',
];

/**
 * Sensitive accounts (U-33, review S4): 422 SENSITIVE_NOT_ALLOWED when an
 * account of a refused kind (bank, credit card, named built-in) would sit
 * under a sensitive ancestor (`parentId` or any account above it) or is
 * itself marked (`selfSensitive`); with `movingId` (a re-parent) also when
 * any of its sub-accounts is of a refused kind. No query without a parent.
 */
export async function assertSensitivePlacement(
  tenantId: string, movingId: string | null, parentId: string | null,
  self: { accountType: string; detailType: string | null; systemTag: string | null }, selfSensitive = false,
): Promise<void> {
  let hiddenAbove = false;
  if (parentId) {
    const r = await db.execute<{ n: number }>(sql`
      WITH RECURSIVE up AS (
        SELECT id, parent_id, is_sensitive FROM accounts WHERE tenant_id = ${tenantId} AND id = ${parentId}
        UNION
        SELECT a.id, a.parent_id, a.is_sensitive FROM accounts a JOIN up ON a.id = up.parent_id WHERE a.tenant_id = ${tenantId}
      )
      SELECT COUNT(*)::int AS n FROM up WHERE is_sensitive = true`);
    hiddenAbove = Number(r.rows[0]?.n ?? 0) > 0;
  }
  if (!hiddenAbove && !selfSensitive) return;
  if (sensitiveRefusal(self)) {
    throw new AppError(422, 'A bank, credit card or built-in account can not sit under a sensitive account', 'SENSITIVE_NOT_ALLOWED');
  }
  if (!movingId) return;
  const subs = await db.execute<{ account_type: string; detail_type: string | null; system_tag: string | null }>(sql`
    WITH RECURSIVE d AS (
      SELECT id, account_type, detail_type, system_tag FROM accounts WHERE tenant_id = ${tenantId} AND parent_id = ${movingId}
      UNION
      SELECT a.id, a.account_type, a.detail_type, a.system_tag FROM accounts a JOIN d ON a.parent_id = d.id WHERE a.tenant_id = ${tenantId}
    )
    SELECT account_type, detail_type, system_tag FROM d`);
  for (const s of subs.rows) {
    if (sensitiveRefusal({ accountType: s.account_type, detailType: s.detail_type, systemTag: s.system_tag })) {
      throw new AppError(422, 'A sub-account of this account can not be hidden (bank, credit card or built-in)', 'SENSITIVE_NOT_ALLOWED');
    }
  }
}

/** Why an account can't be marked sensitive, or null when it can. */
export function sensitiveRefusal(a: { accountType: string; detailType: string | null; systemTag: string | null }): string | null {
  if (a.accountType === 'asset' && isBankDetailType(a.detailType)) return 'A bank account can not be marked sensitive';
  if (a.accountType === 'liability' && a.detailType === 'credit_card') return 'A credit card account can not be marked sensitive';
  if (a.systemTag && SENSITIVE_REFUSED_SYSTEM_TAGS.includes(a.systemTag)) return 'A built-in account can not be marked sensitive';
  return null;
}

/**
 * Marks or unmarks an account sensitive (U-33). The route allows only the
 * company Admin (owner or super admin). Idempotent: setting the current value
 * changes nothing and writes no audit row. The row is locked so two Admins
 * toggling at once both commit in turn (last write wins, both audited).
 * Audit row: entity account, action update, before/after hold only
 * {isSensitive}. Unmarking is always allowed; marking a bank, credit card or
 * named built-in account is 422 SENSITIVE_NOT_ALLOWED.
 */
export async function setSensitive(tenantId: string, id: string, isSensitive: boolean, userId?: string, companyId?: string) {
  await assertAccountInCompany(tenantId, id, companyId);
  const expectedStamp = takeExpectedStamp('accounts', id);
  if (expectedStamp !== undefined) await assertCurrentStamp('accounts', id, expectedStamp, 'This account', tenantId); // U-291
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, id)))
      .for('update');
    if (!row) throw AppError.notFound('Account not found');
    if (row.isSensitive === isSensitive) return row;
    if (isSensitive) {
      const reason = sensitiveRefusal(row);
      if (reason) throw new AppError(422, reason, 'SENSITIVE_NOT_ALLOWED');
      // Marking hides every sub-account too, so none of them may be a refused one.
      const subs = await tx.execute<{ account_type: string; detail_type: string | null; system_tag: string | null }>(sql`
        WITH RECURSIVE d AS (
          SELECT id, account_type, detail_type, system_tag FROM accounts WHERE tenant_id = ${tenantId} AND parent_id = ${id}
          UNION
          SELECT a.id, a.account_type, a.detail_type, a.system_tag FROM accounts a JOIN d ON a.parent_id = d.id WHERE a.tenant_id = ${tenantId}
        )
        SELECT account_type, detail_type, system_tag FROM d`);
      for (const s of subs.rows) {
        if (sensitiveRefusal({ accountType: s.account_type, detailType: s.detail_type, systemTag: s.system_tag })) {
          throw new AppError(422, 'A sub-account of this account can not be hidden (bank, credit card or built-in)', 'SENSITIVE_NOT_ALLOWED');
        }
      }
    }
    const [updated] = await tx.update(accounts)
      .set({ isSensitive, updatedAt: new Date() })
      .where(and(eq(accounts.tenantId, tenantId), eq(accounts.id, id), staleCondition(accounts.updatedAt, expectedStamp)))
      .returning();
    if (!updated && expectedStamp !== undefined) throw staleConflict(null, 'This account');
    if (!updated) throw AppError.internal('Failed to update account');
    // The hidden set changed: desktop clients reload in step (P33 review M5).
    await rotateFeedEpochInTx(tx);
    await auditLog(tenantId, 'update', 'account', id, { isSensitive: row.isSensitive }, { isSensitive }, userId, tx);
    return updated;
  });
}

export async function exportToCsv(tenantId: string): Promise<string> {
  const data = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), visibleAccount(await hiddenAccountIds(), accounts.id)))
    .orderBy(accounts.accountNumber, accounts.name);

  // Description is last (accounts-import-description-v1) so readers that
  // take the first seven columns by position keep working.
  const header = 'Account Number,Name,Type,Detail Type,Balance,Active,System,Description\n';
  const rows = data.map((a) =>
    toCsvRow([a.accountNumber || '', a.name, a.accountType, a.detailType || '', a.balance, String(a.isActive), String(a.isSystem), a.description || '']),
  ).join('\n');

  return header + rows;
}

/**
 * Merge the source account into the target (account-merge-v1, U-31): its
 * postings and every reference move to the target in one transaction, under
 * the closing date; the source is made inactive. See account-merge.service.ts.
 */
export async function merge(tenantId: string, sourceId: string, targetId: string, userId?: string, companyId?: string | null) {
  return mergeAccounts(tenantId, sourceId, targetId, { userId, companyId });
}

export async function getAccountLedger(tenantId: string, accountId: string, filters: { limit?: number; offset?: number }, companyId?: string | null) {
  // Journal lines table doesn't exist yet (Phase 4), return empty for now
  await getById(tenantId, accountId, companyId); // validate account exists (and its company, company-scope-v2)
  return { data: [], total: 0 };
}
