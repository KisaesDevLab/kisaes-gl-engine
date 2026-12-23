// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { and, eq, sql } from 'drizzle-orm';
import type { Action, RuleScope } from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, contacts, tenantFirmAccountMappings, tenantFirmAssignments, tenantFirmContactMappings } from '../db/schema/index.js';
import * as firmTagTemplatesService from './firm-tag-templates.service.js';
import { refOwners, ruleRefs } from './rule-refs.service.js';

// 3-tier rules plan, Phase 4 — symbol resolution.
//
// When a rule's scope is `tenant_user` or `tenant_firm`, action
// targets are stored as concrete UUIDs from the rule's tenant —
// no resolution needed; pass through.
//
// When the scope is `global_firm`, the action targets stored in
// the JSONB are UUIDs from the original tenant the rule was
// authored on (or the firm-admin's preferred tenant). Those
// UUIDs are meaningless to other tenants. This service
// re-resolves them to the target tenant's equivalents at
// evaluation time:
//
//   - set_account: source account id → (a) itself when the target
//     tenant IS the source tenant; else (b) the target tenant's
//     explicit mapping for that source account
//     (tenant_firm_account_mappings, set from the client rules
//     overview); else (c) its system_tag → the target tenant's
//     account with the same system_tag. Drop the action when none
//     resolve.
//   - set_vendor:  source contact id → the target tenant's confirmed
//                  mapping (tenant_firm_contact_mappings); else its display_name →
//     findOrCreateContact in target tenant by exact name. Always
//     succeeds (creates if missing).
//   - set_tag:     deferred to Phase 7 (firm tag templates).
//                  Drop silently for now.
//   - split_by_*:  per-leg account resolution as above. If ANY
//                  leg's account fails to resolve, the entire
//                  split action is dropped (partial splits would
//                  unbalance the resulting transaction).
//   - mark_for_review / skip_ai: pass through (no targets).
//
// Resolution failures are silent + logged. The pipeline still
// records a fire (so the audit log shows what the rule did) but
// the unresolved action contributes nothing to the staged
// categorization.

export interface ResolveOptions {
  scope: RuleScope;
  /** Read-only resolution (client rules overview counts): vendors are
   *  looked up but never created, and an unresolved vendor leaves the
   *  action as-is instead of dropping it. */
  dryRun?: boolean;
  /** Called with each source account id that could not be resolved for
   *  the target tenant — the overview reports these as "needs mapping". */
  onUnresolvedAccount?: (sourceAccountId: string) => void;
  /** Reuse lookups across calls for the SAME target tenant. */
  caches?: ResolveCaches;
}

// Cache the source-account → system_tag and source-contact →
// display_name lookups across actions in the same call. A rule
// with multiple set_account / split_by_* legs against the same
// source account triggers one query instead of N.
export interface ResolveCaches {
  sourceAccountById: Map<string, { tenantId: string; systemTag: string | null; standardTag: string | null; accountType: string; isActive: boolean } | null>;
  mappedAccountIdBySource: Map<string, string | null>;
  mappedContactIdBySource: Map<string, string | null>;
  vendorNameBySourceContactId: Map<string, string | null>;
  targetAccountIdBySystemTag: Map<string, string | null>;
  /** `${accountType}|${standardTag}` -> the target's one active account, or null. */
  targetAccountIdByStandardTag: Map<string, string | null>;
  targetContactIdByName: Map<string, string | null>;
  // 3-tier rules plan, Phase 7 — caches the
  // tenantFirmTagBindings.tag_id lookup so a rule with several
  // splits referencing the same template only hits the DB once.
  tagIdByTemplateKey: Map<string, string | null>;
  // The firm managing the current tenant — looked up once
  // per-resolveActions call rather than per-action.
  managingFirmId: string | null | undefined;
  /** Whether a source client is, or was, one of the target's managing firm's clients. */
  sourceTenantInFirm: Map<string, boolean>;
  /** `account|id`, `contact|id`, `tag|id` -> the client that owns it (null: no such record). */
  ownerByRef: Map<string, string | null>;
}

export function newCaches(): ResolveCaches {
  return {
    sourceAccountById: new Map(),
    mappedAccountIdBySource: new Map(),
    mappedContactIdBySource: new Map(),
    vendorNameBySourceContactId: new Map(),
    targetAccountIdBySystemTag: new Map(),
    targetAccountIdByStandardTag: new Map(),
    targetContactIdByName: new Map(),
    tagIdByTemplateKey: new Map(),
    managingFirmId: undefined,
    sourceTenantInFirm: new Map(),
    ownerByRef: new Map(),
  };
}

export async function resolveActionsForTenant(
  tenantId: string,
  actions: Action[],
  opts: ResolveOptions,
): Promise<Action[]> {
  const caches = opts.caches ?? newCaches();
  // Tenant-scoped rules store targets of their own tenant. One stored before
  // writes were checked, or copied from a global rule (fork, demote), may
  // still name another client's: those are never staged as they are.
  if (opts.scope !== 'global_firm') return ownTargetsOnly(tenantId, actions, caches, opts);

  const out: Action[] = [];
  for (const action of actions) {
    const resolved = await resolveOneAction(tenantId, action, caches, opts);
    if (resolved) out.push(resolved);
  }
  return dropForeignLegTags(tenantId, out, caches);
}

async function loadOwners(actions: Action[], caches: ResolveCaches): Promise<void> {
  const refs = ruleRefs(null, actions);
  const need = {
    accounts: refs.accounts.filter((id) => !caches.ownerByRef.has(`account|${id}`)),
    contacts: refs.contacts.filter((id) => !caches.ownerByRef.has(`contact|${id}`)),
    tags: refs.tags.filter((id) => !caches.ownerByRef.has(`tag|${id}`)),
  };
  if (need.accounts.length + need.contacts.length + need.tags.length === 0) return;
  const owners = await refOwners(need);
  for (const id of need.accounts) caches.ownerByRef.set(`account|${id}`, owners.accounts.get(id) ?? null);
  for (const id of need.contacts) caches.ownerByRef.set(`contact|${id}`, owners.contacts.get(id) ?? null);
  for (const id of need.tags) caches.ownerByRef.set(`tag|${id}`, owners.tags.get(id) ?? null);
}

/** True when the record exists and is another client's. */
function isForeign(tenantId: string, kind: 'account' | 'contact' | 'tag', id: string | undefined, caches: ResolveCaches): boolean {
  if (!id) return false;
  const owner = caches.ownerByRef.get(`${kind}|${id.toLowerCase()}`);
  return !!owner && owner !== tenantId;
}

/**
 * A tenant rule's actions with every other client's record taken out. A firm
 * rule's foreign account or vendor (a copy of a global rule) is matched to
 * this client's own the way the global rule's is; a personal rule's is dropped.
 */
async function ownTargetsOnly(tenantId: string, actions: Action[], caches: ResolveCaches, opts: ResolveOptions): Promise<Action[]> {
  await loadOwners(actions, caches);
  const out: Action[] = [];
  for (const action of actions) {
    const foreign = action.type === 'set_account' ? isForeign(tenantId, 'account', action.accountId, caches)
      : action.type === 'set_vendor' ? isForeign(tenantId, 'contact', action.vendorId, caches)
        : action.type === 'split_by_percentage' || action.type === 'split_by_fixed'
          ? action.splits.some((s) => isForeign(tenantId, 'account', s.accountId, caches))
          : false;
    if (action.type === 'set_tag' && isForeign(tenantId, 'tag', action.tagId, caches)) continue;
    if (!foreign) { out.push(action); continue; }
    if (opts.scope !== 'tenant_firm') continue;
    const resolved = await resolveOneAction(tenantId, action, caches, { ...opts, onUnresolvedAccount: undefined });
    if (resolved && !(resolved.type === 'set_vendor' && resolved.vendorId === (action as { vendorId?: string }).vendorId)) out.push(resolved);
  }
  return dropForeignLegTags(tenantId, out, caches);
}

/** Split lines keep a tag only when it is this client's (a line's tag has no cross-client match). */
async function dropForeignLegTags(tenantId: string, actions: Action[], caches: ResolveCaches): Promise<Action[]> {
  if (!actions.some((a) => (a.type === 'split_by_percentage' || a.type === 'split_by_fixed') && a.splits.some((s) => s.tagId))) return actions;
  await loadOwners(actions, caches);
  const own = <T extends { tagId?: string }>(leg: T): T => (isForeign(tenantId, 'tag', leg.tagId, caches) ? { ...leg, tagId: undefined } : leg);
  return actions.map((a) => {
    if (a.type === 'split_by_percentage') return { ...a, splits: a.splits.map(own) };
    if (a.type === 'split_by_fixed') return { ...a, splits: a.splits.map(own) };
    return a;
  });
}

/**
 * A global rule may only read records of the firm's own clients (current or
 * past): anything else would copy a stranger's names into this client.
 */
async function sourceTenantAllowed(targetTenantId: string, sourceTenantId: string, caches: ResolveCaches): Promise<boolean> {
  if (sourceTenantId === targetTenantId) return true;
  const cached = caches.sourceTenantInFirm.get(sourceTenantId);
  if (cached !== undefined) return cached;
  const firmId = await managingFirmFor(targetTenantId, caches);
  const row = firmId ? await db.query.tenantFirmAssignments.findFirst({
    where: and(eq(tenantFirmAssignments.firmId, firmId), eq(tenantFirmAssignments.tenantId, sourceTenantId)),
    columns: { id: true },
  }) : undefined;
  caches.sourceTenantInFirm.set(sourceTenantId, !!row);
  return !!row;
}

/** The source vendor's name, or null when it does not exist or is not the firm's to read. */
async function sourceVendorName(targetTenantId: string, sourceContactId: string, caches: ResolveCaches): Promise<string | null> {
  const cached = caches.vendorNameBySourceContactId.get(sourceContactId);
  if (cached !== undefined) return cached;
  const row = await db.query.contacts.findFirst({
    where: eq(contacts.id, sourceContactId),
    columns: { displayName: true, tenantId: true },
  });
  const name = row && await sourceTenantAllowed(targetTenantId, row.tenantId, caches) ? row.displayName : null;
  caches.vendorNameBySourceContactId.set(sourceContactId, name);
  return name;
}

async function resolveOneAction(
  tenantId: string,
  action: Action,
  caches: ResolveCaches,
  opts: ResolveOptions,
): Promise<Action | null> {
  const resolveAccount = async (sourceAccountId: string) => {
    const id = await resolveAccountIdAcrossTenants(tenantId, sourceAccountId, caches);
    if (!id) {
      // A stranger's account is not reported either: the overview would show its name.
      const source = caches.sourceAccountById.get(sourceAccountId);
      if (!source || await sourceTenantAllowed(tenantId, source.tenantId, caches)) opts.onUnresolvedAccount?.(sourceAccountId);
    }
    return id;
  };
  switch (action.type) {
    case 'set_account': {
      const id = await resolveAccount(action.accountId);
      if (!id) return null;
      return { ...action, accountId: id };
    }
    case 'set_vendor': {
      if (opts.dryRun) {
        const found = await lookupVendorIdAcrossTenants(tenantId, action.vendorId, caches);
        // Not matched yet: the real run would add the source vendor's name, when there is one to read.
        if (!found && !(await sourceVendorName(tenantId, action.vendorId, caches))) return null;
        return found ? { ...action, vendorId: found } : action;
      }
      const id = await resolveVendorIdAcrossTenants(tenantId, action.vendorId, caches);
      if (!id) return null;
      return { ...action, vendorId: id };
    }
    case 'set_tag': {
      // 3-tier rules plan, Phase 7 — tag templates. A
      // global_firm rule's set_tag action carries a
      // tagTemplateKey instead of a uuid. Resolve through
      // tenant_firm_tag_bindings:
      //   - find the firm managing the target tenant
      //   - look up (firm, template_key, tenant) → tag_id
      //   - drop silently if no binding exists for this tenant
      // Backward compat: if the action only has a tagId (legacy
      // pre-Phase-7 globals or tenant-scope rules under the
      // resolver), the cross-tenant lookup is skipped — the
      // tagId is used as-is. (For tenant-scope, we exited at
      // the top of resolveActionsForTenant; this branch is
      // global-only.)
      if (action.tagTemplateKey) {
        const id = await resolveTagTemplateForTenant(
          tenantId,
          action.tagTemplateKey,
          caches,
        );
        if (!id) return null;
        return { type: 'set_tag', tagId: id };
      }
      // Legacy global with a raw tagId — unsafe across tenants.
      // Drop silently rather than stamp a foreign tenant's tag.
      return null;
    }
    case 'set_memo':
    case 'mark_for_review':
    case 'skip_ai':
      return action;
    case 'set_class':
    case 'set_location':
      // Already deferred at the engine level — defensive drop.
      return null;
    case 'split_by_percentage': {
      const legs: typeof action.splits = [];
      for (const leg of action.splits) {
        const id = await resolveAccount(leg.accountId);
        if (!id) {
          // Drop the entire split if any leg fails — partial
          // splits would post an unbalanced transaction.
          return null;
        }
        legs.push({ ...leg, accountId: id });
      }
      return { ...action, splits: legs };
    }
    case 'split_by_fixed': {
      const legs: typeof action.splits = [];
      for (const leg of action.splits) {
        const id = await resolveAccount(leg.accountId);
        if (!id) return null;
        legs.push({ ...leg, accountId: id });
      }
      return { ...action, splits: legs };
    }
    default:
      return action;
  }
}

// Resolves `sourceAccountId` (an accounts.id from any tenant) to the
// target tenant's equivalent, in order:
//   1. the source account itself, when it already belongs to the target
//      tenant (the client the global rule was written on);
//   2. the target tenant's explicit mapping for that source account under
//      its managing firm (tenant_firm_account_mappings);
//   3. the target tenant's active account with the same system_tag;
//   4. the target tenant's one active account with the same standard_tag
//      and account type (migration 0311) — none or several: no match.
// Returns null when none apply.
async function resolveAccountIdAcrossTenants(
  targetTenantId: string,
  sourceAccountId: string,
  caches: ResolveCaches,
): Promise<string | null> {
  let source = caches.sourceAccountById.get(sourceAccountId);
  if (source === undefined) {
    const row = await db.query.accounts.findFirst({
      where: eq(accounts.id, sourceAccountId),
      columns: { tenantId: true, systemTag: true, standardTag: true, accountType: true, isActive: true },
    });
    source = row ? {
      tenantId: row.tenantId, systemTag: row.systemTag ?? null, standardTag: row.standardTag ?? null,
      accountType: row.accountType, isActive: row.isActive !== false,
    } : null;
    caches.sourceAccountById.set(sourceAccountId, source);
  }
  if (!source) return null;
  // On the client the rule was written on, the account is used as-is —
  // unless it has since been deactivated.
  if (source.tenantId === targetTenantId) return source.isActive ? sourceAccountId : null;
  if (!(await sourceTenantAllowed(targetTenantId, source.tenantId, caches))) return null;

  const mapped = await lookupMappedAccount(targetTenantId, sourceAccountId, caches);
  if (mapped) return mapped;

  const systemTag = source.systemTag;
  if (!systemTag) return resolveByStandardTag(targetTenantId, source, caches);

  const cached = caches.targetAccountIdBySystemTag.get(systemTag);
  if (cached !== undefined) return cached;

  const row = await db.query.accounts.findFirst({
    where: and(
      eq(accounts.tenantId, targetTenantId),
      eq(accounts.systemTag, systemTag),
      eq(accounts.isActive, true),
    ),
    columns: { id: true },
  });
  const id = row?.id ?? null;
  caches.targetAccountIdBySystemTag.set(systemTag, id);
  return id;
}

async function resolveByStandardTag(
  targetTenantId: string,
  source: { standardTag: string | null; accountType: string },
  caches: ResolveCaches,
): Promise<string | null> {
  if (!source.standardTag) return null;
  const key = `${source.accountType}|${source.standardTag}`;
  const cached = caches.targetAccountIdByStandardTag.get(key);
  if (cached !== undefined) return cached;
  const rows = await db.select({ id: accounts.id }).from(accounts).where(and(
    eq(accounts.tenantId, targetTenantId),
    eq(accounts.standardTag, source.standardTag),
    eq(accounts.accountType, source.accountType),
    eq(accounts.isActive, true),
  )).limit(2);
  const id = rows.length === 1 ? rows[0]!.id : null;
  caches.targetAccountIdByStandardTag.set(key, id);
  return id;
}

async function managingFirmFor(targetTenantId: string, caches: ResolveCaches): Promise<string | null> {
  if (caches.managingFirmId === undefined) {
    const assignment = await db.query.tenantFirmAssignments.findFirst({
      where: and(
        eq(tenantFirmAssignments.tenantId, targetTenantId),
        eq(tenantFirmAssignments.isActive, true),
      ),
      columns: { firmId: true },
    });
    caches.managingFirmId = assignment?.firmId ?? null;
  }
  return caches.managingFirmId;
}

// Explicit per-client mapping for a global rule's source account. Only an
// ACTIVE account in the target tenant counts — a mapping left pointing at a
// since-deactivated account reads as unmapped, so the overview asks for a
// new one rather than posting to a closed account.
async function lookupMappedAccount(
  targetTenantId: string,
  sourceAccountId: string,
  caches: ResolveCaches,
): Promise<string | null> {
  const cached = caches.mappedAccountIdBySource.get(sourceAccountId);
  if (cached !== undefined) return cached;
  const firmId = await managingFirmFor(targetTenantId, caches);
  let id: string | null = null;
  if (firmId) {
    const [row] = await db
      .select({ accountId: tenantFirmAccountMappings.accountId })
      .from(tenantFirmAccountMappings)
      .innerJoin(accounts, eq(accounts.id, tenantFirmAccountMappings.accountId))
      .where(and(
        eq(tenantFirmAccountMappings.firmId, firmId),
        eq(tenantFirmAccountMappings.tenantId, targetTenantId),
        eq(tenantFirmAccountMappings.sourceAccountId, sourceAccountId),
        eq(accounts.tenantId, targetTenantId),
        eq(accounts.isActive, true),
      ))
      .limit(1);
    id = row?.accountId ?? null;
  }
  caches.mappedAccountIdBySource.set(sourceAccountId, id);
  return id;
}

// The target tenant's vendor a firm admin confirmed for `sourceContactId`
// (tenant_firm_contact_mappings, migration 0303). Like account mappings, a
// mapping to a since-deactivated contact reads as unmapped.
async function lookupMappedContact(
  targetTenantId: string,
  sourceContactId: string,
  caches: ResolveCaches,
): Promise<string | null> {
  const cached = caches.mappedContactIdBySource.get(sourceContactId);
  if (cached !== undefined) return cached;
  const firmId = await managingFirmFor(targetTenantId, caches);
  let id: string | null = null;
  if (firmId) {
    const [row] = await db
      .select({ contactId: tenantFirmContactMappings.contactId })
      .from(tenantFirmContactMappings)
      .innerJoin(contacts, eq(contacts.id, tenantFirmContactMappings.contactId))
      .where(and(
        eq(tenantFirmContactMappings.firmId, firmId),
        eq(tenantFirmContactMappings.tenantId, targetTenantId),
        eq(tenantFirmContactMappings.sourceContactId, sourceContactId),
        eq(contacts.tenantId, targetTenantId),
        eq(contacts.isActive, true),
      ))
      .limit(1);
    id = row?.contactId ?? null;
  }
  caches.mappedContactIdBySource.set(sourceContactId, id);
  return id;
}

// Read-only twin of resolveVendorIdAcrossTenants for dry runs: the
// confirmed mapping, else the target tenant's contact by the source
// contact's name; never creates one.
async function lookupVendorIdAcrossTenants(
  targetTenantId: string,
  sourceContactId: string,
  caches: ResolveCaches,
): Promise<string | null> {
  const mapped = await lookupMappedContact(targetTenantId, sourceContactId, caches);
  if (mapped) return mapped;
  const name = await sourceVendorName(targetTenantId, sourceContactId, caches);
  if (!name) return null;
  const cached = caches.targetContactIdByName.get(name);
  if (cached !== undefined) return cached;
  const row = await db.query.contacts.findFirst({
    where: and(
      eq(contacts.tenantId, targetTenantId),
      sql`LOWER(${contacts.displayName}) = LOWER(${name.trim()})`,
    ),
    columns: { id: true },
  });
  const id = row?.id ?? null;
  caches.targetContactIdByName.set(name, id);
  return id;
}

// A confirmed per-client vendor mapping (0303) wins. Otherwise looks up
// `sourceContactId` (a contacts.id from any tenant) to
// find its display_name, then findOrCreateContact in the target
// tenant. Always succeeds when the source contact exists — the
// target gets a vendor row auto-created if missing.
async function resolveVendorIdAcrossTenants(
  targetTenantId: string,
  sourceContactId: string,
  caches: ResolveCaches,
): Promise<string | null> {
  const mapped = await lookupMappedContact(targetTenantId, sourceContactId, caches);
  if (mapped) return mapped;
  const name = await sourceVendorName(targetTenantId, sourceContactId, caches);
  if (!name) return null;

  const cached = caches.targetContactIdByName.get(name);
  if (cached !== undefined) return cached;
  const id = await findOrCreateContact(targetTenantId, name);
  caches.targetContactIdByName.set(name, id);
  return id;
}

// 3-tier rules plan, Phase 7 — resolve a tag template_key to
// the tenant-local tags.id via the firm's tenant_firm_tag_bindings
// row. Reads the managing firm once and caches per-call.
async function resolveTagTemplateForTenant(
  targetTenantId: string,
  templateKey: string,
  caches: ResolveCaches,
): Promise<string | null> {
  const firmId = await managingFirmFor(targetTenantId, caches);
  if (!firmId) return null;
  const cached = caches.tagIdByTemplateKey.get(templateKey);
  if (cached !== undefined) return cached;
  const tagId = await firmTagTemplatesService.resolveTagFromTemplate(
    firmId,
    templateKey,
    targetTenantId,
  );
  caches.tagIdByTemplateKey.set(templateKey, tagId);
  return tagId;
}

// 3-tier rules plan, Phase 4 — extract from bank-rules.service.
// Hosted here so the legacy bank-rules evaluator AND the
// conditional-rules pipeline both call ONE implementation. The
// legacy service re-imports this from rule-symbol-resolution
// (see bank-rules.service.ts).
//
// Exact-match-then-create. Case-insensitive on display_name.
export async function findOrCreateContact(
  tenantId: string,
  displayName: string,
): Promise<string | null> {
  const trimmed = displayName.trim();
  if (!trimmed) return null;
  const existing = await db.query.contacts.findFirst({
    where: and(
      eq(contacts.tenantId, tenantId),
      sql`LOWER(${contacts.displayName}) = LOWER(${trimmed})`,
    ),
  });
  if (existing) return existing.id;
  const [created] = await db.insert(contacts).values({
    tenantId,
    displayName: trimmed,
    contactType: 'vendor',
  }).returning();
  return created?.id ?? null;
}
