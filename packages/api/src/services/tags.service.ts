// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { takeExpectedStamp, staleCondition, staleConflict, assertCurrentStamp, checkExpectedStamp, lockItemStamps } from './stale-context.js';
import { eq, and, or, sql, ilike, count, inArray, asc, type SQL } from 'drizzle-orm';
import type { CreateTagInput, UpdateTagInput, TagFilters } from '@kis-books/shared';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import { assertNotStale, lockTransactionHeaders } from '../utils/record-stamps.js';
import { tags, tagGroups, transactionTags, savedReportFilters, transactions, journalLines, items, contacts, budgets, bankRules } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { claimIdempotency, recordIdempotentEntity } from './idempotency.service.js';
import { escapeLike } from '../utils/sql-like.js';
import { guardMergeTransactions } from './merge-lock.service.js';
import { repointDefinitionRefs } from './report-definition-refs.js';

// Defense-in-depth tenant checks for transaction-tag mutations. Without
// these, a caller who knows (or guesses) a txn/tag UUID from another
// tenant could pollute transaction_tags with mismatched tenant_id + id
// combinations. The rows wouldn't surface to either side's scoped
// queries, but the write itself is still a tenant-isolation breach.
async function assertTransactionInTenant(tenantId: string, transactionId: string): Promise<void> {
  const row = await db.select({ id: transactions.id }).from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, transactionId)))
    .limit(1);
  if (row.length === 0) throw AppError.notFound('Transaction not found');
}

export async function assertTagsInTenant(tenantId: string, tagIds: string[]): Promise<void> {
  if (tagIds.length === 0) return;
  const unique = [...new Set(tagIds)];
  const rows = await db.select({ id: tags.id }).from(tags)
    .where(and(eq(tags.tenantId, tenantId), inArray(tags.id, unique)));
  if (rows.length !== unique.length) {
    throw AppError.badRequest('One or more tags do not belong to this tenant');
  }
}

// ─── Tag numbers (tag-number-v1) ─────────────────────────────────

const TAG_NUMBER_INDEX = 'idx_tags_tenant_tag_number';

function tagNumberTaken(tagNumber: string): AppError {
  return AppError.conflict(`Tag number ${tagNumber} already exists`, 'TAG_NUMBER_EXISTS');
}

// The partial unique index is the real guard; the pre-check only gives the
// common case a clean message. A concurrent writer that slips between the
// two hits 23505 on the index, mapped to the same 409 here.
function isTagNumberViolation(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && e && typeof e === 'object'; depth++) {
    const rec = e as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (rec.code === '23505' && rec.constraint === TAG_NUMBER_INDEX) return true;
    e = rec.cause;
  }
  return false;
}

async function assertTagNumberFree(tenantId: string, tagNumber: string, exceptId?: string): Promise<void> {
  const existing = await db.query.tags.findFirst({
    where: and(eq(tags.tenantId, tenantId), eq(tags.tagNumber, tagNumber)),
  });
  if (existing && existing.id !== exceptId) throw tagNumberTaken(tagNumber);
}

// ─── Tag CRUD ────────────────────────────────────────────────────

export async function list(tenantId: string, filters?: TagFilters & { limit?: number; offset?: number }) {
  const conditions = [eq(tags.tenantId, tenantId)];
  if (filters?.groupId) conditions.push(eq(tags.groupId, filters.groupId));
  if (filters?.isActive !== undefined) conditions.push(eq(tags.isActive, filters.isActive));
  if (filters?.search) {
    const pattern = `%${escapeLike(filters.search)}%`;
    conditions.push(or(ilike(tags.name, pattern), ilike(tags.tagNumber, pattern))!);
  }
  const where = and(...conditions);

  const limit = Math.min(Math.max(filters?.limit ?? 200, 1), 500);
  const offset = Math.max(filters?.offset ?? 0, 0);

  // sortOrder stays first: it is part of the update contract, so a caller
  // that set a manual order keeps it. It is 0 on every tag nobody ordered,
  // so the list reads by number (text order, as account numbers), then
  // tags without a number, then name (tag-number-v1).
  const data = await db.select().from(tags).where(where)
    .orderBy(tags.sortOrder, sql`${tags.tagNumber} ASC NULLS LAST`, asc(tags.name))
    .limit(limit).offset(offset);

  const totalRows = await db.select({ total: sql<number>`COUNT(*)::int` })
    .from(tags).where(where);
  return { data, total: totalRows[0]?.total ?? 0, limit, offset };
}

export async function getById(tenantId: string, id: string) {
  const tag = await db.query.tags.findFirst({
    where: and(eq(tags.tenantId, tenantId), eq(tags.id, id)),
  });
  if (!tag) throw AppError.notFound('Tag not found');
  return tag;
}

export async function create(tenantId: string, input: CreateTagInput, userId?: string) {
  // Check unique name
  const existing = await db.query.tags.findFirst({
    where: and(eq(tags.tenantId, tenantId), eq(tags.name, input.name)),
  });
  if (existing) throw AppError.conflict('A tag with this name already exists');
  const tagNumber = input.tagNumber?.trim() || null;
  if (tagNumber) await assertTagNumberFree(tenantId, tagNumber);

  // The insert, its audit row and an Idempotency-Key (U-18) commit together.
  // A tag-number race (23505 on the partial unique index) aborts the
  // transaction, so the claim rolls back with it and the 409 is mapped
  // after the rollback; a refusal is never stored for replay.
  try {
    return await db.transaction(async (tx) => {
      await claimIdempotency(tx);
      const [tag] = await tx.insert(tags).values({
        tenantId,
        name: input.name,
        tagNumber,
        color: input.color || null,
        groupId: input.groupId || null,
        description: input.description || null,
      }).returning();
      if (tag) {
        await recordIdempotentEntity(tx, 'tag', tag.id);
        await auditLog(tenantId, 'create', 'tag', tag.id, null, tag, userId, tx);
      }
      return tag;
    });
  } catch (err) {
    if (tagNumber && isTagNumberViolation(err)) throw tagNumberTaken(tagNumber);
    throw err;
  }
}

export async function update(tenantId: string, id: string, input: UpdateTagInput, userId?: string) {
  const expectedStamp = takeExpectedStamp('tags', id);
  if (expectedStamp !== undefined) await assertCurrentStamp('tags', id, expectedStamp, 'This tag', tenantId); // U-291
  if (input.name) {
    const existing = await db.query.tags.findFirst({
      where: and(eq(tags.tenantId, tenantId), eq(tags.name, input.name)),
    });
    if (existing && existing.id !== id) throw AppError.conflict('A tag with this name already exists');
  }

  // tagNumber: omitted keeps the stored value, '' or null clears it.
  const changes: UpdateTagInput = { ...input };
  if (input.tagNumber !== undefined) {
    const tagNumber = input.tagNumber?.trim() || null;
    changes.tagNumber = tagNumber;
    if (tagNumber) await assertTagNumberFree(tenantId, tagNumber, id);
  }

  const before = await db.query.tags.findFirst({ where: and(eq(tags.tenantId, tenantId), eq(tags.id, id)) });
  // U-300: one transaction, so an Idempotency-Key and the MCP step ledger record the edit with its audit row.
  // A tag-number race (23505) aborts it; the claim rolls back with it and the 409 is mapped after.
  let updated: typeof tags.$inferSelect | undefined;
  try {
    updated = await db.transaction(async (tx) => {
      const [row] = await tx.update(tags)
        .set({ ...changes, updatedAt: new Date() })
        .where(and(eq(tags.tenantId, tenantId), eq(tags.id, id), staleCondition(tags.updatedAt, expectedStamp)))
        .returning();
      if (row) {
        await claimIdempotency(tx);
        await recordIdempotentEntity(tx, 'tag', row.id);
        await auditLog(tenantId, 'update', 'tag', row.id, before ?? null, row, userId, tx);
      }
      return row;
    });
  } catch (err) {
    if (changes.tagNumber && isTagNumberViolation(err)) throw tagNumberTaken(changes.tagNumber);
    throw err;
  }
  if (!updated && expectedStamp !== undefined) throw staleConflict(null, 'This tag');
  if (!updated) throw AppError.notFound('Tag not found');
  return updated;
}

// ADR 0XX §8 / ADR 0XY §5 — Every place a tag_id is stored with ON DELETE
// RESTRICT. Counting them up front lets the UI surface "this tag is used
// by N transactions / M budgets / …" before the user tries to delete,
// and lets the API return a structured 409 instead of a raw FK violation.
export interface TagUsage {
  transactionLines: number;   // journal_lines.tag_id
  transactions: number;       // distinct transaction_tags rows
  budgets: number;            // budgets.tag_id
  items: number;              // items.default_tag_id
  vendorContacts: number;     // contacts.default_tag_id on vendor/both contacts
  customerContacts: number;   // contacts.default_tag_id on customer-only contacts (ignored by resolver, still FK-blocks delete)
  bankRules: number;          // bank_rules.assign_tag_id
  total: number;              // sum, for "can delete?" short-circuit
}

export async function getUsage(tenantId: string, tagId: string): Promise<TagUsage> {
  // One query per surface, parallelized. Counts are tenant-scoped on every
  // table. transaction_tags may carry multiple rows per transaction so we
  // COUNT DISTINCT to match the UI's "N transactions" framing.
  //
  // The contacts check is split by contact_type so the UI can report
  // "N vendors / M customers" separately — the resolver only consults
  // vendor/both contacts (ADR 0XY §2.1), but `contacts.default_tag_id`
  // is a real FK on every row regardless of type. Counting only the
  // vendor half would let the service greenlight a delete that then
  // explodes at the DB with a 23503 when a lingering customer-type
  // contact still references the tag.
  const [
    jlRow,
    txnRow,
    budgetRow,
    itemRow,
    vendorContactRow,
    customerContactRow,
    ruleRow,
  ] = await Promise.all([
    db.select({ c: count() }).from(journalLines)
      .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.tagId, tagId))),
    db.select({ c: sql<number>`count(DISTINCT ${transactionTags.transactionId})` }).from(transactionTags)
      .where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.tagId, tagId))),
    db.select({ c: count() }).from(budgets)
      .where(and(eq(budgets.tenantId, tenantId), eq(budgets.tagId, tagId))),
    db.select({ c: count() }).from(items)
      .where(and(eq(items.tenantId, tenantId), eq(items.defaultTagId, tagId))),
    db.select({ c: count() }).from(contacts)
      .where(and(
        eq(contacts.tenantId, tenantId),
        eq(contacts.defaultTagId, tagId),
        inArray(contacts.contactType, ['vendor', 'both']),
      )),
    db.select({ c: count() }).from(contacts)
      .where(and(
        eq(contacts.tenantId, tenantId),
        eq(contacts.defaultTagId, tagId),
        eq(contacts.contactType, 'customer'),
      )),
    db.select({ c: count() }).from(bankRules)
      .where(and(eq(bankRules.tenantId, tenantId), eq(bankRules.assignTagId, tagId))),
  ]);

  const transactionLines = Number(jlRow[0]?.c ?? 0);
  const transactionsCount = Number(txnRow[0]?.c ?? 0);
  const budgetsCount = Number(budgetRow[0]?.c ?? 0);
  const itemsCount = Number(itemRow[0]?.c ?? 0);
  const vendorContacts = Number(vendorContactRow[0]?.c ?? 0);
  const customerContacts = Number(customerContactRow[0]?.c ?? 0);
  const bankRulesCount = Number(ruleRow[0]?.c ?? 0);

  return {
    transactionLines,
    transactions: transactionsCount,
    budgets: budgetsCount,
    items: itemsCount,
    vendorContacts,
    customerContacts,
    bankRules: bankRulesCount,
    total:
      transactionLines + transactionsCount + budgetsCount
      + itemsCount + vendorContacts + customerContacts + bankRulesCount,
  };
}

export async function remove(tenantId: string, id: string, userId?: string) {
  const expectedStamp = takeExpectedStamp('tags', id);
  if (expectedStamp !== undefined) await assertCurrentStamp('tags', id, expectedStamp, 'This tag', tenantId); // U-291
  // Surface a structured 409 before the raw FK violation hits, so the UI
  // can show "this tag is used by N transactions / M budgets / …" and
  // offer reassignment / merge instead of failing with an opaque
  // Postgres 23503 at the transaction_tags or journal_lines layer.
  const tag = await getById(tenantId, id);
  const usage = await getUsage(tenantId, id);
  if (usage.total > 0) {
    throw AppError.conflict(
      `Tag "${tag.name}" is in use and cannot be deleted. Reassign or merge first.`,
      'TAG_IN_USE',
      { tag: { id: tag.id, name: tag.name }, usage: usage as unknown as Record<string, unknown> },
    );
  }
  // transaction_tags is already empty when usage.transactions is 0, but we
  // still sweep it defensively to handle any race between the usage count
  // and the delete.
  await db.delete(transactionTags).where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.tagId, id)));
  const gone = await db.delete(tags).where(and(eq(tags.tenantId, tenantId), eq(tags.id, id), staleCondition(tags.updatedAt, expectedStamp))).returning({ id: tags.id });
  if (gone.length === 0 && expectedStamp !== undefined) throw staleConflict(null, 'This tag');
  await auditLog(tenantId, 'delete', 'tag', id, tag, null, userId);
}

export async function merge(tenantId: string, sourceId: string, targetId: string, userId?: string) {
  const source = await getById(tenantId, sourceId);
  const target = await getById(tenantId, targetId);
  if (sourceId === targetId) throw AppError.badRequest('Cannot merge a tag with itself');

  // Merge + source delete are now in a single db.transaction so a
  // partial failure (e.g., FK constraint on the delete) rolls back
  // the re-tagging. Also every statement is scoped by tenant_id.
  //
  // U-47: the merge re-tags transactions of every date, so the ones dated
  // on or before the closing date need the closing-date password
  // (guardMergeTransactions: 423 / 403 and nothing changes without it).
  // Split-level line tags (journal_lines.tag_id) and the ON DELETE RESTRICT
  // defaults move to the target too; before, any of them made the source
  // delete fail and the whole merge roll back. The audit row is written in
  // the same transaction and lists the transaction ids.
  await db.transaction(async (tx) => {
    // Bulk stamps (stale-all-v1): both tags are locked and compared first (P33 review S4).
    await lockItemStamps(tx, 'tags', [sourceId, targetId], { tenantId });
    const affected = await guardMergeTransactions(tx, tenantId, sql`
      SELECT transaction_id FROM transaction_tags WHERE tenant_id = ${tenantId} AND tag_id = ${sourceId}
      UNION
      SELECT transaction_id FROM journal_lines WHERE tenant_id = ${tenantId} AND tag_id = ${sourceId}
    `, { kind: 'tag_merge', sourceId, targetId, userId });

    const moved: Record<string, number> = {};
    const repoint = async (label: string, statement: SQL) => {
      const r = await tx.execute(statement);
      moved[label] = r.rowCount ?? 0;
    };
    await repoint('journalLines', sql`UPDATE journal_lines SET tag_id = ${targetId} WHERE tenant_id = ${tenantId} AND tag_id = ${sourceId}`);
    await repoint('items', sql`UPDATE items SET default_tag_id = ${targetId} WHERE tenant_id = ${tenantId} AND default_tag_id = ${sourceId}`);
    await repoint('contacts', sql`UPDATE contacts SET default_tag_id = ${targetId} WHERE tenant_id = ${tenantId} AND default_tag_id = ${sourceId}`);
    await repoint('bankRules', sql`UPDATE bank_rules SET assign_tag_id = ${targetId} WHERE tenant_id = ${tenantId} AND assign_tag_id = ${sourceId}`);
    await repoint('budgets', sql`UPDATE budgets SET tag_id = ${targetId} WHERE tenant_id = ${tenantId} AND tag_id = ${sourceId}`);
    // Saved reports (memorized, builder and standard) that filtered on the merged tag now name the kept one
    // (report-refs-v1, Q-PRA2b); each gets the next version. Skipped: the kept tag is another company's (the report
    // then reads its reference as missing, 422 REPORT_REFERENCE_MISSING on a run).
    const reports = await repointDefinitionRefs(tx, tenantId, 'tag', sourceId, targetId, userId);
    moved['reportDefinitions'] = reports.updated;
    if (reports.skipped > 0) moved['reportDefinitionsSkipped'] = reports.skipped;

    // Re-tag: update transaction_tags from source to target (skip duplicates)
    await tx.execute(sql`
      UPDATE transaction_tags SET tag_id = ${targetId}
      WHERE tenant_id = ${tenantId} AND tag_id = ${sourceId}
        AND transaction_id NOT IN (
          SELECT transaction_id FROM transaction_tags WHERE tag_id = ${targetId} AND tenant_id = ${tenantId}
        )
    `);
    // Delete remaining (duplicates)
    await tx.delete(transactionTags).where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.tagId, sourceId)));

    // Update usage count on target
    const countResult = await tx.select({ cnt: count() }).from(transactionTags)
      .where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.tagId, targetId)));
    await tx.update(tags)
      .set({ usageCount: countResult[0]?.cnt ?? 0 })
      .where(and(eq(tags.tenantId, tenantId), eq(tags.id, targetId)));

    // Delete source
    await tx.delete(tags).where(and(eq(tags.tenantId, tenantId), eq(tags.id, sourceId)));

    await auditLog(tenantId, 'delete', 'tag', sourceId, source, {
      merged_into: targetId,
      moved,
      transactions: affected.transactions,
      closedPeriodOverride: affected.closedPeriodOverride,
    }, userId, tx);
  });

  return target;
}

export async function getUsageSummary(tenantId: string) {
  return db.select().from(tags).where(eq(tags.tenantId, tenantId)).orderBy(sql`${tags.usageCount} DESC`);
}

// ─── Tag Group CRUD ──────────────────────────────────────────────

export async function listGroups(tenantId: string) {
  const groups = await db.select().from(tagGroups).where(eq(tagGroups.tenantId, tenantId)).orderBy(tagGroups.sortOrder, tagGroups.name);
  // list() now returns a paginated envelope — pull the .data array.
  // Passing limit: 500 caps the per-tenant tag count; tenants near the
  // ceiling are rare and would need group filtering at the UI level.
  const allTags = await list(tenantId, { isActive: true, limit: 500 });

  return groups.map((g) => ({
    ...g,
    tags: allTags.data.filter((t) => t.groupId === g.id),
  }));
}

export async function createGroup(tenantId: string, input: { name: string; description?: string; isSingleSelect?: boolean }) {
  const [group] = await db.insert(tagGroups).values({
    tenantId,
    name: input.name,
    description: input.description || null,
    isSingleSelect: input.isSingleSelect || false,
  }).returning();
  return group;
}

export async function updateGroup(tenantId: string, id: string, input: { name?: string; description?: string | null; isSingleSelect?: boolean }) {
  const expectedStamp = takeExpectedStamp('tag_groups', id); // U-291
  if (expectedStamp !== undefined) await assertCurrentStamp('tag_groups', id, expectedStamp, 'This tag group', tenantId);
  const [updated] = await db.update(tagGroups)
    .set({ ...input, updatedAt: new Date() })
    .where(and(eq(tagGroups.tenantId, tenantId), eq(tagGroups.id, id), staleCondition(tagGroups.updatedAt, expectedStamp)))
    .returning();
  if (!updated && expectedStamp !== undefined) throw staleConflict(null, 'This tag group');
  if (!updated) throw AppError.notFound('Tag group not found');
  return updated;
}

export async function deleteGroup(tenantId: string, id: string) {
  const expectedStamp = takeExpectedStamp('tag_groups', id);
  if (expectedStamp !== undefined) await assertCurrentStamp('tag_groups', id, expectedStamp, 'This tag group', tenantId); // U-291
  // Ungroup tags (set group_id = null)
  await db.update(tags).set({ groupId: null }).where(and(eq(tags.tenantId, tenantId), eq(tags.groupId, id)));
  const gone = await db.delete(tagGroups).where(and(eq(tagGroups.tenantId, tenantId), eq(tagGroups.id, id), staleCondition(tagGroups.updatedAt, expectedStamp))).returning({ id: tagGroups.id });
  if (gone.length === 0 && expectedStamp !== undefined) throw staleConflict(null, 'This tag group');
}

export async function reorderGroups(tenantId: string, orderedIds: string[]) {
  for (let i = 0; i < orderedIds.length; i++) {
    await db.update(tagGroups).set({ sortOrder: i }).where(and(eq(tagGroups.tenantId, tenantId), eq(tagGroups.id, orderedIds[i]!)));
  }
}

// ─── Transaction Tagging ─────────────────────────────────────────

async function addTagsIn(exec: DbOrTx, tenantId: string, transactionId: string, tagIds: string[]) {
  if (tagIds.length === 0) return;
  await assertTagsInTenant(tenantId, tagIds);

  // Enforce single-select group rules
  const tagsToAdd = await exec.select().from(tags).where(and(eq(tags.tenantId, tenantId)));
  for (const tagId of tagIds) {
    const tag = tagsToAdd.find((t) => t.id === tagId);
    if (!tag || !tag.groupId) continue;

    const group = await exec.query.tagGroups.findFirst({
      where: and(eq(tagGroups.tenantId, tenantId), eq(tagGroups.id, tag.groupId)),
    });
    if (group?.isSingleSelect) {
      // Remove other tags from this group on this transaction
      const groupTagIds = tagsToAdd.filter((t) => t.groupId === tag.groupId).map((t) => t.id);
      if (groupTagIds.length > 0) {
        await exec.execute(sql`
          DELETE FROM transaction_tags
          WHERE transaction_id = ${transactionId} AND tenant_id = ${tenantId}
            AND tag_id IN (${sql.join(groupTagIds.map((id) => sql`${id}`), sql`,`)})
        `);
      }
    }
  }

  for (const tagId of tagIds) {
    // Upsert (skip if already exists)
    await exec.execute(sql`
      INSERT INTO transaction_tags (transaction_id, tag_id, tenant_id)
      VALUES (${transactionId}, ${tagId}, ${tenantId})
      ON CONFLICT (transaction_id, tag_id) DO NOTHING
    `);
    // Increment usage count (tenant-scoped per CLAUDE.md #17)
    await exec.update(tags).set({ usageCount: sql`${tags.usageCount} + 1` })
      .where(and(eq(tags.tenantId, tenantId), eq(tags.id, tagId)));
  }
}

async function removeTagsIn(exec: DbOrTx, tenantId: string, transactionId: string, tagIds: string[]) {
  if (tagIds.length === 0) return;
  for (const tagId of tagIds) {
    await exec.delete(transactionTags).where(and(
      eq(transactionTags.tenantId, tenantId),
      eq(transactionTags.transactionId, transactionId),
      eq(transactionTags.tagId, tagId),
    ));
    await exec.update(tags).set({ usageCount: sql`GREATEST(${tags.usageCount} - 1, 0)` })
      .where(and(eq(tags.tenantId, tenantId), eq(tags.id, tagId)));
  }
}

/**
 * Runs a tag change on one transaction in its own database transaction,
 * with the transaction row locked first (U-291: the same lock order as an
 * editor, so the stamp bump of the tag rows cannot deadlock with a save).
 * `expectedUpdatedAt`: the transaction's stamp as last read (409 STALE).
 */
async function onLockedTransaction(
  tenantId: string, transactionId: string, expectedUpdatedAt: string | undefined,
  fn: (tx: Tx) => Promise<void>,
): Promise<void> {
  await assertTransactionInTenant(tenantId, transactionId);
  await db.transaction(async (tx) => {
    await lockTransactionHeaders(tx, tenantId, [transactionId]);
    const [row] = await tx.select({ updatedAt: transactions.updatedAt }).from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, transactionId))).limit(1);
    if (row) {
      if (expectedUpdatedAt !== undefined) assertNotStale(row, expectedUpdatedAt);
      else checkExpectedStamp('transactions', transactionId, row);
    }
    await fn(tx);
  });
}

export async function addTags(tenantId: string, transactionId: string, tagIds: string[], expectedUpdatedAt?: string) {
  if (tagIds.length === 0) return;
  await onLockedTransaction(tenantId, transactionId, expectedUpdatedAt, (tx) => addTagsIn(tx, tenantId, transactionId, tagIds));
}

export async function removeTags(tenantId: string, transactionId: string, tagIds: string[], expectedUpdatedAt?: string) {
  if (tagIds.length === 0) return;
  await onLockedTransaction(tenantId, transactionId, expectedUpdatedAt, (tx) => removeTagsIn(tx, tenantId, transactionId, tagIds));
}

/**
 * PUT /tags/transactions/:id. One database transaction with the
 * transaction row locked (U-300: an Idempotency-Key and the MCP step ledger
 * record the change with it).
 */
export async function replaceTags(tenantId: string, transactionId: string, tagIds: string[]) {
  if (tagIds.length > 0) await assertTagsInTenant(tenantId, tagIds);

  await onLockedTransaction(tenantId, transactionId, undefined, async (tx) => {
    // ADR 0XX §4 — split-level tags are line-authoritative. A 0- or 1-tag
    // replace is the common single-tag case and must land on every
    // journal line, not just the legacy junction. The line-tag path also
    // takes care of the junction re-sync, so the dedupe logic below only
    // applies to the legacy multi-tag path. Once the junction is retired
    // in Phase 10, the multi-tag branch goes away with it.
    if (tagIds.length <= 1) {
      await setLineTagIn(tx, tenantId, transactionId, tagIds[0] ?? null);
    } else {
      // Multi-tag replace: junction-only (legacy). Lines keep whatever
      // tag they already had — multi-tag-per-line is future work (ADR
      // 0XX §5.3) and the junction is the only current home for it.
      const existing = await tx.select().from(transactionTags)
        .where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.transactionId, transactionId)));
      const existingIds = existing.map((r) => r.tagId);
      await removeTagsIn(tx, tenantId, transactionId, existingIds.filter((id) => !tagIds.includes(id)));
      const toAdd = tagIds.filter((id) => !existingIds.includes(id));
      if (toAdd.length > 0) await addTagsIn(tx, tenantId, transactionId, toAdd);
    }
    await claimIdempotency(tx);
    await recordIdempotentEntity(tx, 'transaction', transactionId);
  });
}

// ADR 0XX §4 — set a single tag (or clear) on every journal line of a
// transaction AND re-sync the transaction_tags junction to match. This
// is the right entry point for "apply tag X to this whole transaction"
// under the split-level model. Bank-feed bulk-set-tag already uses the
// same pattern; this helper hoists it to a shared service so junction
// callers (API v2 POST /transactions/:id/tags, MCP tag_transaction)
// stop silently overwriting line tags on next ledger edit.
export async function setTransactionLineTag(
  tenantId: string,
  transactionId: string,
  tagId: string | null,
): Promise<void> {
  await assertTransactionInTenant(tenantId, transactionId);
  if (tagId) await assertTagsInTenant(tenantId, [tagId]);

  await db.transaction(async (tx) => {
    await lockTransactionHeaders(tx, tenantId, [transactionId]);
    const [stampRow] = await tx.select({ updatedAt: transactions.updatedAt }).from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, transactionId))).limit(1);
    if (stampRow) checkExpectedStamp('transactions', transactionId, stampRow);
    await setLineTagIn(tx, tenantId, transactionId, tagId);
  });
}

/** setTransactionLineTag's writes, on a transaction whose row the caller locked. */
async function setLineTagIn(tx: Tx, tenantId: string, transactionId: string, tagId: string | null): Promise<void> {
  {
    await tx.update(journalLines).set({ tagId })
      .where(and(
        eq(journalLines.tenantId, tenantId),
        eq(journalLines.transactionId, transactionId),
      ));

    await tx.delete(transactionTags).where(and(
      eq(transactionTags.tenantId, tenantId),
      eq(transactionTags.transactionId, transactionId),
    ));

    if (tagId) {
      // Look up company_id from the transaction so multi-company
      // tenants don't lose the scope. One query is cheap here — the
      // ledger path already reads the row, but this helper lives
      // outside that path so we pay the extra fetch ourselves.
      const [txn] = await tx.select({ companyId: transactions.companyId }).from(transactions)
        .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, transactionId)))
        .limit(1);

      await tx.insert(transactionTags).values({
        tenantId,
        companyId: txn?.companyId ?? null,
        transactionId,
        tagId,
      });
      await tx.update(tags).set({ usageCount: sql`${tags.usageCount} + 1` })
        .where(and(eq(tags.tenantId, tenantId), eq(tags.id, tagId)));
    }
  }
}

/**
 * Bulk tag (U-291): each transaction in its own locked database transaction.
 * With `stamps` (transaction id → updatedAt as read), a stale transaction is
 * skipped and reported; the others are tagged.
 */
export async function bulkAddTags(tenantId: string, transactionIds: string[], tagIds: string[], stamps?: Record<string, string>) {
  return bulkOnTransactions(transactionIds, stamps, (id, stamp) => addTags(tenantId, id, tagIds, stamp));
}

export async function bulkRemoveTags(tenantId: string, transactionIds: string[], tagIds: string[], stamps?: Record<string, string>) {
  return bulkOnTransactions(transactionIds, stamps, (id, stamp) => removeTags(tenantId, id, tagIds, stamp));
}

async function bulkOnTransactions(
  ids: string[], stamps: Record<string, string> | undefined, one: (id: string, stamp: string | undefined) => Promise<void>,
): Promise<{ stale: Array<{ id: string; updatedAt: string | null }> }> {
  const stale: Array<{ id: string; updatedAt: string | null }> = [];
  for (const id of ids) {
    try {
      await one(id, stamps?.[id]);
    } catch (err) {
      if (err instanceof AppError && err.code === 'STALE') {
        stale.push({ id, updatedAt: (err.details as { updatedAt?: string | null } | undefined)?.updatedAt ?? null });
        continue;
      }
      throw err;
    }
  }
  return { stale };
}

export async function getTagsForTransactions(tenantId: string, transactionIds: string[]) {
  if (transactionIds.length === 0) return new Map<string, typeof tags.$inferSelect[]>();

  const result = await db.execute(sql`
    SELECT tt.transaction_id, t.id, t.name, t.tag_number, t.color, t.group_id, t.is_active, t.usage_count, t.sort_order, t.description, t.tenant_id, t.created_at, t.updated_at
    FROM transaction_tags tt
    JOIN tags t ON t.id = tt.tag_id
    WHERE tt.tenant_id = ${tenantId}
      AND tt.transaction_id IN (${sql.join(transactionIds.map((id) => sql`${id}`), sql`,`)})
  `);

  const map = new Map<string, any[]>();
  for (const row of result.rows as any[]) {
    const txnId = row.transaction_id;
    if (!map.has(txnId)) map.set(txnId, []);
    map.get(txnId)!.push(row);
  }
  return map;
}

// ─── Saved Report Filters ────────────────────────────────────────

export async function listSavedFilters(tenantId: string, reportType?: string) {
  const conditions = [eq(savedReportFilters.tenantId, tenantId)];
  if (reportType) conditions.push(eq(savedReportFilters.reportType, reportType));
  return db.select().from(savedReportFilters).where(and(...conditions)).orderBy(savedReportFilters.name);
}

export async function createSavedFilter(tenantId: string, input: { name: string; reportType: string; filters: Record<string, unknown>; isDefault?: boolean }) {
  if (input.isDefault) {
    await db.update(savedReportFilters).set({ isDefault: false })
      .where(and(eq(savedReportFilters.tenantId, tenantId), eq(savedReportFilters.reportType, input.reportType)));
  }
  const [filter] = await db.insert(savedReportFilters).values({
    tenantId,
    name: input.name,
    reportType: input.reportType,
    filters: JSON.stringify(input.filters),
    isDefault: input.isDefault || false,
  }).returning();
  return filter;
}

export async function deleteSavedFilter(tenantId: string, id: string) {
  await db.delete(savedReportFilters).where(and(eq(savedReportFilters.tenantId, tenantId), eq(savedReportFilters.id, id)));
}
