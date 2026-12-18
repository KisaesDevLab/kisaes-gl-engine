// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Saved report transfer (U-220, capability report-defs-transfer-v1;
 * ClientLedger A09 `.clreport`). Generic: any client can offer the same file.
 *
 * Export turns saved reports into id-free definitions: every id at an id path
 * (the paths parseDefinition accepts) becomes the token "$ref:N", and
 * `references[N]` describes what it named (kind, name, number, account type,
 * contact type, tag group, budget year) so another company can match it.
 * One reference per distinct id per report. An id that is no longer a row of
 * this company exports as {kind, missing: true} with no name. Each exported
 * report writes one audit row (action download, entity report_definition,
 * after {kind, reportKey, format: 'clreport'}; no names).
 *
 * Import preview matches the references in this company (tenant rows shared
 * or of this company, inactive rows included):
 *   - account: by number when the reference has one, and only when that
 *     account's name also equals the reference's (case and spacing aside;
 *     Q-PRA2d, report-refs-v1); when it has none, by name (case-insensitive,
 *     trimmed). A number whose account has another name, or a number with no
 *     account (Q-A09v), is unresolved: candidates are the account with that
 *     number, then the accounts of the same name. Id sites: see
 *     report-definition-refs.ts.
 *   - contact: by name and type (customer: customer or both; vendor: vendor
 *     or both; both: any).
 *   - item: by name. tag: by name and its group's name (no group = no group).
 *   - tag group: by name. budget: by name and fiscal year.
 * One match resolves; none or several leave the reference unresolved with up
 * to 20 candidates. `choices` ("<report index>:$ref:N" -> id | null) pick an
 * id (it must be a row of this company of the reference's kind, else 400
 * VALIDATION_ERROR) or leave the reference out (null). Leaving out (drop
 * rules): an id leaves its list; a builder filter whose list empties is
 * removed; a builder group-by on a tag group is removed; a standard list may
 * be left empty (no filter); a standard tagSplit becomes null; a standard
 * columnTagGroupId is removed and columns revert to 'total'; a budgetId
 * cannot be left out (it stays unresolved). When every reference is
 * resolved or left out, the definition is checked as a save would check it
 * (parseDefinition + assertRefsInScope); a failure is `ready: false` with
 * `problem {path, code}`, not an error. Preview writes nothing.
 */

import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '../db/index.js';
import {
  accounts, budgets, contacts, customFields, items, projects, reportDefinitionGroups, reportDefinitions, tagGroups, tags, type ReportDefinitionKind,
} from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLogMany } from '../middleware/audit.js';
import {
  assertRefsInScope, canEdit, definitionNotFound, groupNotFound, parseDefinition, refCode, type Viewer,
} from './report-definitions.service.js';
import { hiddenReferences, idSites, type RefKind, type Site } from './report-definition-refs.js';
import { hiddenAccountIds, visibleAccount } from './visibility.js';

export type { RefKind };

export interface TransferReference {
  kind: RefKind;
  name?: string;
  number?: string;
  accountType?: string;
  contactType?: 'customer' | 'vendor' | 'both';
  tagGroupName?: string | null;
  fiscalYear?: number;
  /** customField (custom-fields-v1): what the field applies to. */
  appliesTo?: 'customer' | 'vendor' | 'item' | 'line';
  /** project (projects-v1): the customer the project belongs to; matched with the name. */
  customerName?: string;
  missing?: true;
}

export interface TransferReport {
  name: string;
  groupName: string | null;
  kind: ReportDefinitionKind;
  definition: Record<string, unknown>;
  references: TransferReference[];
}

/** Most reports one export or preview handles. */
export const MAX_TRANSFER_REPORTS = 200;
const MAX_CANDIDATES = 20;
const TOKEN_RE = /^\$ref:(0|[1-9]\d{0,5})$/;

const isObj = (v: unknown): v is Record<string, unknown> => Object.prototype.toString.call(v) === '[object Object]';
const norm = (s: string) => s.trim().toLowerCase();
/** Case and spacing aside (Q-PRA2d): trimmed, inner runs of white space as one space, lower case. */
const normSpaced = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const spacedSql = (col: PgColumn) => sql`lower(regexp_replace(trim(${col}), '\\s+', ' ', 'g'))`;

// ── Lookups ────────────────────────────────────────────────────────

/** Rows of this tenant, shared or of this company. */
const inCompany = (t: { tenantId: PgColumn; companyId: PgColumn }, tenantId: string, companyId: string) =>
  and(eq(t.tenantId, tenantId), or(isNull(t.companyId), eq(t.companyId, companyId)));

export interface Described { id: string; ref: TransferReference; label: string }

/** The references (and candidate labels) of rows of this company, by kind and id. Also used by Report Builder drafts (U-120). */
export async function describeRows(tenantId: string, companyId: string, kind: RefKind, ids: string[]): Promise<Map<string, Described>> {
  const out = new Map<string, Described>();
  if (ids.length === 0) return out;
  switch (kind) {
    case 'account': {
      // An account hidden from the viewer (U-33) is not described: an export names it {kind, missing: true}, a
      // choice of it is a row not in this company, and it is never a candidate.
      const rows = await db.select({ id: accounts.id, name: accounts.name, number: accounts.accountNumber, type: accounts.accountType })
        .from(accounts).where(and(inCompany(accounts, tenantId, companyId), inArray(accounts.id, ids), visibleAccount(await hiddenAccountIds(), accounts.id)));
      for (const r of rows) {
        out.set(r.id, {
          id: r.id, label: r.number ? `${r.number} · ${r.name}` : r.name,
          ref: { kind, name: r.name, ...(r.number ? { number: r.number } : {}), accountType: r.type },
        });
      }
      break;
    }
    case 'contact': {
      const rows = await db.select({ id: contacts.id, name: contacts.displayName, type: contacts.contactType })
        .from(contacts).where(and(inCompany(contacts, tenantId, companyId), inArray(contacts.id, ids)));
      for (const r of rows) {
        const ct = (['customer', 'vendor', 'both'].includes(r.type) ? r.type : 'both') as 'customer' | 'vendor' | 'both';
        out.set(r.id, { id: r.id, label: `${r.name} (${ct})`, ref: { kind, name: r.name, contactType: ct } });
      }
      break;
    }
    case 'item': {
      const rows = await db.select({ id: items.id, name: items.name }).from(items)
        .where(and(inCompany(items, tenantId, companyId), inArray(items.id, ids)));
      for (const r of rows) out.set(r.id, { id: r.id, label: r.name, ref: { kind, name: r.name } });
      break;
    }
    case 'tag': {
      const rows = await db.select({ id: tags.id, name: tags.name, groupName: tagGroups.name }).from(tags)
        .leftJoin(tagGroups, and(eq(tagGroups.id, tags.groupId), eq(tagGroups.tenantId, tenantId)))
        .where(and(inCompany(tags, tenantId, companyId), inArray(tags.id, ids)));
      for (const r of rows) {
        out.set(r.id, { id: r.id, label: r.groupName ? `${r.groupName}: ${r.name}` : r.name, ref: { kind, name: r.name, tagGroupName: r.groupName ?? null } });
      }
      break;
    }
    case 'tagGroup': {
      const rows = await db.select({ id: tagGroups.id, name: tagGroups.name }).from(tagGroups)
        .where(and(inCompany(tagGroups, tenantId, companyId), inArray(tagGroups.id, ids)));
      for (const r of rows) out.set(r.id, { id: r.id, label: r.name, ref: { kind, name: r.name } });
      break;
    }
    case 'customField': {
      // custom-fields-v1: a custom field by name and what it applies to.
      const rows = await db.select({ id: customFields.id, name: customFields.name, appliesTo: customFields.appliesTo }).from(customFields)
        .where(and(inCompany(customFields, tenantId, companyId), inArray(customFields.id, ids)));
      for (const r of rows) {
        const appliesTo = r.appliesTo as 'customer' | 'vendor' | 'item' | 'line';
        out.set(r.id, { id: r.id, label: `${r.name} (${appliesTo})`, ref: { kind, name: r.name, appliesTo } });
      }
      break;
    }
    case 'project': {
      // projects-v1: a project by name and its customer (a project name is unique per customer).
      const rows = await db.select({ id: projects.id, name: projects.name, customer: contacts.displayName }).from(projects)
        .innerJoin(contacts, and(eq(contacts.id, projects.customerId), eq(contacts.tenantId, tenantId)))
        .where(and(inCompany(projects, tenantId, companyId), inArray(projects.id, ids)));
      for (const r of rows) out.set(r.id, { id: r.id, label: `${r.customer}: ${r.name}`, ref: { kind, name: r.name, customerName: r.customer } });
      break;
    }
    case 'budget': {
      const rows = await db.select({ id: budgets.id, name: budgets.name, fy: budgets.fiscalYear }).from(budgets)
        .where(and(inCompany(budgets, tenantId, companyId), inArray(budgets.id, ids)));
      for (const r of rows) out.set(r.id, { id: r.id, label: `${r.name} (${r.fy})`, ref: { kind, name: r.name, fiscalYear: r.fy } });
      break;
    }
  }
  return out;
}

/** Rows of this company matching a reference: ids, best first (at most MAX_CANDIDATES + 1, to tell one from many). */
async function matches(tenantId: string, companyId: string, ref: TransferReference): Promise<{ exact: string[]; byName: string[] }> {
  const name = ref.name?.trim();
  if (ref.missing || !name) return { exact: [], byName: [] };
  const lim = MAX_CANDIDATES + 1;
  const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);
  switch (ref.kind) {
    case 'account': {
      // Case and spacing aside, with or without a number (Q-PRA2d; review M-8). Never an account hidden from the viewer (U-33).
      const visible = visibleAccount(await hiddenAccountIds(), accounts.id);
      const byName = ids(await db.select({ id: accounts.id }).from(accounts)
        .where(and(inCompany(accounts, tenantId, companyId), sql`${spacedSql(accounts.name)} = ${normSpaced(name)}`, visible))
        .orderBy(accounts.accountNumber, accounts.id).limit(lim));
      if (ref.number && ref.number.trim()) {
        // Q-PRA2d (report-refs-v1): the number matches only with the name (case and spacing aside). A row with the
        // number and another name is a candidate, never a match; then the rows of that name (Q-A09v).
        const numbered = await db.select({ id: accounts.id, name: accounts.name }).from(accounts)
          .where(and(inCompany(accounts, tenantId, companyId), eq(accounts.accountNumber, ref.number.trim()), visible)).limit(lim);
        const exact = numbered.filter((r) => normSpaced(r.name) === normSpaced(name)).map((r) => r.id);
        if (exact.length > 0) return { exact, byName };
        return { exact: [], byName: [...new Set([...ids(numbered), ...byName])].slice(0, lim) };
      }
      return { exact: byName, byName };
    }
    case 'contact': {
      const types = ref.contactType === 'customer' ? ['customer', 'both'] : ref.contactType === 'vendor' ? ['vendor', 'both'] : null;
      const exact = ids(await db.select({ id: contacts.id }).from(contacts)
        .where(and(inCompany(contacts, tenantId, companyId), sql`lower(trim(${contacts.displayName})) = ${norm(name)}`,
          types ? inArray(contacts.contactType, types) : sql`TRUE`))
        .orderBy(contacts.displayName, contacts.id).limit(lim));
      return { exact, byName: exact };
    }
    case 'item': {
      const exact = ids(await db.select({ id: items.id }).from(items)
        .where(and(inCompany(items, tenantId, companyId), sql`lower(trim(${items.name})) = ${norm(name)}`)).orderBy(items.id).limit(lim));
      return { exact, byName: exact };
    }
    case 'tag': {
      const group = ref.tagGroupName?.trim();
      const exact = ids(await db.select({ id: tags.id }).from(tags)
        .leftJoin(tagGroups, and(eq(tagGroups.id, tags.groupId), eq(tagGroups.tenantId, tenantId)))
        .where(and(inCompany(tags, tenantId, companyId), sql`lower(trim(${tags.name})) = ${norm(name)}`,
          group ? sql`lower(trim(${tagGroups.name})) = ${norm(group)}` : isNull(tags.groupId)))
        .orderBy(tags.id).limit(lim));
      return { exact, byName: exact };
    }
    case 'tagGroup': {
      const exact = ids(await db.select({ id: tagGroups.id }).from(tagGroups)
        .where(and(inCompany(tagGroups, tenantId, companyId), sql`lower(trim(${tagGroups.name})) = ${norm(name)}`)).orderBy(tagGroups.id).limit(lim));
      return { exact, byName: exact };
    }
    case 'customField': {
      const exact = ids(await db.select({ id: customFields.id }).from(customFields)
        .where(and(inCompany(customFields, tenantId, companyId), sql`lower(trim(${customFields.name})) = ${norm(name)}`,
          ref.appliesTo ? eq(customFields.appliesTo, ref.appliesTo) : sql`TRUE`))
        .orderBy(customFields.isArchived, customFields.id).limit(lim));
      return { exact, byName: exact };
    }
    case 'project': {
      // projects-v1: by name and customer; without a customer name, every project of that name is a candidate.
      const customer = ref.customerName?.trim();
      const exact = ids(await db.select({ id: projects.id }).from(projects)
        .innerJoin(contacts, and(eq(contacts.id, projects.customerId), eq(contacts.tenantId, tenantId)))
        .where(and(inCompany(projects, tenantId, companyId), sql`lower(trim(${projects.name})) = ${norm(name)}`,
          customer ? sql`lower(trim(${contacts.displayName})) = ${norm(customer)}` : sql`TRUE`))
        .orderBy(projects.id).limit(lim));
      return { exact, byName: exact };
    }
    case 'budget': {
      const exact = ids(await db.select({ id: budgets.id }).from(budgets)
        .where(and(inCompany(budgets, tenantId, companyId), sql`lower(trim(${budgets.name})) = ${norm(name)}`,
          ref.fiscalYear !== undefined ? eq(budgets.fiscalYear, ref.fiscalYear) : sql`TRUE`))
        .orderBy(budgets.id).limit(lim));
      return { exact, byName: exact };
    }
  }
}

// ── Export ─────────────────────────────────────────────────────────

export async function exportDefinitions(tenantId: string, companyId: string, userId: string | undefined, input: { ids: string[] } | { groupId: string }): Promise<{ reports: TransferReport[] }> {
  const live = and(eq(reportDefinitions.tenantId, tenantId), eq(reportDefinitions.companyId, companyId), isNull(reportDefinitions.deletedAt));
  let rows: Array<typeof reportDefinitions.$inferSelect>;
  if ('groupId' in input) {
    const [g] = await db.select({ id: reportDefinitionGroups.id }).from(reportDefinitionGroups)
      .where(and(eq(reportDefinitionGroups.tenantId, tenantId), eq(reportDefinitionGroups.companyId, companyId),
        isNull(reportDefinitionGroups.deletedAt), eq(reportDefinitionGroups.id, input.groupId))).limit(1);
    if (!g) throw groupNotFound();
    rows = await db.select().from(reportDefinitions).where(and(live, eq(reportDefinitions.groupId, input.groupId)))
      .orderBy(sql`lower(${reportDefinitions.name})`, reportDefinitions.id).limit(MAX_TRANSFER_REPORTS + 1);
    if (rows.length > MAX_TRANSFER_REPORTS) {
      throw AppError.badRequest(`A file holds at most ${MAX_TRANSFER_REPORTS} reports; this group has more.`, 'VALIDATION_ERROR', { field: 'groupId', limit: MAX_TRANSFER_REPORTS });
    }
  } else {
    const want = [...new Set(input.ids.map((x) => x.toLowerCase()))];
    const found = await db.select().from(reportDefinitions).where(and(live, inArray(reportDefinitions.id, want)));
    if (found.length !== want.length) throw definitionNotFound();
    const by = new Map(found.map((r) => [r.id, r]));
    rows = want.map((id) => by.get(id)!);
  }

  const groupIds = [...new Set(rows.map((r) => r.groupId).filter((x): x is string => !!x))];
  const groupNames = new Map<string, string>();
  if (groupIds.length) {
    for (const g of await db.select({ id: reportDefinitionGroups.id, name: reportDefinitionGroups.name }).from(reportDefinitionGroups)
      .where(and(eq(reportDefinitionGroups.tenantId, tenantId), inArray(reportDefinitionGroups.id, groupIds), isNull(reportDefinitionGroups.deletedAt)))) {
      groupNames.set(g.id, g.name);
    }
  }

  // Describe every id of every report in one query per kind.
  const prepared = rows.map((r) => {
    const definition = JSON.parse(JSON.stringify(r.definitionJson)) as Record<string, unknown>;
    const { sites, compact } = idSites(definition);
    return { r, definition, sites, compact };
  });
  const byKind = new Map<RefKind, Set<string>>();
  for (const p of prepared) {
    for (const s of p.sites) {
      const v = s.get();
      if (typeof v === 'string') { const set = byKind.get(s.kind) ?? new Set(); set.add(v.toLowerCase()); byKind.set(s.kind, set); }
    }
  }
  const described = new Map<string, Described>();
  for (const [kind, ids] of byKind) {
    for (const [id, d] of await describeRows(tenantId, companyId, kind, [...ids])) described.set(`${kind}:${id}`, d);
  }

  const reports: TransferReport[] = prepared.map(({ r, definition, sites, compact }) => {
    const references: TransferReference[] = [];
    const index = new Map<string, number>();
    for (const s of sites) {
      const v = s.get();
      if (typeof v !== 'string') continue;
      const key = `${s.kind}:${v.toLowerCase()}`;
      let n = index.get(key);
      if (n === undefined) {
        n = references.length;
        index.set(key, n);
        references.push(described.get(key)?.ref ?? { kind: s.kind, missing: true });
      }
      s.set(`$ref:${n}`);
    }
    compact();
    return { name: r.name, groupName: r.groupId ? groupNames.get(r.groupId) ?? null : null, kind: r.kind, definition, references };
  });

  if (rows.length > 0) {
    await auditLogMany(tenantId, rows.map((r) => ({
      action: 'download' as const, entityType: 'report_definition', entityId: r.id, before: null,
      after: { kind: r.kind, reportKey: (r.definitionJson as { reportKey?: unknown }).reportKey ?? null, format: 'clreport' },
    })), userId);
  }
  return { reports };
}

// ── Import preview ─────────────────────────────────────────────────

export interface PreviewInput {
  reports: Array<{ name: string; groupName?: string | null; kind: ReportDefinitionKind; definition: unknown; references: TransferReference[] }>;
  choices?: Record<string, string | null>;
}

export interface PreviewReport {
  name: string;
  kind: ReportDefinitionKind;
  ready: boolean;
  definition: unknown;
  unresolved: Array<{ ref: string; reference: TransferReference; candidates: Array<{ id: string; label: string }> }>;
  dropped: Array<{ ref: string; effect: string }>;
  groupId: string | null;
  nameTaken: { id: string; version: number; kind: ReportDefinitionKind; canEdit: boolean } | null;
  problem?: { path: string; code: string };
}

function fileInvalid(message: string, path: string, code?: string): AppError {
  return AppError.badRequest(message, 'DEFINITION_INVALID', code ? { path, code } : { path });
}

const KIND_TABLE: Record<RefKind, string> = { account: 'accounts', contact: 'contacts', item: 'items', tag: 'tags', tagGroup: 'tagGroups', budget: 'budgets', customField: 'customFields', project: 'projects' };

export async function previewImport(tenantId: string, companyId: string, viewer: Viewer, input: PreviewInput): Promise<{ reports: PreviewReport[] }> {
  const choices = input.choices ?? {};
  // Shape checks first (whole request): newer schema, kind, tokens.
  const work = input.reports.map((rep, i) => {
    const base = `reports.${i}.definition`;
    if (!isObj(rep.definition)) throw fileInvalid('A report in the file has no definition.', base);
    const sv = rep.definition['schemaVersion'];
    if (typeof sv === 'number' && Number.isInteger(sv) && sv > 1) {
      throw fileInvalid('This report was saved by a newer version. Update to open it.', `${base}.schemaVersion`, 'SCHEMA_NEWER');
    }
    if (rep.definition['kind'] !== rep.kind) throw fileInvalid('kind must match definition.kind.', `reports.${i}.kind`);
    const definition = JSON.parse(JSON.stringify(rep.definition)) as Record<string, unknown>;
    const { sites, compact } = idSites(definition);
    const at = sites.map((s) => {
      const v = s.get();
      const m = typeof v === 'string' ? TOKEN_RE.exec(v) : null;
      if (!m) throw fileInvalid('A report file names things only by reference ("$ref:N").', s.path.replace(/^definition/, base));
      const n = Number(m[1]);
      if (n >= rep.references.length) throw fileInvalid(`$ref:${n} has no reference.`, s.path.replace(/^definition/, base));
      return { site: s, n };
    });
    return { rep, i, definition, at, compact };
  });
  // Choices: well formed, of a report and reference that exist, ids in scope and of the reference's kind.
  const chosenIds = new Map<RefKind, Set<string>>();
  for (const [key, id] of Object.entries(choices)) {
    const m = /^(\d+):\$ref:(\d+)$/.exec(key);
    const w = m ? work[Number(m[1])] : undefined;
    const ref = w && m ? w.rep.references[Number(m[2])] : undefined;
    if (!m || !w || !ref) throw AppError.badRequest('A choice names a reference that is not in the file.', 'VALIDATION_ERROR', { field: 'choices', key });
    if (id === null) continue;
    const s = chosenIds.get(ref.kind) ?? new Set<string>();
    s.add(id.toLowerCase());
    chosenIds.set(ref.kind, s);
  }
  const chosenOk = new Map<string, Described>();
  for (const [kind, ids] of chosenIds) {
    const d = await describeRows(tenantId, companyId, kind, [...ids]);
    for (const id of ids) {
      if (!d.has(id)) throw AppError.badRequest('A chosen row is not in this company.', 'VALIDATION_ERROR', { field: 'choices', kind: KIND_TABLE[kind] });
      chosenOk.set(`${kind}:${id}`, d.get(id)!);
    }
  }

  // Match every reference once per report.
  const groupsByName = new Map<string, string>();
  for (const g of await db.select({ id: reportDefinitionGroups.id, name: reportDefinitionGroups.name }).from(reportDefinitionGroups)
    .where(and(eq(reportDefinitionGroups.tenantId, tenantId), eq(reportDefinitionGroups.companyId, companyId), isNull(reportDefinitionGroups.deletedAt)))) {
    groupsByName.set(g.name.toLowerCase(), g.id);
  }

  const out: PreviewReport[] = [];
  const hiddenIds = await hiddenAccountIds();
  for (const { rep, i, definition, at, compact } of work) {
    const resolved = new Map<number, string | null>();
    const unresolved: PreviewReport['unresolved'] = [];
    const used = [...new Set(at.map((x) => x.n))].sort((a, b) => a - b);
    for (const n of used) {
      const ref = rep.references[n]!;
      const key = `${i}:$ref:${n}`;
      // A budget asked to be left out stays unresolved (it can't be): the owner picks one or cancels.
      const keepOpen = key in choices && choices[key] === null && ref.kind === 'budget';
      if (key in choices && !keepOpen) {
        const id = choices[key];
        resolved.set(n, id === null ? null : id!.toLowerCase());
        continue;
      }
      const { exact, byName } = await matches(tenantId, companyId, ref);
      if (exact.length === 1 && !keepOpen) { resolved.set(n, exact[0]!); continue; }
      const cand = (exact.length > 1 ? exact : byName).slice(0, MAX_CANDIDATES);
      const labels = await describeRows(tenantId, companyId, ref.kind, cand);
      unresolved.push({ ref: `$ref:${n}`, reference: ref, candidates: cand.filter((id) => labels.has(id)).map((id) => ({ id, label: labels.get(id)!.label })) });
    }
    // Substitute, then drop (drops change list positions, so they go last).
    const dropped: PreviewReport['dropped'] = [];
    const drops: Array<{ site: Site; n: number }> = [];
    for (const { site, n } of at) {
      if (!resolved.has(n)) continue;
      const id = resolved.get(n)!;
      if (id === null) drops.push({ site, n }); else site.set(id);
    }
    for (const { site, n } of drops) dropped.push({ ref: `$ref:${n}`, effect: site.drop() });
    // Lists: dropped slots out, an id twice once (as a save stores it), emptied builder filters removed.
    compact();
    const ready = unresolved.length === 0;
    let problem: PreviewReport['problem'];
    let finalDef: unknown = definition;
    if (ready) {
      try {
        const parsed = parseDefinition(definition);
        await db.transaction(async (tx) => { await assertRefsInScope(tx, tenantId, companyId, parsed.refs, refCode(parsed.definition)); });
        finalDef = parsed.definition;
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        const d = (err.details ?? {}) as { path?: string; code?: string };
        problem = { path: d.path ?? 'definition', code: d.code ?? err.code ?? 'DEFINITION_INVALID' };
      }
    }
    const [taken] = await db.select().from(reportDefinitions)
      .where(and(eq(reportDefinitions.tenantId, tenantId), eq(reportDefinitions.companyId, companyId), isNull(reportDefinitions.deletedAt),
        sql`lower(${reportDefinitions.name}) = ${rep.name.toLowerCase()}`)).limit(1);
    out.push({
      name: rep.name, kind: rep.kind, ready: ready && !problem, definition: finalDef, unresolved, dropped,
      groupId: rep.groupName ? groupsByName.get(rep.groupName.toLowerCase()) ?? null : null,
      nameTaken: taken ? { id: taken.id, version: taken.version, kind: taken.kind, canEdit: canEdit(taken, viewer) && hiddenReferences(taken.definitionJson, hiddenIds).length === 0 } : null,
      ...(problem ? { problem } : {}),
    });
  }
  return { reports: out };
}
