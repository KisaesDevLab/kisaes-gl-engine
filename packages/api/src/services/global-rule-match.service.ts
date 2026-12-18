// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Global-rule ranked matching.
//
// A firm rule's account and vendor targets are ids from the client it was
// written on. Before (or after) it goes Global, a firm admin reviews, for
// every client the firm manages that they can work, which of that client's
// own accounts and vendors stands in for each target: candidates ranked by
// a fuzzy match on text they type (the source's name by default), with a %.
// Nothing is applied by the preview. Confirmed choices are saved as
// per-client mappings (tenant_firm_account_mappings, ..._contact_mappings)
// through the same services the Client Rules Overview uses, so each client
// gets its audit row and the resolver reads them before its fallbacks.
//
// Firm admins only, like promote. The rule's own client is the client its
// source accounts and vendors belong to (a Global rule has no tenant_id),
// and is never listed or written.
//
// Isolation: the client set comes from the caller's user_tenant_access
// joined to the firm's ACTIVE assignments — never from the request. Saved
// choices are all checked before any is written (rule target, firm,
// banking update permission, target active and of the source's type), so a
// bad row saves nothing.

import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { ConditionalRule } from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, contacts, tenantFirmAccountMappings, tenantFirmContactMappings } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { containsMatchText, matchScore, MATCH_FLOOR } from '../utils/fuzzy-match.js';
import { activeFirmFor, assertBankingAccess, upsertContactMapping, upsertMapping } from './client-rules-overview.service.js';

export type MatchKind = 'account' | 'vendor';

export interface MatchContext {
  userId: string;
  tenantId: string;
  firmId: string | null;
  firmRole: string | null;
}

export interface MatchTargetInput {
  kind: MatchKind;
  sourceId: string;
  /** Text to rank by; the source's name when omitted or blank. */
  matchText?: string;
}

export interface MatchCandidate {
  id: string;
  name: string;
  accountNumber: string | null;
  /** 0–100. */
  percent: number;
}

/** How the rule reaches this client today, before any change. */
export type MatchCurrent =
  | { via: 'mapping'; id: string; name: string }
  | { via: 'tag'; id: string; name: string }
  | { via: 'name'; id: string; name: string }
  | { via: 'create' }
  | { via: 'none' };

export interface MatchClientTarget {
  kind: MatchKind;
  sourceId: string;
  current: MatchCurrent;
  candidates: MatchCandidate[];
}

export interface MatchClient {
  tenantId: string;
  tenantName: string;
  /** False when the caller lacks banking update permission here: shown, but a save that includes it is refused. */
  canSave: boolean;
  targets: MatchClientTarget[];
}

export interface MatchSource {
  kind: MatchKind;
  sourceId: string;
  /** The client the source belongs to: the rule's own client. */
  tenantId: string;
  name: string;
  accountNumber: string | null;
  accountType: string | null;
  matchText: string;
}

export interface MatchPreview {
  ruleId: string;
  sources: MatchSource[];
  clients: MatchClient[];
  total: number;
  limit: number;
  offset: number;
}

export interface MatchChoice {
  tenantId: string;
  kind: MatchKind;
  sourceId: string;
  targetId: string;
}

const CANDIDATE_LIMIT = 10;

/** Every account and vendor id a rule's actions point at, including splits and branches. */
export function ruleTargets(actions: unknown): { accountIds: string[]; vendorIds: string[] } {
  const accountIds = new Set<string>();
  const vendorIds = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (k === 'accountId' && typeof x === 'string' && x) accountIds.add(x);
      else if (k === 'vendorId' && typeof x === 'string' && x) vendorIds.add(x);
      else walk(x);
    }
  };
  walk(actions);
  return { accountIds: [...accountIds], vendorIds: [...vendorIds] };
}

function assertFirmAdmin(ctx: MatchContext): string {
  if (!ctx.firmId) throw AppError.notFound('This tenant is not managed by a firm');
  if (ctx.firmRole !== 'firm_admin') {
    throw AppError.forbidden('Firm admin role required to match global rule targets', 'NOT_FIRM_ADMIN');
  }
  return ctx.firmId;
}

function assertRuleTier(rule: ConditionalRule): void {
  if (rule.scope !== 'tenant_firm' && rule.scope !== 'global_firm') {
    throw AppError.badRequest('Only Firm and Global rules reach other clients', 'RULE_NOT_FIRM_TIER');
  }
}

async function loadSources(rule: ConditionalRule, inputs: MatchTargetInput[] | undefined): Promise<MatchSource[]> {
  const { accountIds, vendorIds } = ruleTargets(rule.actions);
  const wanted: MatchTargetInput[] = inputs && inputs.length > 0
    ? inputs
    : [...accountIds.map((id) => ({ kind: 'account' as const, sourceId: id })), ...vendorIds.map((id) => ({ kind: 'vendor' as const, sourceId: id }))];
  for (const t of wanted) {
    const allowed = t.kind === 'account' ? accountIds : vendorIds;
    if (!allowed.includes(t.sourceId)) {
      throw AppError.badRequest('That account or vendor is not a target of this rule', 'NOT_A_RULE_TARGET');
    }
  }
  const accIds = wanted.filter((t) => t.kind === 'account').map((t) => t.sourceId);
  const venIds = wanted.filter((t) => t.kind === 'vendor').map((t) => t.sourceId);
  const [accs, vens] = await Promise.all([
    accIds.length ? db.select({ id: accounts.id, tenantId: accounts.tenantId, name: accounts.name, accountNumber: accounts.accountNumber, accountType: accounts.accountType })
      .from(accounts).where(inArray(accounts.id, accIds)) : Promise.resolve([]),
    venIds.length ? db.select({ id: contacts.id, tenantId: contacts.tenantId, displayName: contacts.displayName })
      .from(contacts).where(inArray(contacts.id, venIds)) : Promise.resolve([]),
  ]);
  const out: MatchSource[] = [];
  for (const t of wanted) {
    if (t.kind === 'account') {
      const a = accs.find((x) => x.id === t.sourceId);
      if (!a) continue;
      out.push({ kind: 'account', sourceId: a.id, tenantId: a.tenantId, name: a.name, accountNumber: a.accountNumber ?? null, accountType: a.accountType, matchText: t.matchText?.trim() || a.name });
    } else {
      const c = vens.find((x) => x.id === t.sourceId);
      if (!c) continue;
      out.push({ kind: 'vendor', sourceId: c.id, tenantId: c.tenantId, name: c.displayName, accountNumber: null, accountType: null, matchText: t.matchText?.trim() || c.displayName });
    }
  }
  return out;
}

/** Clients this firm actively manages that the caller can work, minus the rule's own client(s). */
/**
 * The firm's clients this user works: an active firm assignment and the
 * user's active access to the client. FROM/WHERE only (alias t = tenants),
 * shared by the match step and the suggested Global rules analysis.
 */
export function firmClientScope(userId: string, firmId: string) {
  return sql`
    FROM user_tenant_access uta
    JOIN tenants t ON t.id = uta.tenant_id
    JOIN tenant_firm_assignments tfa ON tfa.tenant_id = t.id AND tfa.is_active = true AND tfa.firm_id = ${firmId}
    WHERE uta.user_id = ${userId} AND uta.is_active = true`;
}

async function listMatchClients(userId: string, firmId: string, excludeTenantIds: string[], limit: number, offset: number) {
  const exclude = sql.join(excludeTenantIds.map((id) => sql`${id}`), sql`, `);
  const base = sql`${firmClientScope(userId, firmId)} AND t.id NOT IN (${exclude})`;
  const [rows, count] = await Promise.all([
    db.execute(sql`SELECT DISTINCT t.id AS tenant_id, t.name AS tenant_name ${base} ORDER BY t.name, t.id LIMIT ${limit} OFFSET ${offset}`),
    db.execute(sql`SELECT count(DISTINCT t.id)::int AS n ${base}`),
  ]);
  return {
    rows: (rows.rows as Array<{ tenant_id: string; tenant_name: string }>).map((r) => ({ tenantId: r.tenant_id, tenantName: r.tenant_name })),
    total: Number((count.rows[0] as { n: number } | undefined)?.n ?? 0),
  };
}

function rank<T extends { id: string; name: string; accountNumber: string | null }>(text: string, rows: T[]): MatchCandidate[] {
  return rows
    .map((r) => ({ r, score: matchScore(text, r.name, r.accountNumber), hit: containsMatchText(text, r.name, r.accountNumber) }))
    .filter((x) => x.score >= MATCH_FLOOR || x.hit)
    .sort((a, b) => b.score - a.score || (a.r.accountNumber ?? '').localeCompare(b.r.accountNumber ?? '') || a.r.name.localeCompare(b.r.name))
    .slice(0, CANDIDATE_LIMIT)
    .map((x) => ({ id: x.r.id, name: x.r.name, accountNumber: x.r.accountNumber, percent: Math.round(x.score * 100) }));
}

interface SourceTags { systemTag: string | null; standardTag: string | null }

async function clientTargets(firmId: string, tenantId: string, sources: MatchSource[], tagById: Map<string, SourceTags>): Promise<MatchClientTarget[]> {
  const needAccounts = sources.some((s) => s.kind === 'account');
  const needVendors = sources.some((s) => s.kind === 'vendor');
  const [accs, vens, accMaps, venMaps] = await Promise.all([
    needAccounts ? db.select({ id: accounts.id, name: accounts.name, accountNumber: accounts.accountNumber, accountType: accounts.accountType, systemTag: accounts.systemTag, standardTag: accounts.standardTag })
      .from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.isActive, true))).orderBy(asc(accounts.accountNumber)) : Promise.resolve([]),
    needVendors ? db.select({ id: contacts.id, displayName: contacts.displayName })
      .from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.isActive, true), inArray(contacts.contactType, ['vendor', 'both']))) : Promise.resolve([]),
    needAccounts ? db.select({ sourceId: tenantFirmAccountMappings.sourceAccountId, id: tenantFirmAccountMappings.accountId })
      .from(tenantFirmAccountMappings).where(and(eq(tenantFirmAccountMappings.firmId, firmId), eq(tenantFirmAccountMappings.tenantId, tenantId))) : Promise.resolve([]),
    needVendors ? db.select({ sourceId: tenantFirmContactMappings.sourceContactId, id: tenantFirmContactMappings.contactId })
      .from(tenantFirmContactMappings).where(and(eq(tenantFirmContactMappings.firmId, firmId), eq(tenantFirmContactMappings.tenantId, tenantId))) : Promise.resolve([]),
  ]);
  const activeAcc = new Set(accs.map((a) => a.id));
  const activeVen = new Set(vens.map((v) => v.id));
  return sources.map((s): MatchClientTarget => {
    if (s.kind === 'account') {
      const sameType = accs.filter((a) => a.accountType === s.accountType).map((a) => ({ id: a.id, name: a.name, accountNumber: a.accountNumber ?? null }));
      const mapped = accMaps.find((m) => m.sourceId === s.sourceId && activeAcc.has(m.id));
      // The resolver's order: system tag, then a standard tag held by exactly
      // one active account of the same type.
      const tags = tagById.get(s.sourceId);
      const bySystem = tags?.systemTag ? accs.find((a) => a.systemTag === tags.systemTag) : undefined;
      const byStandard = !tags?.systemTag && tags?.standardTag
        ? accs.filter((a) => a.standardTag === tags.standardTag && a.accountType === s.accountType) : [];
      const tagged = bySystem ?? (byStandard.length === 1 ? byStandard[0] : undefined);
      const mappedTo = mapped ? accs.find((a) => a.id === mapped.id) : undefined;
      const current: MatchCurrent = mappedTo ? { via: 'mapping', id: mappedTo.id, name: mappedTo.name }
        : tagged ? { via: 'tag', id: tagged.id, name: tagged.name } : { via: 'none' };
      return { kind: 'account', sourceId: s.sourceId, current, candidates: rank(s.matchText, sameType) };
    }
    const rows = vens.map((v) => ({ id: v.id, name: v.displayName, accountNumber: null }));
    const mapped = venMaps.find((m) => m.sourceId === s.sourceId && activeVen.has(m.id));
    const sameName = vens.find((v) => v.displayName.trim().toLowerCase() === s.name.trim().toLowerCase());
    const mappedTo = mapped ? vens.find((v) => v.id === mapped.id) : undefined;
    const current: MatchCurrent = mappedTo ? { via: 'mapping', id: mappedTo.id, name: mappedTo.displayName }
      : sameName ? { via: 'name', id: sameName.id, name: sameName.displayName } : { via: 'create' };
    return { kind: 'vendor', sourceId: s.sourceId, current, candidates: rank(s.matchText, rows) };
  });
}

/** The rule's own client(s): where its sources live. Falls back to the
 *  request's client when the rule has no account or vendor targets. */
function sourceTenants(sources: MatchSource[], fallback: string): string[] {
  const ids = [...new Set(sources.map((s) => s.tenantId))];
  return ids.length > 0 ? ids : [fallback];
}

/** The rule's own client(s) must be managed by this firm, so a rule can only
 *  name (and preview) accounts and vendors of the firm's own clients. */
async function assertSourcesInFirm(sources: MatchSource[], fallback: string, firmId: string): Promise<Set<string>> {
  const own = new Set(sourceTenants(sources, fallback));
  for (const t of own) {
    if ((await activeFirmFor(t)) !== firmId) {
      throw AppError.badRequest('This rule was written on a client this firm no longer manages', 'SOURCE_NOT_IN_FIRM');
    }
  }
  return own;
}

export async function previewGlobalMatches(
  ctx: MatchContext,
  rule: ConditionalRule,
  input: { targets?: MatchTargetInput[]; limit: number; offset: number },
): Promise<MatchPreview> {
  const firmId = assertFirmAdmin(ctx);
  assertRuleTier(rule);
  const sources = await loadSources(rule, input.targets);
  const own = await assertSourcesInFirm(sources, ctx.tenantId, firmId);
  const tagById = new Map<string, SourceTags>();
  if (sources.some((s) => s.kind === 'account')) {
    const rows = await db.select({ id: accounts.id, systemTag: accounts.systemTag, standardTag: accounts.standardTag }).from(accounts)
      .where(inArray(accounts.id, sources.filter((s) => s.kind === 'account').map((s) => s.sourceId)));
    for (const r of rows) tagById.set(r.id, { systemTag: r.systemTag ?? null, standardTag: r.standardTag ?? null });
  }
  const { rows, total } = await listMatchClients(ctx.userId, firmId, [...own], input.limit, input.offset);
  const clients: MatchClient[] = [];
  for (const c of rows) {
    const canSave = await assertBankingAccess(ctx.userId, c.tenantId, 'update').then(() => true, () => false);
    clients.push({ ...c, canSave, targets: await clientTargets(firmId, c.tenantId, sources, tagById) });
  }
  return { ruleId: rule.id, sources, clients, total, limit: input.limit, offset: input.offset };
}

export async function saveGlobalMatches(
  ctx: MatchContext,
  rule: ConditionalRule,
  choices: MatchChoice[],
): Promise<{ saved: number }> {
  const firmId = assertFirmAdmin(ctx);
  assertRuleTier(rule);
  const wanted = [...new Map(choices.map((c) => [`${c.kind}:${c.sourceId}`, { kind: c.kind, sourceId: c.sourceId }])).values()];
  const sources = await loadSources(rule, wanted); // refuses a source that is not a target of the rule
  const sourceBy = new Map(sources.map((s) => [`${s.kind}:${s.sourceId}`, s]));
  const own = await assertSourcesInFirm(sources, ctx.tenantId, firmId);

  // Check every choice before writing any, so one bad row saves nothing.
  const checkedClients = new Set<string>();
  for (const c of choices) {
    const src = sourceBy.get(`${c.kind}:${c.sourceId}`);
    if (!src) throw AppError.badRequest('That account or vendor no longer exists', 'NOT_A_RULE_TARGET');
    if (own.has(c.tenantId)) {
      throw AppError.badRequest('The rule already uses its own client\'s accounts and vendors', 'SOURCE_CLIENT');
    }
    if (!checkedClients.has(c.tenantId)) {
      if ((await activeFirmFor(c.tenantId)) !== firmId) {
        throw AppError.forbidden('That client is not managed by this firm', 'TENANT_NOT_IN_FIRM');
      }
      await assertBankingAccess(ctx.userId, c.tenantId, 'update');
      checkedClients.add(c.tenantId);
    }
    if (c.kind === 'account') {
      const target = await db.query.accounts.findFirst({
        where: and(eq(accounts.tenantId, c.tenantId), eq(accounts.id, c.targetId), eq(accounts.isActive, true)),
        columns: { accountType: true },
      });
      if (!target) throw AppError.badRequest('Account not found in this client', 'ACCOUNT_NOT_IN_TENANT');
      if (target.accountType !== src.accountType) {
        throw AppError.badRequest(
          `Choose an account of type "${src.accountType}" — the same type the rule posts to`,
          'ACCOUNT_TYPE_MISMATCH',
        );
      }
    } else {
      const target = await db.query.contacts.findFirst({
        where: and(eq(contacts.tenantId, c.tenantId), eq(contacts.id, c.targetId), eq(contacts.isActive, true)),
        columns: { contactType: true },
      });
      if (!target || (target.contactType !== 'vendor' && target.contactType !== 'both')) {
        throw AppError.badRequest('Vendor not found in this client', 'CONTACT_NOT_IN_TENANT');
      }
    }
  }
  // The upserts repeat these checks (and audit each write in its client).
  for (const c of choices) {
    if (c.kind === 'account') await upsertMapping(ctx.userId, c.tenantId, { sourceAccountId: c.sourceId, accountId: c.targetId });
    else await upsertContactMapping(ctx.userId, c.tenantId, { sourceContactId: c.sourceId, contactId: c.targetId });
  }
  return { saved: choices.length };
}
