// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * transaction-dimensions-v1 (ClientLedger U-342, P47 §2.6): the
 * dimension-only edit, PATCH /transactions/:id/dimensions. It changes only
 * reporting dimensions of a posted document, in place: line tags, the header
 * tags of documents that keep their own (sales documents, printed checks) and
 * line custom values (custom-fields-v1) and projects (projects-v1, U-35):
 * a sales document's header project, rewritten on every line, and other
 * documents' line projects. Nothing that posts changes: no account, amount,
 * date, line, tax row,
 * application, billable link, costing walk or reconciliation line, and no
 * re-post. So it also works on paid, reconciled, deposited and inventory
 * documents, in a closed inventory period too (Q-P47y, Q-P47aj).
 *
 * Guards (historical-edit guardInPlaceEdit, shared with the header-only edit
 * of imported history): idempotency claim, 409 STALE, sensitive accounts, and
 * the closing date of the document's date (closing-date password or staff
 * override, audited; 423 for AI connections; the import fence).
 *
 * Imported history (U-322, Q-P47p, RS9): tags are written as the header-only
 * PUT writes them; customValues on any line, or a projectId on the header or
 * any line, is 409 IMPORT_HISTORICAL_LOCKED and nothing is written.
 *
 * Projects (§2.4 Dimension edit, RS6): the named projects are share-locked
 * after the transaction row, in id order, and their customer and active flag
 * read from the locked rows. A project newly put on a line must be active
 * (400 PROJECT_INACTIVE); a line with no contact takes the project's customer
 * (journal_lines.contact_id, audited before and after); another contact is
 * 400 PROJECT_CUSTOMER_MISMATCH. A billed cost that has a project must match
 * its invoice's project, whichever side is edited (400 PROJECT_MISMATCH); a
 * cost with no project stays allowed (Q-P47ab).
 *
 * Lines: the editable set is the type's form lines as the readers show them
 * (historical-edit storedFormLines), plus an invoice's billed-cost lines. A
 * billed cost's markup line follows its cost line (tag and values, as the
 * invoice writer stamps both). Derived costing lines take the tag of their
 * movement's item line with the lowest line_order, the rule reconcileLines
 * uses, so a later costing re-walk keeps them. Custom values are not copied
 * to derived lines.
 */

import { and, eq, inArray, sql } from 'drizzle-orm';
import type { CustomValues, DimensionEditInput } from '@kis-books/shared';
import { db, type Tx } from '../db/index.js';
import { journalLines, tags, transactionTags, transactions } from '../db/schema/index.js';
import { env } from '../config/env.js';
import { auditLog } from '../middleware/audit.js';
import { AppError } from '../utils/errors.js';
import { deriveHeaderTags } from './tags/derive-header-tags.js';
import * as ledger from './ledger.service.js';
import * as customFieldsSvc from './custom-fields.service.js';
import { guardInPlaceEdit, type FormKind } from './imports/historical-edit.js';
import { IMPORT_HISTORICAL_LOCKED, IMPORT_HISTORICAL_LOCKED_MESSAGE, isHistorical } from './imports/historical-lock.js';
import { checkExpectedStamp } from './stale-context.js';
import { isDerivedRole } from './inventory-costing.service.js';
import * as projectsSvc from './projects.service.js';
import { assertBilledLineProjects } from './project-lines.js';

export const DIMENSION_EDIT_UNSUPPORTED = 'DIMENSION_EDIT_UNSUPPORTED';

/** The stored type's form, and whether its lines take custom values (P47 §2.6 Types). */
const KINDS: Readonly<Record<string, { kind: FormKind; values: boolean }>> = {
  invoice: { kind: 'invoice', values: true },
  cash_sale: { kind: 'cash_sale', values: true },
  credit_memo: { kind: 'credit_memo', values: true },
  bill: { kind: 'bill', values: true },
  vendor_credit: { kind: 'vendor_credit', values: true },
  expense: { kind: 'expense', values: true },
  journal_entry: { kind: 'journal_entry', values: true },
  // Deposits have no line fields (Q-P47d) and their full edit carries no values: tags only.
  deposit: { kind: 'deposit', values: false },
};

/** The types the route edits (the route note and the capability). */
export const DIMENSION_EDIT_TYPES = Object.keys(KINDS);

const SALES_TYPES = new Set(['invoice', 'cash_sale', 'credit_memo']);

interface StoredLine {
  id: string; lineOrder: number; lineRole: string | null; systemTag: string | null; tagId: string | null;
  customValues: CustomValues | null; inventoryMovementId: string | null; billableSourceLineId: string | null;
  projectId: string | null; contactId: string | null; billedStatus: string | null;
}

type TxnRow = typeof transactions.$inferSelect;

/** Every live line of the transaction (void reversals left out), in line order. */
async function storedLines(tx: Tx, tenantId: string, txnId: string): Promise<StoredLine[]> {
  const res = await tx.execute(sql`
    SELECT jl.id::text AS id, COALESCE(jl.line_order, 0) AS line_order, jl.line_role, a.system_tag, jl.tag_id::text AS tag_id,
      jl.custom_values, jl.inventory_movement_id::text AS inventory_movement_id, jl.billable_source_line_id::text AS billable_source_line_id,
      jl.project_id::text AS project_id, jl.contact_id::text AS contact_id, jl.billed_status
    FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
    WHERE jl.tenant_id = ${tenantId} AND jl.transaction_id = ${txnId} AND jl.is_void_reversal = false
    ORDER BY jl.line_order, jl.id`);
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    id: String(r['id']),
    lineOrder: Number(r['line_order']),
    lineRole: (r['line_role'] as string | null) ?? null,
    systemTag: (r['system_tag'] as string | null) ?? null,
    tagId: (r['tag_id'] as string | null) ?? null,
    customValues: (r['custom_values'] as CustomValues | null) ?? null,
    inventoryMovementId: (r['inventory_movement_id'] as string | null) ?? null,
    billableSourceLineId: (r['billable_source_line_id'] as string | null) ?? null,
    projectId: (r['project_id'] as string | null) ?? null,
    contactId: (r['contact_id'] as string | null) ?? null,
    billedStatus: (r['billed_status'] as string | null) ?? null,
  }));
}

/**
 * The lines this kind's form shows, as historical-edit storedFormLines slices
 * them (head line skipped for credit memos, sales receipts and deposits; the
 * pay-from line, posted last, for checks and card charges; A/R, A/P and Sales
 * Tax Payable left out), plus an invoice's billed-cost lines.
 */
export function editableLines(kind: FormKind, all: readonly StoredLine[]): StoredLine[] {
  let rows = all.filter((l) => l.lineRole === null || (kind === 'invoice' && l.lineRole === 'billable_cost'));
  if (kind === 'invoice') {
    rows = rows.filter((r) => r.systemTag !== 'accounts_receivable' && r.systemTag !== 'sales_tax_payable');
  } else if (kind === 'credit_memo' || kind === 'cash_sale') {
    rows = rows.slice(1).filter((r) => r.systemTag !== 'sales_tax_payable');
  } else if (kind === 'deposit') {
    rows = rows.slice(1);
  } else if (kind === 'expense') {
    rows = rows.slice(0, -1);
  } else if (kind === 'bill' || kind === 'vendor_credit') {
    rows = rows.filter((r) => r.systemTag !== 'accounts_payable');
  }
  return rows;
}

const sameMap = (a: CustomValues | null, b: CustomValues | null) => JSON.stringify(sortMap(a)) === JSON.stringify(sortMap(b));
function sortMap(m: CustomValues | null): Array<[string, string | boolean]> {
  return Object.entries(m ?? {}).map(([k, v]) => [k.toLowerCase(), v] as [string, string | boolean]).sort((x, y) => x[0].localeCompare(y[0]));
}

/** 400 when a tag is not this tenant's or belongs to another company (as a full edit). */
async function assertTagsInScope(tx: Tx, tenantId: string, companyId: string | null, tagIds: ReadonlyArray<string | null | undefined>) {
  const ids = [...new Set(tagIds.filter((v): v is string => !!v).map((v) => v.toLowerCase()))];
  if (ids.length === 0) return;
  const rows = await tx.select({ id: tags.id, companyId: tags.companyId }).from(tags)
    .where(and(eq(tags.tenantId, tenantId), inArray(tags.id, ids)));
  if (rows.length !== ids.length || rows.some((r) => ledger.inOtherCompany(r, companyId))) {
    throw AppError.badRequest('A tag on this entry was not found', 'VALIDATION_ERROR');
  }
}

const unsupported = (message: string, details: Record<string, unknown>) => AppError.badRequest(message, DIMENSION_EDIT_UNSUPPORTED, details);

/** The header's tag set now. */
async function headerTagSet(tx: Tx, tenantId: string, txnId: string): Promise<string[]> {
  return (await tx.select({ tagId: transactionTags.tagId }).from(transactionTags)
    .where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.transactionId, txnId)))).map((r) => r.tagId).sort();
}

/**
 * The dimension-only edit (see the module note). Returns the transaction as
 * GET /transactions/:id reads it.
 */
export async function editDimensions(
  tenantId: string, txnId: string, input: DimensionEditInput, userId?: string, companyId?: string,
) {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(transactions)
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txnId))).for('update');
    if (!row || row.status === 'deleted' || ledger.inOtherCompany(row, companyId)) throw AppError.notFound('Transaction not found');
    // A stale request is 409 STALE before anything is compared (its line ids may be old).
    checkExpectedStamp('transactions', row.id, row);
    await ledger.assertTxnVisible(tx, tenantId, row.id);
    await applyDimensions(tx, tenantId, row, input, userId);
  });
  return ledger.getTransaction(tenantId, txnId, companyId);
}

async function applyDimensions(tx: Tx, tenantId: string, row: TxnRow, input: DimensionEditInput, userId?: string) {
  if (row.txnType === 'aje') {
    throw AppError.badRequest('Adjusting journal entries are managed in the Trial Balance module', 'TB_AJE_ROUTE');
  }
  const spec = KINDS[row.txnType];
  if (!spec) throw unsupported(`Tags and custom fields of a ${row.txnType} can't be changed here`, { txnType: row.txnType });
  if (row.status === 'void') throw AppError.badRequest('A void transaction can\'t be changed', 'VALIDATION_ERROR', { status: 'void' });
  const sentValues = input.lines.some((l) => l.customValues !== undefined);
  if (sentValues && !spec.values) {
    throw unsupported(`The lines of a ${row.txnType} have no custom fields`, { txnType: row.txnType, field: 'customValues' });
  }
  // Header tags: only documents whose full edit keeps their own header tags (sales documents, printed checks, U-80).
  const headerTagsKept = SALES_TYPES.has(row.txnType) || (row.txnType === 'expense' && !!row.printStatus);
  if (input.tagIds !== undefined && !headerTagsKept) {
    throw unsupported(`A ${row.txnType} takes its tags from its lines`, { txnType: row.txnType, field: 'tagIds' });
  }

  const all = await storedLines(tx, tenantId, row.id);
  const editable = new Map(editableLines(spec.kind, all).map((l) => [l.id, l]));
  input.lines.forEach((l, i) => {
    if (!editable.has(l.lineId.toLowerCase())) {
      throw AppError.badRequest('This line can\'t be changed here', 'VALIDATION_ERROR', { path: `lines.${i}.lineId`, lineId: l.lineId });
    }
  });

  const salesDoc = SALES_TYPES.has(row.txnType);
  const sentLineProjects = input.lines.some((l) => l.projectId !== undefined);
  // Imported history (Q-P47p, RS9): tags as today; values and projects stay as imported.
  if ((sentValues || sentLineProjects || input.projectId !== undefined) && isHistorical(row)) {
    const changed = [
      ...(input.projectId !== undefined ? ['projectId'] : []),
      ...input.lines.flatMap((l, i) => [
        ...(l.customValues !== undefined ? [`lines.${i}.customValues`] : []),
        ...(l.projectId !== undefined ? [`lines.${i}.projectId`] : []),
      ]),
    ];
    throw AppError.conflict(IMPORT_HISTORICAL_LOCKED_MESSAGE, IMPORT_HISTORICAL_LOCKED, { transactionId: row.id, changed });
  }
  // A sales document's project is its header's (Q-P47ah); other documents carry it per line.
  if (input.projectId !== undefined && !salesDoc) {
    throw unsupported(`A ${row.txnType} takes its projects on its lines`, { txnType: row.txnType, field: 'projectId' });
  }
  if (salesDoc) {
    const header = input.projectId !== undefined ? input.projectId : row.projectId ?? null;
    input.lines.forEach((l, i) => {
      if (l.projectId !== undefined && (l.projectId ?? null) !== header) {
        throw projectsSvc.projectMismatch({ path: `lines.${i}.projectId`, projectId: l.projectId, documentProjectId: header });
      }
    });
  }

  await assertTagsInScope(tx, tenantId, row.companyId, [...input.lines.map((l) => l.tagId), ...(input.tagIds ?? [])]);
  // Values checked as a full edit checks them (definition, kind, line field, archived; stored values may come back unchanged).
  const values = await customFieldsSvc.lineValues(tx, tenantId, row.companyId, input.lines, all.map((l) => l.customValues));

  await guardInPlaceEdit(tx, tenantId, row);

  // Projects (RS6): the project each line ends with. A sales document's
  // header project goes on every live line (A/R and tax included); other
  // documents' lines take the project sent, else keep theirs.
  const headerProject = salesDoc ? (input.projectId !== undefined ? input.projectId : row.projectId ?? null) : null;
  const projectOf = new Map<string, string | null>();
  if (salesDoc && input.projectId !== undefined) for (const l of all) projectOf.set(l.id, headerProject);
  if (!salesDoc) {
    input.lines.forEach((l) => { if (l.projectId !== undefined) projectOf.set(l.lineId.toLowerCase(), l.projectId ?? null); });
  }
  const contactOf = new Map<string, string>();
  if (projectOf.size > 0) {
    const locked = await projectsSvc.lockProjects(tx, tenantId, row.companyId, [...projectOf.values()]);
    const had = new Set([row.projectId, ...all.map((l) => l.projectId)].filter((v): v is string => !!v));
    for (const p of locked.values()) if (!p.isActive && !had.has(p.id)) throw projectsSvc.projectInactive(p.id);
    if (salesDoc && headerProject) {
      const p = locked.get(headerProject)!;
      if ((row.contactId ?? null) !== p.customerId) throw projectsSvc.projectCustomerMismatch({ projectId: headerProject, contactId: row.contactId });
      // A billed cost on this invoice that has a project must match it (either side, Q-P47ab).
      const costs = all.filter((l) => l.lineRole === 'billable_cost' && l.billableSourceLineId).map((l) => l.billableSourceLineId!);
      if (costs.length > 0) {
        const src = await tx.select({ id: journalLines.id, projectId: journalLines.projectId }).from(journalLines)
          .where(and(eq(journalLines.tenantId, tenantId), inArray(journalLines.id, costs)));
        const off = src.find((c) => c.projectId && c.projectId !== headerProject);
        if (off) throw projectsSvc.projectMismatch({ sourceLineId: off.id, projectId: off.projectId, invoiceProjectId: headerProject, reason: 'billed_cost' });
      }
    } else if (salesDoc && input.projectId === null) {
      const costs = all.filter((l) => l.lineRole === 'billable_cost' && l.billableSourceLineId).map((l) => l.billableSourceLineId!);
      if (costs.length > 0) {
        const src = await tx.select({ id: journalLines.id, projectId: journalLines.projectId }).from(journalLines)
          .where(and(eq(journalLines.tenantId, tenantId), inArray(journalLines.id, costs)));
        const off = src.find((c) => c.projectId);
        if (off) throw projectsSvc.projectMismatch({ sourceLineId: off.id, projectId: off.projectId, invoiceProjectId: null, reason: 'billed_cost' });
      }
    }
    if (!salesDoc) {
      for (const [id, pid] of projectOf) {
        if (!pid) continue;
        const st = all.find((l) => l.id === id)!;
        const p = locked.get(pid)!;
        if (!st.contactId) contactOf.set(id, p.customerId);
        else if (st.contactId !== p.customerId) throw projectsSvc.projectCustomerMismatch({ lineId: id, projectId: pid, contactId: st.contactId });
      }
      await assertBilledLineProjects(tx, tenantId, [...projectOf].flatMap(([id, pid]) => {
        const st = all.find((l) => l.id === id)!;
        return st.billedStatus === 'billed' ? [{ lineId: id, projectId: pid }] : [];
      }));
    }
  }

  // The new tag, values, project and filled contact of each line written.
  type Next = { tagId: string | null; customValues: CustomValues | null; projectId: string | null; contactId: string | null };
  const next = new Map<string, Next>();
  const changed = (n: Next, st: StoredLine) => n.tagId !== st.tagId || !sameMap(n.customValues, st.customValues)
    || n.projectId !== st.projectId || n.contactId !== st.contactId;
  input.lines.forEach((l, i) => {
    const st = editable.get(l.lineId.toLowerCase())!;
    const tagId = l.tagId === undefined ? st.tagId : (l.tagId?.toLowerCase() ?? null);
    const v = values[i];
    const customValues = v === undefined ? st.customValues : v;
    const projectId = projectOf.has(st.id) ? projectOf.get(st.id)! : st.projectId;
    const n = { tagId, customValues, projectId, contactId: contactOf.get(st.id) ?? st.contactId };
    if (changed(n, st)) next.set(st.id, n);
    // A billed cost's markup line follows its cost line (one visible line, Q-P20w).
    if (st.lineRole === 'billable_cost' && st.billableSourceLineId) {
      for (const mk of all.filter((x) => x.lineRole === 'billable_markup' && x.billableSourceLineId === st.billableSourceLineId)) {
        const m = { tagId, customValues, projectId: projectOf.has(mk.id) ? projectOf.get(mk.id)! : projectId, contactId: mk.contactId };
        if (changed(m, mk)) next.set(mk.id, m);
      }
    }
  });
  // A sales document's header project on every other live line (A/R, tax, derived).
  for (const [id, pid] of projectOf) {
    if (next.has(id)) continue;
    const st = all.find((l) => l.id === id)!;
    if (st.projectId !== pid) next.set(id, { tagId: st.tagId, customValues: st.customValues, projectId: pid, contactId: st.contactId });
  }
  // Derived costing lines: the tag and project of their movement's item line with the lowest line_order (RS5).
  const tagAfter = (l: StoredLine) => next.get(l.id)?.tagId ?? l.tagId;
  const projectAfter = (l: StoredLine) => (next.has(l.id) ? next.get(l.id)!.projectId : l.projectId);
  const movements = new Set(all.filter((l) => isDerivedRole(l.lineRole) && l.inventoryMovementId).map((l) => l.inventoryMovementId!));
  for (const m of movements) {
    const item = all.find((l) => l.inventoryMovementId === m && !isDerivedRole(l.lineRole)); // all is in line order
    if (!item || !next.has(item.id)) continue;
    const tagId = tagAfter(item);
    const projectId = projectAfter(item);
    for (const d of all.filter((l) => l.inventoryMovementId === m && isDerivedRole(l.lineRole))) {
      if (d.tagId !== tagId || d.projectId !== projectId) next.set(d.id, { tagId, customValues: d.customValues, projectId, contactId: d.contactId });
    }
  }

  const lineTagsChanged = [...next.entries()].some(([id, n]) => n.tagId !== all.find((l) => l.id === id)!.tagId);
  const headerProjectChanged = salesDoc && input.projectId !== undefined && headerProject !== (row.projectId ?? null);
  if (next.size === 0 && input.tagIds === undefined && !headerProjectChanged) return;

  for (const [id, n] of next) {
    await tx.update(journalLines).set({ tagId: n.tagId, customValues: n.customValues, projectId: n.projectId, contactId: n.contactId })
      .where(and(eq(journalLines.tenantId, tenantId), eq(journalLines.transactionId, row.id), eq(journalLines.id, id)));
  }
  if (headerProjectChanged) {
    await tx.update(transactions).set({ projectId: headerProject })
      .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, row.id)));
  }

  // Header tags: the tags sent (else the header-only tags kept) plus, with split-level tags, the lines' tags.
  const headerBefore = await headerTagSet(tx, tenantId, row.id);
  if (input.tagIds !== undefined || (lineTagsChanged && env.TAGS_SPLIT_LEVEL_V2)) {
    const fromLinesBefore = new Set(deriveHeaderTags(all));
    const set = new Set<string>(input.tagIds?.map((t) => t.toLowerCase()) ?? headerBefore.filter((t) => !fromLinesBefore.has(t)));
    if (env.TAGS_SPLIT_LEVEL_V2) for (const t of deriveHeaderTags(all.map((l) => ({ tagId: tagAfter(l) })))) set.add(t);
    await tx.delete(transactionTags).where(and(eq(transactionTags.tenantId, tenantId), eq(transactionTags.transactionId, row.id)));
    if (set.size > 0) {
      await tx.insert(transactionTags).values([...set].map((tagId) => ({ tenantId, companyId: row.companyId ?? null, transactionId: row.id, tagId })));
    }
  }
  const headerAfter = await headerTagSet(tx, tenantId, row.id);

  // The stamp moves, so the next stale check means something (the line UPDATEs move the GL stamp, 0144).
  await tx.update(transactions).set({ updatedAt: new Date() })
    .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, row.id)));

  const changedLines = [...next.keys()].map((id) => all.find((l) => l.id === id)!);
  await auditLog(tenantId, 'update', 'transaction', row.id, {
    lines: changedLines.map((l) => ({ lineId: l.id, tagId: l.tagId, customValues: l.customValues, projectId: l.projectId, contactId: l.contactId })),
    tagIds: headerBefore,
    ...(salesDoc ? { projectId: row.projectId ?? null } : {}),
  }, {
    lines: changedLines.map((l) => ({ lineId: l.id, ...next.get(l.id)! })),
    tagIds: headerAfter,
    ...(salesDoc ? { projectId: headerProject } : {}),
    via: 'dimension_edit',
  }, userId, tx);
}
