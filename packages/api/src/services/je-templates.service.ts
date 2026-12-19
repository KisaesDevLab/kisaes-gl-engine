// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Journal-entry templates — CRUD mirroring daily-sales.service's
// template half. No posting logic here: the Journal Entry form
// consumes a template as a pre-fill and posts through the normal
// ledger path, so balance enforcement and lock dates stay in one
// place (ledger.postTransaction).

import { and, eq, sql } from 'drizzle-orm';
import type { CreateJeTemplateInput, UpdateJeTemplateInput, DuplicateJeTemplateInput, JeTemplateLineInput } from '@kis-books/shared';
import { db } from '../db/index.js';
import { jeTemplates, jeTemplateLines } from '../db/schema/index.js';
import { auditLog } from '../middleware/audit.js';
import { assertTagsInTenant } from './tags.service.js';
import { AppError } from '../utils/errors.js';
import { lockExpectedStamp, takeExpectedStamp, staleCondition, staleConflictOf } from './stale-context.js';
import { assertNoHiddenLines, hiddenAccountIds, isHiddenSql } from './visibility.js';
import { assertAccountsNotMerged } from './account-merged-guard.js';

export async function getTemplate(tenantId: string, id: string) {
  const tpl = await db.query.jeTemplates.findFirst({
    where: and(eq(jeTemplates.tenantId, tenantId), eq(jeTemplates.id, id)),
  });
  if (!tpl) throw AppError.notFound('Journal template not found');
  const lines = await db.select().from(jeTemplateLines)
    .where(and(eq(jeTemplateLines.tenantId, tenantId), eq(jeTemplateLines.templateId, id)))
    .orderBy(jeTemplateLines.sortOrder);
  // Sensitive accounts (U-33): a template with a line on a hidden account is 403 SENSITIVE_ACCOUNT on every door
  // (read, change, duplicate, lines, delete), as a transaction is.
  await assertNoHiddenLines(lines.map((l) => l.accountId));
  return { ...tpl, lines };
}

export async function listTemplates(tenantId: string) {
  const hidden = await hiddenAccountIds();
  return db.select().from(jeTemplates)
    .where(and(eq(jeTemplates.tenantId, tenantId), eq(jeTemplates.isActive, true),
      hidden.length === 0 ? undefined : sql`NOT EXISTS (SELECT 1 FROM je_template_lines l
        WHERE l.tenant_id = ${jeTemplates.tenantId} AND l.template_id = ${jeTemplates.id} AND ${isHiddenSql(hidden, sql.raw('l.account_id'))})`))
    .orderBy(jeTemplates.name);
}

export async function createTemplate(tenantId: string, input: CreateJeTemplateInput, userId?: string, companyId?: string) {
  if (input.defaultTagId) await assertTagsInTenant(tenantId, [input.defaultTagId]);
  const [tpl] = await db.insert(jeTemplates).values({
    tenantId,
    companyId: companyId ?? null,
    name: input.name,
    memo: input.memo ?? null,
    defaultTagId: input.defaultTagId ?? null,
  }).returning();
  await auditLog(tenantId, 'create', 'je_template', tpl!.id, null, tpl, userId);
  return getTemplate(tenantId, tpl!.id);
}

export async function updateTemplate(tenantId: string, id: string, input: UpdateJeTemplateInput, userId?: string) {
  const before = await getTemplate(tenantId, id);
  if (input.defaultTagId) await assertTagsInTenant(tenantId, [input.defaultTagId]);
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (input.name !== undefined) updates['name'] = input.name;
  if (input.memo !== undefined) updates['memo'] = input.memo;
  if (input.defaultTagId !== undefined) updates['defaultTagId'] = input.defaultTagId;
  if (input.isActive !== undefined) updates['isActive'] = input.isActive;
  // The route's stamp (U-291), compared in the UPDATE itself (race fix).
  const expected = takeExpectedStamp('je_templates', id);
  const done = await db.update(jeTemplates).set(updates)
    .where(and(eq(jeTemplates.tenantId, tenantId), eq(jeTemplates.id, id), staleCondition(jeTemplates.updatedAt, expected)))
    .returning({ id: jeTemplates.id });
  if (done.length === 0 && expected !== undefined) throw await staleConflictOf('je_templates', id, 'This template', tenantId);
  await auditLog(tenantId, 'update', 'je_template', id, before, updates, userId);
  return getTemplate(tenantId, id);
}

export async function duplicateTemplate(tenantId: string, id: string, input: DuplicateJeTemplateInput, userId?: string) {
  const src = await getTemplate(tenantId, id); // tenant-scope + existence check
  const newId = await db.transaction(async (tx) => {
    const [tpl] = await tx.insert(jeTemplates).values({
      tenantId, companyId: src.companyId, name: input.name?.trim() || `${src.name} (copy)`,
      memo: src.memo, defaultTagId: src.defaultTagId,
    }).returning();
    const lines = src.lines.filter((l) => l.isActive);
    if (lines.length) {
      await tx.insert(jeTemplateLines).values(lines.map((l, i) => ({
        tenantId, templateId: tpl!.id, label: l.label, accountId: l.accountId, tagId: l.tagId,
        normalSide: l.normalSide, sortOrder: i, isRequired: l.isRequired, isActive: true,
      })));
    }
    return tpl!.id;
  });
  await auditLog(tenantId, 'create', 'je_template', newId, null, { duplicatedFrom: id }, userId);
  return getTemplate(tenantId, newId);
}

export async function deleteTemplate(tenantId: string, id: string, userId?: string) {
  // Soft-deactivate, matching daily-sales — keeps the audit trail and
  // any saved references intact.
  await getTemplate(tenantId, id); // tenant-scope + existence check
  // The route's stamp (U-291), compared in the UPDATE itself (race fix).
  const expected = takeExpectedStamp('je_templates', id);
  const done = await db.update(jeTemplates).set({ isActive: false, updatedAt: new Date() })
    .where(and(eq(jeTemplates.tenantId, tenantId), eq(jeTemplates.id, id), staleCondition(jeTemplates.updatedAt, expected)))
    .returning({ id: jeTemplates.id });
  if (done.length === 0 && expected !== undefined) throw await staleConflictOf('je_templates', id, 'This template', tenantId);
  await auditLog(tenantId, 'delete', 'je_template', id, null, null, userId);
}

// Upsert the template's line definitions: update by id, insert new,
// hard-delete removed lines (nothing references JE template lines —
// unlike daily-sales entry values — so no soft-remove needed).
export async function replaceTemplateLines(tenantId: string, templateId: string, lines: JeTemplateLineInput[], userId?: string) {
  await getTemplate(tenantId, templateId); // tenant-scope check
  await assertNoHiddenLines(lines.map((l) => l.accountId));
  // A merged account (account-merge-guard-v1, U-356): 409 ACCOUNT_MERGED.
  await assertAccountsNotMerged(db, tenantId, lines.map((l) => l.accountId));
  await assertTagsInTenant(tenantId, lines.flatMap((l) => (l.tagId ? [l.tagId] : [])));
  // One transaction, the template row locked first: the route's stamp (U-291)
  // is compared under that lock, so two saves from one read can't both write
  // their lines (race fix).
  await db.transaction(async (tx) => {
    await lockExpectedStamp(tx, 'je_templates', templateId, { tenantId, what: 'This template' });
    const existing = await tx.select({ id: jeTemplateLines.id }).from(jeTemplateLines)
      .where(and(eq(jeTemplateLines.tenantId, tenantId), eq(jeTemplateLines.templateId, templateId)));
    const incomingIds = new Set(lines.filter((l) => l.id).map((l) => l.id as string));

    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i]!;
      const row = {
        tenantId, templateId, label: l.label,
        accountId: l.accountId ?? null, tagId: l.tagId ?? null, normalSide: l.normalSide, sortOrder: l.sortOrder ?? i,
        isRequired: l.isRequired ?? false, isActive: l.isActive ?? true,
      };
      if (l.id) {
        await tx.update(jeTemplateLines).set(row)
          .where(and(eq(jeTemplateLines.tenantId, tenantId), eq(jeTemplateLines.id, l.id)));
      } else {
        await tx.insert(jeTemplateLines).values(row);
      }
    }
    for (const e of existing) {
      if (!incomingIds.has(e.id)) {
        await tx.delete(jeTemplateLines)
          .where(and(eq(jeTemplateLines.tenantId, tenantId), eq(jeTemplateLines.id, e.id)));
      }
    }
  });
  await auditLog(tenantId, 'update', 'je_template_lines', templateId, null, { count: lines.length }, userId);
  return getTemplate(tenantId, templateId);
}
