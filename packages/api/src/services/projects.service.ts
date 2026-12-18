// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Projects (projects-v1; ClientLedger U-35, Q-235, Q-P47j). Each customer's
 * projects, with a status, an optional type from the company's list, dates
 * and an active flag, and the company's project types.
 *
 * Where a project lives on a transaction is the ledger's business
 * (ledger.service: the line columns, the share-lock and the keep rule); this
 * module owns the lists and the checks the ledger calls:
 *  - lockProjects: FOR SHARE in id order, the slot after the transaction rows
 *    (posting-lock order: transactions first, then projects; no path locks a
 *    project and then a transaction);
 *  - a re-parent locks the project FOR UPDATE, then checks use (409
 *    PROJECT_IN_USE, Q-P47aa);
 *  - a delete is refused by the RESTRICT FKs (23503 → 409 PROJECT_IN_USE).
 *
 * Company scope: a project of another company is 404 (routes) or "not found"
 * (400 on an entry); projects without a company are shared, as contacts.
 * Permissions: projects come under contacts (Q-P47ae). Must not import
 * ledger.service (ledger imports this module).
 */

import { and, asc, eq, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type {
  CreateProjectInput, CreateProjectTypeInput, ProjectFilters, ProjectTypeFilters, UpdateProjectInput, UpdateProjectTypeInput,
} from '@kis-books/shared';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import { contacts, projects, projectTypes } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { claimAndRecord } from './idempotency.service.js';
import { checkExpectedStamp } from './stale-context.js';

export type ProjectRow = typeof projects.$inferSelect;
export type ProjectTypeRow = typeof projectTypes.$inferSelect;

const otherCompany = (row: { companyId: string | null }, companyId: string | null | undefined) =>
  !!companyId && !!row.companyId && row.companyId !== companyId;

/** True for a PostgreSQL foreign-key violation (23503), on the error or its cause (drizzle wraps it). */
export function isForeignKeyViolation(err: unknown): boolean {
  const code = (e: unknown) => (e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined);
  return code(err) === '23503' || code((err as { cause?: unknown } | null)?.cause) === '23503';
}

function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown) => (e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined);
  return code(err) === '23505' || code((err as { cause?: unknown } | null)?.cause) === '23505';
}

function projectInUse(details?: Record<string, unknown>) {
  return AppError.conflict('This project is used on transactions or templates, so it can’t be deleted or moved to another customer. '
    + 'Make it inactive instead, or merge the customers.', 'PROJECT_IN_USE', details);
}

// ── Project types ───────────────────────────────────────────────────

function typeScope(companyId?: string | null): SQL | undefined {
  return companyId ? or(eq(projectTypes.companyId, companyId), isNull(projectTypes.companyId)) : undefined;
}

export async function listTypes(tenantId: string, filters: ProjectTypeFilters, companyId?: string) {
  const conditions: SQL[] = [eq(projectTypes.tenantId, tenantId)];
  const s = typeScope(companyId);
  if (s) conditions.push(s);
  if (filters.includeInactive !== true) conditions.push(eq(projectTypes.isActive, true));
  const rows = await db.select().from(projectTypes).where(and(...conditions))
    .orderBy(asc(projectTypes.sortOrder), asc(projectTypes.name), asc(projectTypes.id));
  return { data: rows };
}

async function loadType(executor: DbOrTx, tenantId: string, id: string, companyId?: string | null, lock = false): Promise<ProjectTypeRow> {
  const q = executor.select().from(projectTypes).where(and(eq(projectTypes.tenantId, tenantId), eq(projectTypes.id, id)));
  const [row] = lock ? await q.for('update').limit(1) : await q.limit(1);
  if (!row || otherCompany(row, companyId)) throw AppError.notFound('Project type not found');
  return row;
}

export async function getType(tenantId: string, id: string, companyId?: string): Promise<ProjectTypeRow> {
  return loadType(db, tenantId, id, companyId);
}

const typeNameInUse = () => AppError.conflict('A project type with this name already exists', 'PROJECT_TYPE_NAME_IN_USE');

export async function createType(tenantId: string, input: CreateProjectTypeInput, userId?: string, companyId?: string): Promise<ProjectTypeRow> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.insert(projectTypes).values({
        tenantId, companyId: companyId ?? null, name: input.name, sortOrder: input.sortOrder ?? 0,
      }).returning();
      if (!row) throw AppError.internal('Failed to create project type');
      await claimAndRecord(tx, 'project_type', row.id);
      await auditLog(tenantId, 'create', 'project_type', row.id, null, row, userId, tx);
      return row;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw typeNameInUse();
    throw err;
  }
}

export async function updateType(
  tenantId: string, id: string, input: UpdateProjectTypeInput, userId?: string, companyId?: string,
): Promise<ProjectTypeRow> {
  try {
    return await db.transaction(async (tx) => {
      const existing = await loadType(tx, tenantId, id, companyId, true);
      checkExpectedStamp('project_types', id, existing, 'This project type');
      const [row] = await tx.update(projectTypes).set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedAt: new Date(),
      }).where(and(eq(projectTypes.tenantId, tenantId), eq(projectTypes.id, id))).returning();
      if (!row) throw AppError.internal('Failed to update project type');
      await claimAndRecord(tx, 'project_type', id);
      await auditLog(tenantId, 'update', 'project_type', id, existing, row, userId, tx);
      return row;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw typeNameInUse();
    throw err;
  }
}

/** Deletes a type no project uses (409 PROJECT_TYPE_IN_USE otherwise: make it inactive instead). */
export async function removeType(tenantId: string, id: string, userId?: string, companyId?: string) {
  try {
    await db.transaction(async (tx) => {
      const existing = await loadType(tx, tenantId, id, companyId, true);
      checkExpectedStamp('project_types', id, existing, 'This project type');
      await tx.delete(projectTypes).where(and(eq(projectTypes.tenantId, tenantId), eq(projectTypes.id, id)));
      await auditLog(tenantId, 'delete', 'project_type', id, existing, null, userId, tx);
    });
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      throw AppError.conflict('Projects use this type; make it inactive instead', 'PROJECT_TYPE_IN_USE');
    }
    throw err;
  }
}

// ── Projects ────────────────────────────────────────────────────────

function projectScope(companyId?: string | null): SQL | undefined {
  return companyId ? or(eq(projects.companyId, companyId), isNull(projects.companyId)) : undefined;
}

export async function list(tenantId: string, filters: ProjectFilters, companyId?: string) {
  const conditions: SQL[] = [eq(projects.tenantId, tenantId)];
  const s = projectScope(companyId);
  if (s) conditions.push(s);
  if (filters.customerId) conditions.push(eq(projects.customerId, filters.customerId));
  if (filters.status) conditions.push(eq(projects.status, filters.status));
  if (filters.projectTypeId) conditions.push(eq(projects.projectTypeId, filters.projectTypeId));
  if (filters.includeInactive !== true) conditions.push(eq(projects.isActive, true));
  if (filters.search) conditions.push(ilike(projects.name, `%${filters.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`));
  const where = and(...conditions);
  const limit = filters.limit ?? 1000;
  const offset = filters.offset ?? 0;
  const [rows, [count]] = await Promise.all([
    db.select().from(projects).where(where).orderBy(asc(projects.name), asc(projects.id)).limit(limit).offset(offset),
    db.select({ n: sql<number>`count(*)::int` }).from(projects).where(where),
  ]);
  return { data: rows, total: Number(count?.n ?? 0) };
}

async function loadRow(executor: DbOrTx, tenantId: string, id: string, companyId?: string | null, lock = false): Promise<ProjectRow> {
  const q = executor.select().from(projects).where(and(eq(projects.tenantId, tenantId), eq(projects.id, id)));
  const [row] = lock ? await q.for('update').limit(1) : await q.limit(1);
  if (!row || otherCompany(row, companyId)) throw AppError.notFound('Project not found');
  return row;
}

export async function getById(tenantId: string, id: string, companyId?: string): Promise<ProjectRow> {
  return loadRow(db, tenantId, id, companyId);
}

/** The customer a project goes under: this tenant's and company's, a customer (or both). 400 otherwise. */
async function assertCustomer(executor: DbOrTx, tenantId: string, customerId: string, companyId?: string | null) {
  const [c] = await executor.select({ id: contacts.id, companyId: contacts.companyId, contactType: contacts.contactType })
    .from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, customerId))).limit(1);
  if (!c || otherCompany(c, companyId)) throw AppError.badRequest('Customer not found', 'VALIDATION_ERROR', { path: 'customerId' });
  if (c.contactType !== 'customer' && c.contactType !== 'both') {
    throw AppError.badRequest('A project goes under a customer', 'VALIDATION_ERROR', { path: 'customerId' });
  }
}

async function assertTypeHere(executor: DbOrTx, tenantId: string, typeId: string | null | undefined, companyId?: string | null) {
  if (!typeId) return;
  const [t] = await executor.select({ companyId: projectTypes.companyId }).from(projectTypes)
    .where(and(eq(projectTypes.tenantId, tenantId), eq(projectTypes.id, typeId))).limit(1);
  if (!t || otherCompany(t, companyId)) throw AppError.badRequest('Project type not found', 'VALIDATION_ERROR', { path: 'projectTypeId' });
}

const projectNameInUse = () => AppError.conflict('This customer already has a project with this name', 'PROJECT_NAME_IN_USE');

export async function create(tenantId: string, input: CreateProjectInput, userId?: string, companyId?: string): Promise<ProjectRow> {
  try {
    return await db.transaction(async (tx) => {
      await assertCustomer(tx, tenantId, input.customerId, companyId);
      await assertTypeHere(tx, tenantId, input.projectTypeId, companyId);
      const [row] = await tx.insert(projects).values({
        tenantId, companyId: companyId ?? null, customerId: input.customerId, name: input.name,
        status: input.status ?? 'in_progress', projectTypeId: input.projectTypeId ?? null,
        startDate: input.startDate ?? null, endDate: input.endDate ?? null, description: input.description ?? null,
        isActive: input.isActive ?? true,
      }).returning();
      if (!row) throw AppError.internal('Failed to create project');
      await claimAndRecord(tx, 'project', row.id);
      await auditLog(tenantId, 'create', 'project', row.id, null, row, userId, tx);
      return row;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw projectNameInUse();
    throw err;
  }
}

/** True when a transaction, line or template line names the project. */
export async function isUsed(executor: DbOrTx, tenantId: string, id: string): Promise<boolean> {
  const res = await executor.execute(sql`
    SELECT EXISTS (SELECT 1 FROM journal_lines WHERE tenant_id = ${tenantId} AND project_id = ${id})
        OR EXISTS (SELECT 1 FROM transactions WHERE tenant_id = ${tenantId} AND project_id = ${id})
        OR EXISTS (SELECT 1 FROM template_transaction_lines WHERE tenant_id = ${tenantId} AND project_id = ${id}) AS used`);
  return (res.rows[0] as { used?: boolean } | undefined)?.used === true;
}

export async function update(
  tenantId: string, id: string, input: UpdateProjectInput, userId?: string, companyId?: string,
): Promise<ProjectRow> {
  try {
    return await db.transaction(async (tx) => {
      // FOR UPDATE first, then the checks (review S9): a posting that
      // share-locked the project has committed, a later one waits.
      const existing = await loadRow(tx, tenantId, id, companyId, true);
      checkExpectedStamp('projects', id, existing, 'This project');
      if (input.customerId !== undefined && input.customerId !== existing.customerId) {
        await assertCustomer(tx, tenantId, input.customerId, existing.companyId ?? companyId);
        if (await isUsed(tx, tenantId, id)) throw projectInUse({ projectId: id });
      }
      if (input.projectTypeId !== undefined) await assertTypeHere(tx, tenantId, input.projectTypeId, existing.companyId ?? companyId);
      const startDate = input.startDate !== undefined ? input.startDate : existing.startDate;
      const endDate = input.endDate !== undefined ? input.endDate : existing.endDate;
      if (startDate && endDate && endDate < startDate) {
        throw AppError.badRequest('The end date can’t be before the start date', 'VALIDATION_ERROR', { path: 'endDate' });
      }
      const [row] = await tx.update(projects).set({
        ...(input.customerId !== undefined ? { customerId: input.customerId } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.projectTypeId !== undefined ? { projectTypeId: input.projectTypeId } : {}),
        ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
        ...(input.endDate !== undefined ? { endDate: input.endDate } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedAt: new Date(),
      }).where(and(eq(projects.tenantId, tenantId), eq(projects.id, id))).returning();
      if (!row) throw AppError.internal('Failed to update project');
      await claimAndRecord(tx, 'project', id);
      await auditLog(tenantId, 'update', 'project', id, existing, row, userId, tx);
      return row;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw projectNameInUse();
    throw err;
  }
}

/** Deletes an unused project; the RESTRICT FKs refuse a used one (409 PROJECT_IN_USE). */
export async function remove(tenantId: string, id: string, userId?: string, companyId?: string) {
  try {
    await db.transaction(async (tx) => {
      const existing = await loadRow(tx, tenantId, id, companyId, true);
      checkExpectedStamp('projects', id, existing, 'This project');
      await tx.delete(projects).where(and(eq(projects.tenantId, tenantId), eq(projects.id, id)));
      await auditLog(tenantId, 'delete', 'project', id, existing, null, userId, tx);
    });
  } catch (err) {
    if (isForeignKeyViolation(err)) throw projectInUse({ projectId: id });
    throw err;
  }
}

// ── Checks for the ledger and the dimension edit ────────────────────

export interface LockedProject { id: string; customerId: string; isActive: boolean; companyId: string | null }

/**
 * Share-locks the named projects (FOR SHARE, in id order) and returns them by
 * id. Called after the transaction rows (posting-lock order). A project of
 * another tenant or company is 400 VALIDATION_ERROR (not found).
 */
export async function lockProjects(
  tx: Tx, tenantId: string, companyId: string | null | undefined, ids: ReadonlyArray<string | null | undefined>,
): Promise<Map<string, LockedProject>> {
  const unique = [...new Set(ids.filter((v): v is string => !!v))].sort();
  if (unique.length === 0) return new Map();
  const rows = await tx.select({ id: projects.id, customerId: projects.customerId, isActive: projects.isActive, companyId: projects.companyId })
    .from(projects).where(and(eq(projects.tenantId, tenantId), inArray(projects.id, unique)))
    .orderBy(asc(projects.id)).for('share');
  const byId = new Map(rows.filter((r) => !otherCompany(r, companyId)).map((r) => [r.id, r]));
  const missing = unique.find((id) => !byId.has(id));
  if (missing) throw AppError.badRequest('A project on this entry was not found', 'VALIDATION_ERROR', { projectId: missing });
  return byId;
}

export function projectCustomerMismatch(details: Record<string, unknown>) {
  return AppError.badRequest('This project belongs to another customer. Pick a project of this customer, or no project.',
    'PROJECT_CUSTOMER_MISMATCH', details);
}

export function projectInactive(projectId: string) {
  return AppError.badRequest('This project is inactive. Make it active, or pick another project.', 'PROJECT_INACTIVE', { projectId });
}

export function projectMismatch(details: Record<string, unknown>) {
  return AppError.badRequest('The project here must be the document’s project (for a billed cost, its invoice’s project).',
    'PROJECT_MISMATCH', details);
}
