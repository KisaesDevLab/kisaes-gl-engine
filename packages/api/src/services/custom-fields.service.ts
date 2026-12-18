// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Custom fields (custom-fields-v1; ClientLedger U-338, Q-P47a/b/p). A company
 * defines its own fields for customers, vendors, items and the lines of its
 * forms; values are stored in the custom_values jsonb of contacts, items and
 * journal_lines, keyed by the field's id. Values are reporting only: they
 * post nothing, are never money and are never summed.
 *
 * Kinds and stored shapes: text (string, at most 255), number (a decimal
 * string, at most 12 integer digits and 4 places; never a float), date
 * (YYYY-MM-DD), yes_no (boolean), choice (one of the field's choices, as
 * the field spells it). null or "" clears a value; an empty map is stored
 * as NULL.
 *
 * Archived fields and removed choices: a value the record (or, for lines,
 * the transaction) already has may be sent back unchanged, so old records
 * stay editable; a new or changed value needs an active field and a current
 * choice.
 *
 * Company scope: a field of another company is 404 (routes) or an unknown
 * field (values); fields without a company are shared, as price levels.
 * Must not import ledger.service (ledger imports this module).
 */

import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  CUSTOM_DATE_RE, CUSTOM_FIELD_LIMIT, CUSTOM_NUMBER_RE,
  type CreateCustomFieldInput, type CustomFieldAppliesTo, type CustomFieldFilters, type CustomValues,
  type CustomValuesInput, type UpdateCustomFieldInput,
} from '@kis-books/shared';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import { customFields } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { claimAndRecord } from './idempotency.service.js';
import { checkExpectedStamp } from './stale-context.js';

export type CustomFieldRow = typeof customFields.$inferSelect;
export type { CustomValues };

const otherCompany = (row: { companyId: string | null }, companyId: string | null | undefined) =>
  !!companyId && !!row.companyId && row.companyId !== companyId;

function scope(companyId?: string | null) {
  return companyId ? or(eq(customFields.companyId, companyId), isNull(customFields.companyId)) : undefined;
}

export async function list(tenantId: string, filters: CustomFieldFilters, companyId?: string) {
  const conditions = [eq(customFields.tenantId, tenantId)];
  const s = scope(companyId);
  if (s) conditions.push(s);
  if (filters.appliesTo) conditions.push(eq(customFields.appliesTo, filters.appliesTo));
  if (filters.includeArchived !== true) conditions.push(eq(customFields.isArchived, false));
  const rows = await db.select().from(customFields).where(and(...conditions))
    .orderBy(asc(customFields.appliesTo), asc(customFields.sortOrder), asc(customFields.name), asc(customFields.id));
  return { data: rows };
}

async function loadRow(executor: DbOrTx, tenantId: string, id: string, companyId?: string | null, lock = false): Promise<CustomFieldRow> {
  const q = executor.select().from(customFields).where(and(eq(customFields.tenantId, tenantId), eq(customFields.id, id)));
  const [row] = lock ? await q.for('update').limit(1) : await q.limit(1);
  if (!row || otherCompany(row, companyId)) throw AppError.notFound('Custom field not found');
  return row;
}

export async function getById(tenantId: string, id: string, companyId?: string): Promise<CustomFieldRow> {
  return loadRow(db, tenantId, id, companyId);
}

/** One writer at a time per company and kind of record: the limit and the name check hold under it. */
async function lockKind(tx: Tx, tenantId: string, companyId: string | null | undefined, appliesTo: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`custom-fields:${tenantId}:${companyId ?? '-'}:${appliesTo}`}, 0))`);
}

async function assertNameFree(tx: Tx, tenantId: string, companyId: string | null | undefined, appliesTo: string, name: string, exceptId?: string) {
  const conditions = [eq(customFields.tenantId, tenantId), eq(customFields.appliesTo, appliesTo), sql`lower(${customFields.name}) = lower(${name})`];
  const s = scope(companyId);
  if (s) conditions.push(s);
  const rows = await tx.select({ id: customFields.id }).from(customFields).where(and(...conditions));
  if (rows.some((r) => r.id !== exceptId)) {
    throw AppError.conflict('A custom field with this name already exists', 'CUSTOM_FIELD_NAME_IN_USE');
  }
}

/** At most CUSTOM_FIELD_LIMIT active fields per company and kind of record (archived fields don't count). */
async function assertRoom(tx: Tx, tenantId: string, companyId: string | null | undefined, appliesTo: string) {
  const conditions = [eq(customFields.tenantId, tenantId), eq(customFields.appliesTo, appliesTo), eq(customFields.isArchived, false)];
  const s = scope(companyId);
  if (s) conditions.push(s);
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(customFields).where(and(...conditions));
  if ((row?.n ?? 0) >= CUSTOM_FIELD_LIMIT) {
    throw AppError.conflict(`You can have up to ${CUSTOM_FIELD_LIMIT} custom fields here. Archive one first.`,
      'CUSTOM_FIELD_LIMIT', { limit: CUSTOM_FIELD_LIMIT, appliesTo });
  }
}

export async function create(tenantId: string, input: CreateCustomFieldInput, userId?: string, companyId?: string): Promise<CustomFieldRow> {
  return db.transaction(async (tx) => {
    await lockKind(tx, tenantId, companyId, input.appliesTo);
    await assertNameFree(tx, tenantId, companyId, input.appliesTo, input.name);
    await assertRoom(tx, tenantId, companyId, input.appliesTo);
    const [row] = await tx.insert(customFields).values({
      tenantId, companyId: companyId ?? null, appliesTo: input.appliesTo, name: input.name, kind: input.kind,
      choices: input.kind === 'choice' ? input.choices ?? [] : null,
      lineForms: input.appliesTo === 'line' ? input.lineForms ?? null : null,
      sortOrder: input.sortOrder ?? 0,
    }).returning();
    if (!row) throw AppError.internal('Failed to create custom field');
    await claimAndRecord(tx, 'custom_field', row.id);
    await auditLog(tenantId, 'create', 'custom_field', row.id, null, row, userId, tx);
    return row;
  });
}

export async function update(
  tenantId: string, id: string, input: UpdateCustomFieldInput, userId?: string, companyId?: string,
): Promise<CustomFieldRow> {
  return db.transaction(async (tx) => {
    const peek = await loadRow(tx, tenantId, id, companyId);
    await lockKind(tx, tenantId, peek.companyId ?? companyId, peek.appliesTo);
    const existing = await loadRow(tx, tenantId, id, companyId, true);
    // The route's stamp (U-291), compared under this row lock.
    checkExpectedStamp('custom_fields', id, existing, 'This custom field');
    if (input.choices !== undefined && existing.kind !== 'choice') {
      throw AppError.badRequest('Only a pick-list has choices', 'VALIDATION_ERROR');
    }
    if (input.lineForms !== undefined && existing.appliesTo !== 'line') {
      throw AppError.badRequest('Only a line field has forms', 'VALIDATION_ERROR');
    }
    if (input.name !== undefined && input.name.toLowerCase() !== existing.name.toLowerCase()) {
      await assertNameFree(tx, tenantId, existing.companyId ?? companyId, existing.appliesTo, input.name, id);
    }
    if (input.isArchived === false && existing.isArchived) {
      await assertRoom(tx, tenantId, existing.companyId ?? companyId, existing.appliesTo);
    }
    const [row] = await tx.update(customFields).set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.choices !== undefined ? { choices: input.choices } : {}),
      ...(input.lineForms !== undefined ? { lineForms: input.lineForms } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      ...(input.isArchived !== undefined ? { isArchived: input.isArchived } : {}),
      updatedAt: new Date(),
    }).where(and(eq(customFields.tenantId, tenantId), eq(customFields.id, id))).returning();
    if (!row) throw AppError.internal('Failed to update custom field');
    await claimAndRecord(tx, 'custom_field', id);
    await auditLog(tenantId, 'update', 'custom_field', id, existing, row, userId, tx);
    return row;
  });
}

/** How many records hold a value of the field: customers / vendors, items and transaction lines. */
async function usage(executor: DbOrTx, tenantId: string, id: string) {
  const res = await executor.execute(sql`
    SELECT
      (SELECT count(*)::int FROM contacts WHERE tenant_id = ${tenantId} AND custom_values ? ${id}) AS contacts,
      (SELECT count(*)::int FROM items WHERE tenant_id = ${tenantId} AND custom_values ? ${id}) AS items,
      (SELECT count(*)::int FROM journal_lines WHERE tenant_id = ${tenantId} AND custom_values ? ${id}) AS lines`);
  const r = (res.rows[0] ?? {}) as { contacts?: number; items?: number; lines?: number };
  return { contacts: Number(r.contacts ?? 0), items: Number(r.items ?? 0), lines: Number(r.lines ?? 0) };
}

/** Deletes a field no record has a value of (409 CUSTOM_FIELD_IN_USE otherwise: archive it instead). */
export async function remove(tenantId: string, id: string, userId?: string, companyId?: string) {
  await db.transaction(async (tx) => {
    const existing = await loadRow(tx, tenantId, id, companyId, true);
    checkExpectedStamp('custom_fields', id, existing, 'This custom field');
    const used = await usage(tx, tenantId, id);
    if (used.contacts + used.items + used.lines > 0) {
      throw AppError.conflict('Records still have a value in this field; archive it instead', 'CUSTOM_FIELD_IN_USE', used);
    }
    await tx.delete(customFields).where(and(eq(customFields.tenantId, tenantId), eq(customFields.id, id)));
    await auditLog(tenantId, 'delete', 'custom_field', id, existing, null, userId, tx);
  });
}

// ── Values ──────────────────────────────────────────────────────────

function validDate(v: string): boolean {
  if (!CUSTOM_DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const sameValue = (a: unknown, b: unknown) => a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b);

/** A value as stored, or undefined to clear it. Throws 400 VALIDATION_ERROR (details.fieldId, details.path). */
function normalizeOne(field: CustomFieldRow, raw: string | boolean | null, path: string, kept: boolean): string | boolean | undefined {
  const bad = (message: string) => AppError.badRequest(message, 'VALIDATION_ERROR', { fieldId: field.id, path });
  if (raw === null) return undefined;
  if (typeof raw === 'string' && raw.trim() === '') return undefined;
  switch (field.kind) {
    case 'yes_no':
      if (typeof raw !== 'boolean') throw bad(`${field.name} takes yes or no (true or false)`);
      return raw;
    case 'number': {
      const v = typeof raw === 'string' ? raw.trim() : '';
      if (!CUSTOM_NUMBER_RE.test(v)) throw bad(`${field.name} takes a number with at most 12 digits before and 4 after the point`);
      return v;
    }
    case 'date': {
      const v = typeof raw === 'string' ? raw.trim() : '';
      if (!validDate(v)) throw bad(`${field.name} takes a date (YYYY-MM-DD)`);
      return v;
    }
    case 'choice': {
      if (typeof raw !== 'string') throw bad(`${field.name} takes one of its choices`);
      const v = raw.trim();
      if (kept) return v;
      const match = (field.choices ?? []).find((c) => c.toLowerCase() === v.toLowerCase());
      if (!match) throw bad(`"${v}" is not one of the choices of ${field.name}`);
      return match;
    }
    default: {
      if (typeof raw !== 'string') throw bad(`${field.name} takes text`);
      return raw.trim();
    }
  }
}

async function loadFields(executor: DbOrTx, tenantId: string, ids: readonly string[]): Promise<Map<string, CustomFieldRow>> {
  if (ids.length === 0) return new Map();
  const rows = await executor.select().from(customFields)
    .where(and(eq(customFields.tenantId, tenantId), inArray(customFields.id, [...ids])));
  return new Map(rows.map((r) => [r.id.toLowerCase(), r]));
}

/**
 * Checks and normalizes the values of one map against the fields. `allowed`
 * says which fields a record of this kind takes; `kept(id, value)` is true
 * when the value is already stored (an archived field or removed choice may
 * be sent back unchanged). Returns the stored map (null when empty).
 */
function normalizeMap(
  input: CustomValuesInput, fields: Map<string, CustomFieldRow>, companyId: string | null | undefined,
  allowed: (f: CustomFieldRow) => boolean, kept: (id: string, value: unknown) => boolean, path: string,
  base: CustomValues = {},
): CustomValues | null {
  const out: CustomValues = { ...base };
  for (const [rawId, raw] of Object.entries(input)) {
    const id = rawId.toLowerCase();
    const p = `${path}.${rawId}`;
    const field = fields.get(id);
    if (!field || otherCompany(field, companyId) || !allowed(field)) {
      throw AppError.badRequest('A custom field on this record was not found', 'VALIDATION_ERROR', { fieldId: rawId, path: p });
    }
    const isKept = kept(id, raw);
    if (field.isArchived && !isKept && raw !== null && !(typeof raw === 'string' && raw.trim() === '')) {
      throw AppError.badRequest(`${field.name} is archived`, 'VALIDATION_ERROR', { fieldId: rawId, path: p });
    }
    const v = normalizeOne(field, raw, p, isKept);
    if (v === undefined) delete out[id];
    else out[id] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Which record kinds a contact of this type takes fields of. */
function contactKinds(contactType: string | null | undefined): Set<CustomFieldAppliesTo> {
  if (contactType === 'customer') return new Set(['customer']);
  if (contactType === 'vendor') return new Set(['vendor']);
  if (contactType === 'both') return new Set(['customer', 'vendor']);
  return new Set();
}

/**
 * The custom values to store on a contact or an item: the stored map with
 * the keys sent set or (null / "") cleared; keys left out keep their values.
 * undefined when the request sends none (nothing to write).
 */
export async function recordValues(
  executor: DbOrTx, tenantId: string, companyId: string | null | undefined,
  target: { kind: 'contact'; contactType: string | null | undefined } | { kind: 'item' },
  input: CustomValuesInput | undefined, stored: CustomValues | null | undefined,
): Promise<CustomValues | null | undefined> {
  if (input === undefined) return undefined;
  const fields = await loadFields(executor, tenantId, Object.keys(input));
  const kinds: Set<string> = target.kind === 'item' ? new Set(['item']) : contactKinds(target.contactType);
  const current = stored ?? {};
  return normalizeMap(input, fields, companyId, (f) => kinds.has(f.appliesTo),
    (id, v) => sameValue(current[id], typeof v === 'string' ? v.trim() : v), 'customValues', current);
}

/**
 * The custom values of a transaction's lines, checked (line fields only)
 * and normalized, one entry per line: null for a line without values,
 * undefined when the line sends none. `stored` holds the values the
 * transaction has now (edits): those may be sent back unchanged on any line
 * even when their field is archived or the choice was removed.
 */
export async function lineValues(
  executor: DbOrTx, tenantId: string, companyId: string | null | undefined,
  lines: ReadonlyArray<{ customValues?: CustomValuesInput | CustomValues | null }>,
  stored: ReadonlyArray<CustomValues | null> = [],
): Promise<Array<CustomValues | null | undefined>> {
  const ids = new Set<string>();
  for (const l of lines) for (const k of Object.keys(l.customValues ?? {})) ids.add(k);
  if (ids.size === 0) return lines.map((l) => (l.customValues === undefined ? undefined : null));
  const fields = await loadFields(executor, tenantId, [...ids]);
  const keptSet = new Set(stored.flatMap((m) => Object.entries(m ?? {}).map(([k, v]) => `${k.toLowerCase()}|${JSON.stringify(v)}`)));
  return lines.map((l, i) => {
    if (l.customValues === undefined) return undefined;
    if (l.customValues === null) return null;
    return normalizeMap(l.customValues, fields, companyId, (f) => f.appliesTo === 'line',
      (id, v) => keptSet.has(`${id}|${JSON.stringify(typeof v === 'string' ? v.trim() : v)}`), `lines.${i}.customValues`);
  });
}

/** True when any of the maps holds a value. */
export function anyValues(maps: ReadonlyArray<CustomValues | null | undefined>): boolean {
  return maps.some((m) => !!m && Object.keys(m).length > 0);
}

/** Two amounts as equal decimals ("100.0000" and "100"); null and "" read as 0. */
function sameAmount(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (v: string | null | undefined) => {
    const s = (v ?? '').trim();
    if (!/^-?\d+(\.\d+)?$/.test(s)) return s === '' ? '0' : s;
    const [i, f = ''] = s.replace(/^-/, '').split('.');
    const int = i!.replace(/^0+(?=\d)/, '');
    const frac = f.replace(/0+$/, '');
    const body = frac ? `${int}.${frac}` : int;
    return body === '0' ? '0' : (s.startsWith('-') ? `-${body}` : body);
  };
  return norm(a) === norm(b);
}

/**
 * The line values an edit keeps when its lines send no customValues (a client
 * that doesn't know custom fields; owner decision 2026-12-12). Each line sent
 * takes the values of the first stored line, in stored order, with the same
 * account, debit and credit not yet taken; other lines get none. Returns one
 * entry per line sent and the number of stored values (keys) no line took.
 */
export function carryLineValues(
  stored: ReadonlyArray<{ accountId: string; debit: string | null; credit: string | null; cv: CustomValues | null }>,
  sent: ReadonlyArray<{ accountId: string; debit?: string | null; credit?: string | null }>,
): { values: Array<CustomValues | null>; droppedValues: number } {
  const taken = new Set<number>();
  const values = sent.map((l) => {
    const idx = stored.findIndex((s, i) => !taken.has(i) && s.cv && Object.keys(s.cv).length > 0
      && s.accountId.toLowerCase() === l.accountId.toLowerCase() && sameAmount(s.debit, l.debit) && sameAmount(s.credit, l.credit));
    if (idx < 0) return null;
    taken.add(idx);
    return stored[idx]!.cv;
  });
  let droppedValues = 0;
  stored.forEach((s, i) => { if (!taken.has(i) && s.cv) droppedValues += Object.keys(s.cv).length; });
  return { values, droppedValues };
}

/**
 * The line projects an edit keeps when its lines send no projectId (projects-v1
 * keep rule, the owner's custom-values rule applied to projects; projects
 * re-check PB1). Other than sales documents only (they take the header
 * project). `stored` is the transaction's form lines in line order: no void
 * reversals and no derived costing roles, so derived lines are never paired
 * or counted as dropped. Two passes:
 *  (a) a billed line keeps the project of the stored line whose id
 *      planBillableColumns carries over to it (`billedCarry`: sent index →
 *      stored line id), so a billed cost never takes an identical unbilled
 *      line's project (PB3);
 *  (b) each other sent line takes the project of the first unused stored
 *      line, in line order, with the same account, debit, credit, contact and
 *      item, so a line whose customer changed never carries another
 *      customer's project.
 * Returns one entry per sent line and the stored projects no line took.
 */
export function carryLineProjects(
  stored: ReadonlyArray<{ id: string; accountId: string; debit: string | null; credit: string | null; contactId: string | null; itemId: string | null; projectId: string | null }>,
  sent: ReadonlyArray<{ accountId: string; debit?: string | null; credit?: string | null; contactId?: string | null; itemId?: string | null }>,
  billedCarry: ReadonlyMap<number, string> = new Map(),
): { projects: Array<string | null>; dropped: Array<{ projectId: string; accountId: string; debit: string | null; credit: string | null }> } {
  const taken = new Set<number>();
  const projects: Array<string | null> = sent.map(() => null);
  billedCarry.forEach((storedId, i) => {
    const idx = stored.findIndex((s) => s.id === storedId);
    if (idx < 0) return;
    taken.add(idx);
    projects[i] = stored[idx]!.projectId;
  });
  const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();
  sent.forEach((l, i) => {
    if (billedCarry.has(i)) return;
    const idx = stored.findIndex((s, j) => !taken.has(j) && s.projectId !== null
      && same(s.accountId, l.accountId) && sameAmount(s.debit, l.debit) && sameAmount(s.credit, l.credit)
      && same(s.contactId, l.contactId) && same(s.itemId, l.itemId));
    if (idx < 0) return;
    taken.add(idx);
    projects[i] = stored[idx]!.projectId;
  });
  const dropped = stored.flatMap((s, j) => (!taken.has(j) && s.projectId
    ? [{ projectId: s.projectId, accountId: s.accountId, debit: s.debit, credit: s.credit }] : []));
  return { projects, dropped };
}
