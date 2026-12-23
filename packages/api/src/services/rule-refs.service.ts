// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The accounts, vendors and tags a conditional rule names. A rule of one
// client may name that client's only. A firm's global rule names records of
// the client it was written on (they are matched to each client's own when
// the rule runs), so it may name those of any client the firm manages.

import { and, eq, inArray, or } from 'drizzle-orm';
import type { ActionsField, ConditionAST } from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, companies, contacts, tags, tenantFirmAssignments } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';

export interface RuleRefs { accounts: string[]; contacts: string[]; tags: string[] }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every account, vendor and tag id in a rule, branches, split lines and bank-account conditions included (lower case). */
export function ruleRefs(conditions: ConditionAST | null | undefined, actions: ActionsField | null | undefined): RuleRefs {
  const acc = new Set<string>();
  const con = new Set<string>();
  const tag = new Set<string>();
  const add = (set: Set<string>, id: string | null | undefined): void => { if (id && UUID.test(id)) set.add(id.toLowerCase()); };
  const walkCondition = (c: ConditionAST): void => {
    if (c.type === 'group') { c.children.forEach(walkCondition); return; }
    if (c.field !== 'account_source_id') return;
    for (const v of Array.isArray(c.value) ? c.value as unknown[] : [c.value]) {
      if (typeof v === 'string') add(acc, v);
    }
  };
  const walkActions = (a: ActionsField): void => {
    if (!Array.isArray(a)) {
      walkCondition(a.if);
      walkActions(a.then);
      for (const e of a.elif ?? []) { walkCondition(e.if); walkActions(e.then); }
      if (a.else) walkActions(a.else);
      return;
    }
    for (const act of a) {
      if (act.type === 'set_account') add(acc, act.accountId);
      else if (act.type === 'set_vendor') add(con, act.vendorId);
      else if (act.type === 'set_tag') add(tag, act.tagId);
      else if (act.type === 'split_by_percentage' || act.type === 'split_by_fixed') {
        for (const s of act.splits) { add(acc, s.accountId); add(tag, s.tagId); }
      }
    }
  };
  if (conditions) walkCondition(conditions);
  if (actions) walkActions(actions);
  return { accounts: [...acc], contacts: [...con], tags: [...tag] };
}

/** The client that owns each id that exists. */
export async function refOwners(refs: RuleRefs): Promise<{ accounts: Map<string, string>; contacts: Map<string, string>; tags: Map<string, string> }> {
  const [a, c, t] = await Promise.all([
    refs.accounts.length ? db.select({ id: accounts.id, tenantId: accounts.tenantId }).from(accounts).where(inArray(accounts.id, refs.accounts)) : [],
    refs.contacts.length ? db.select({ id: contacts.id, tenantId: contacts.tenantId }).from(contacts).where(inArray(contacts.id, refs.contacts)) : [],
    refs.tags.length ? db.select({ id: tags.id, tenantId: tags.tenantId }).from(tags).where(inArray(tags.id, refs.tags)) : [],
  ]);
  const map = (rows: Array<{ id: string; tenantId: string }>) => new Map(rows.map((r) => [r.id, r.tenantId]));
  return { accounts: map(a), contacts: map(c), tags: map(t) };
}

export interface AssertRuleRefsOptions {
  /** Set for a global rule: records of any client this firm manages are accepted too. */
  firmId?: string | null;
  /** Ids the stored rule already names: an edit that keeps them is not refused (they do nothing when the rule runs). */
  keep?: RuleRefs;
  companyId?: string | null;
}

/** 400 when a rule names an account, vendor, tag or company it may not. Unknown and foreign ids get the same answer. */
export async function assertRuleRefs(
  tenantId: string, conditions: ConditionAST | null | undefined, actions: ActionsField | null | undefined, opts: AssertRuleRefsOptions = {},
): Promise<void> {
  const refs = ruleRefs(conditions, actions);
  const keep = opts.keep;
  const wanted: RuleRefs = keep ? {
    accounts: refs.accounts.filter((id) => !keep.accounts.includes(id)),
    contacts: refs.contacts.filter((id) => !keep.contacts.includes(id)),
    tags: refs.tags.filter((id) => !keep.tags.includes(id)),
  } : refs;
  const owners = await refOwners(wanted);
  const allowed = new Set([tenantId]);
  const others = [...new Set([owners.accounts, owners.contacts, owners.tags].flatMap((m) => [...m.values()]))].filter((t) => t !== tenantId);
  if (opts.firmId && others.length > 0) {
    const managed = await db.select({ tenantId: tenantFirmAssignments.tenantId }).from(tenantFirmAssignments).where(and(
      eq(tenantFirmAssignments.firmId, opts.firmId), eq(tenantFirmAssignments.isActive, true), inArray(tenantFirmAssignments.tenantId, others),
    ));
    managed.forEach((m) => allowed.add(m.tenantId));
  }
  const check = (ids: string[], owner: Map<string, string>, what: string): void => {
    if (ids.some((id) => !allowed.has(owner.get(id) ?? ''))) {
      throw AppError.badRequest(`${what} in this rule was not found in this client's books. Choose another one.`, 'RULE_TARGET_NOT_FOUND');
    }
  };
  check(wanted.accounts, owners.accounts, 'An account');
  check(wanted.contacts, owners.contacts, 'A vendor');
  check(wanted.tags, owners.tags, 'A tag');
  if (opts.companyId) {
    const [co] = await db.select({ id: companies.id }).from(companies)
      .where(and(eq(companies.id, opts.companyId), or(...[...allowed].map((t) => eq(companies.tenantId, t))))).limit(1);
    if (!co) throw AppError.badRequest('The company of this rule was not found.', 'RULE_TARGET_NOT_FOUND');
  }
}
