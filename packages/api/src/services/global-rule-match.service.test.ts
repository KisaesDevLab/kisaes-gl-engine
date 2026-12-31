// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Global-rule ranked matching. A firm rule written on client A sets A's
// "Utilities" account and vendor "City Power & Light". Client B names them
// "Utilities - Electric" and "City Power and Light Co". The preview ranks
// B's accounts (same type only) and vendors with a %, lists only clients the
// firm manages that the caller works, and saves nothing; saving the choices
// writes per-client mappings that the resolver then uses.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { and, ne, eq, inArray } from 'drizzle-orm';
import type { Action, ConditionalRule } from '@kis-books/shared';
import { db } from '../db/index.js';
import {
  tenants, users, sessions, companies, accounts, auditLog, conditionalRules,
  contacts, firms, tenantFirmAssignments, userTenantAccess,
  tenantFirmAccountMappings, tenantFirmContactMappings,
} from '../db/schema/index.js';
import * as authService from './auth.service.js';
import * as service from './global-rule-match.service.js';
import { getMappingOptions } from './client-rules-overview.service.js';
import { newCaches, resolveActionsForTenant } from './rule-symbol-resolution.service.js';
import * as accountsService from './accounts.service.js';

let tenantA = '';
let tenantB = '';
let tenantC = ''; // managed by the firm, but the caller has no access
let outsider = ''; // the caller has access, but another firm (none) manages it
let userId = '';
let firmId = '';
let srcAccount = '';
let srcVendor = '';
let bUtilities = '';
let bAsset = '';
let bVendor = '';
let rule: ConditionalRule;

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function cleanup() {
  const tids = [tenantA, tenantB, tenantC, outsider].filter(Boolean);
  if (firmId) {
    await db.delete(tenantFirmAccountMappings).where(eq(tenantFirmAccountMappings.firmId, firmId));
    await db.delete(tenantFirmContactMappings).where(eq(tenantFirmContactMappings.firmId, firmId));
    await db.delete(conditionalRules).where(eq(conditionalRules.ownerFirmId, firmId));
    await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.firmId, firmId));
    await db.delete(firms).where(eq(firms.id, firmId));
    firmId = '';
  }
  if (tids.length > 0) {
    await db.delete(conditionalRules).where(inArray(conditionalRules.tenantId, tids));
    await db.delete(auditLog).where(inArray(auditLog.tenantId, tids));
    await db.delete(contacts).where(inArray(contacts.tenantId, tids));
    await db.delete(accounts).where(inArray(accounts.tenantId, tids));
    await db.delete(companies).where(inArray(companies.tenantId, tids));
    await db.delete(userTenantAccess).where(inArray(userTenantAccess.tenantId, tids));
    const us = await db.select({ id: users.id }).from(users).where(inArray(users.tenantId, tids));
    if (us.length > 0) await db.delete(sessions).where(inArray(sessions.userId, us.map((u) => u.id)));
    await db.delete(users).where(inArray(users.tenantId, tids));
    await db.delete(tenants).where(inArray(tenants.id, tids));
  }
  tenantA = ''; tenantB = ''; tenantC = ''; outsider = ''; userId = '';
}

async function registerTenant(label: string) {
  const { user } = await authService.register({
    email: `grm-${label}-${uniq()}@example.com`,
    password: 'password123',
    displayName: `${label} User`,
    companyName: `${label} Co`,
  });
  return user;
}

async function addAccount(tenantId: string, name: string, accountType: 'expense' | 'asset', accountNumber: string) {
  const [row] = await db.insert(accounts).values({ tenantId, name, accountType, accountNumber, detailType: accountType === 'asset' ? 'other_current_asset' : 'utilities' }).returning();
  return row!.id;
}

async function addVendor(tenantId: string, displayName: string) {
  const [row] = await db.insert(contacts).values({ tenantId, displayName, contactType: 'vendor' }).returning();
  return row!.id;
}

beforeEach(async () => {
  await cleanup();
  const a = await registerTenant('A');
  tenantA = a.tenantId;
  userId = a.id;
  tenantB = (await registerTenant('B')).tenantId;
  tenantC = (await registerTenant('C')).tenantId;
  outsider = (await registerTenant('Outsider')).tenantId;
  for (const t of [tenantA, tenantB, outsider]) {
    await db.insert(userTenantAccess).values({ userId, tenantId: t, role: 'accountant' }).onConflictDoNothing();
  }
  const [firm] = await db.insert(firms).values({ name: 'Match Firm', slug: `match-firm-${uniq()}` }).returning();
  firmId = firm!.id;
  for (const t of [tenantA, tenantB, tenantC, outsider]) await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, t));
  for (const t of [tenantA, tenantB, tenantC]) await db.insert(tenantFirmAssignments).values({ tenantId: t, firmId });

  srcAccount = await addAccount(tenantA, 'Utilities', 'expense', '96600');
  srcVendor = await addVendor(tenantA, 'City Power & Light');
  bUtilities = await addAccount(tenantB, 'Utilities - Electric', 'expense', '96610');
  bAsset = await addAccount(tenantB, 'Utilities Deposit', 'asset', '19600');
  bVendor = await addVendor(tenantB, 'City Power and Light Co');
  await addAccount(tenantC, 'Utilities', 'expense', '96600');

  const [r] = await db.insert(conditionalRules).values({
    tenantId: tenantA, scope: 'tenant_firm', ownerFirmId: firmId,
    name: 'City Power → Utilities', priority: 100,
    conditions: { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'CITY POWER' },
    actions: [{ type: 'set_account', accountId: srcAccount }, { type: 'set_vendor', vendorId: srcVendor }],
    active: true,
  }).returning();
  rule = r as unknown as ConditionalRule;
});

afterEach(async () => {
  await cleanup();
});

const ctx = () => ({ userId, tenantId: tenantA, firmId, firmRole: 'firm_admin' as const });

describe('previewGlobalMatches', () => {
  it('lists only clients the firm manages that the caller works, ranked, and saves nothing', async () => {
    const p = await service.previewGlobalMatches(ctx(), rule, { limit: 25, offset: 0 });
    expect(p.clients.map((c) => c.tenantId)).toEqual([tenantB]);
    expect(p.clients[0]!.canSave).toBe(true);
    expect(p.total).toBe(1);
    expect(p.sources.map((s) => [s.kind, s.matchText])).toEqual([['account', 'Utilities'], ['vendor', 'City Power & Light']]);

    const [acc, ven] = p.clients[0]!.targets;
    // B's default chart has an exact "Utilities" (100%); the longer name follows.
    expect(acc!.candidates[0]).toMatchObject({ name: 'Utilities', percent: 100 });
    expect(acc!.candidates[1]).toMatchObject({ id: bUtilities, name: 'Utilities - Electric', accountNumber: '96610' });
    expect(acc!.candidates[1]!.percent).toBeGreaterThan(50);
    expect(acc!.candidates[1]!.percent).toBeLessThan(100);
    expect(acc!.candidates.map((c) => c.id)).not.toContain(bAsset); // same type only
    for (let i = 1; i < acc!.candidates.length; i++) expect(acc!.candidates[i - 1]!.percent).toBeGreaterThanOrEqual(acc!.candidates[i]!.percent);
    expect(acc!.current).toEqual({ via: 'none' });

    expect(ven!.candidates[0]).toMatchObject({ id: bVendor, name: 'City Power and Light Co' });
    expect(ven!.current).toEqual({ via: 'create' });

    const maps = await db.select().from(tenantFirmAccountMappings).where(eq(tenantFirmAccountMappings.firmId, firmId));
    expect(maps).toHaveLength(0);
  });

  it('excludes the rule\'s own client, not the client it is opened from, for a Global rule', async () => {
    // A Global rule has no tenant_id; opened from B, A (where its sources live) is still its own client.
    const global = { ...rule, tenantId: null, scope: 'global_firm' } as unknown as ConditionalRule;
    const p = await service.previewGlobalMatches({ ...ctx(), tenantId: tenantB }, global, { limit: 25, offset: 0 });
    expect(p.clients.map((c) => c.tenantId)).toEqual([tenantB]);
    expect(p.sources.every((s) => s.tenantId === tenantA)).toBe(true);
    await expect(service.saveGlobalMatches({ ...ctx(), tenantId: tenantB }, global, [
      { tenantId: tenantA, kind: 'account', sourceId: srcAccount, targetId: srcAccount },
    ])).rejects.toMatchObject({ code: 'SOURCE_CLIENT' });
    const out = await service.saveGlobalMatches({ ...ctx(), tenantId: tenantB }, global, [
      { tenantId: tenantB, kind: 'account', sourceId: srcAccount, targetId: bUtilities },
    ]);
    expect(out.saved).toBe(1);
  });

  it('ranks by the typed text instead of the source name', async () => {
    const p = await service.previewGlobalMatches(ctx(), rule, { limit: 25, offset: 0, targets: [{ kind: 'account', sourceId: srcAccount, matchText: '96610' }] });
    expect(p.clients[0]!.targets).toHaveLength(1);
    expect(p.clients[0]!.targets[0]!.candidates[0]).toMatchObject({ id: bUtilities, percent: 100 });
  });

  it('refuses a source that is not a target of the rule, a personal rule, and a non-member', async () => {
    await expect(service.previewGlobalMatches(ctx(), rule, { limit: 25, offset: 0, targets: [{ kind: 'account', sourceId: bUtilities }] }))
      .rejects.toMatchObject({ code: 'NOT_A_RULE_TARGET' });
    await expect(service.previewGlobalMatches(ctx(), { ...rule, scope: 'tenant_user' }, { limit: 25, offset: 0 }))
      .rejects.toMatchObject({ code: 'RULE_NOT_FIRM_TIER' });
    await expect(service.previewGlobalMatches({ ...ctx(), firmRole: null }, rule, { limit: 25, offset: 0 }))
      .rejects.toMatchObject({ code: 'NOT_FIRM_ADMIN' });
    await expect(service.previewGlobalMatches({ ...ctx(), firmRole: 'firm_staff' }, rule, { limit: 25, offset: 0 }))
      .rejects.toMatchObject({ code: 'NOT_FIRM_ADMIN' });
  });

  it('refuses a rule that names another firm\'s account or vendor, without showing its name', async () => {
    // The outsider is not managed by this firm: its account and vendor must not be read back.
    const theirAccount = await addAccount(outsider, 'Outsider Secret Account', 'expense', '99999');
    const theirVendor = await addVendor(outsider, 'Outsider Secret Vendor');
    const foreign = { ...rule, actions: [{ type: 'set_account', accountId: theirAccount }, { type: 'set_vendor', vendorId: theirVendor }] } as unknown as ConditionalRule;
    await expect(service.previewGlobalMatches(ctx(), foreign, { limit: 25, offset: 0 }))
      .rejects.toMatchObject({ code: 'SOURCE_NOT_IN_FIRM' });
    await expect(service.saveGlobalMatches(ctx(), foreign, [
      { tenantId: tenantB, kind: 'account', sourceId: theirAccount, targetId: bUtilities },
    ])).rejects.toMatchObject({ code: 'SOURCE_NOT_IN_FIRM' });
  });
});

describe('getMappingOptions with matchText', () => {
  it('gives each account a percent and lists the best first', async () => {
    const o = await getMappingOptions(userId, tenantB, 'Utilities');
    expect(o.accounts[0]).toMatchObject({ name: 'Utilities', percent: 100 });
    for (let i = 1; i < o.accounts.length; i++) expect(o.accounts[i - 1]!.percent!).toBeGreaterThanOrEqual(o.accounts[i]!.percent!);
    const plain = await getMappingOptions(userId, tenantB);
    expect(plain.accounts.every((a) => a.percent === undefined)).toBe(true);
  });
});

describe('saveGlobalMatches', () => {
  it('saves confirmed choices as audited mappings that the resolver then uses', async () => {
    const out = await service.saveGlobalMatches(ctx(), rule, [
      { tenantId: tenantB, kind: 'account', sourceId: srcAccount, targetId: bUtilities },
      { tenantId: tenantB, kind: 'vendor', sourceId: srcVendor, targetId: bVendor },
    ]);
    expect(out.saved).toBe(2);

    const audits = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, tenantB), inArray(auditLog.entityType, ['firm_account_mapping', 'firm_contact_mapping'])));
    expect(audits.map((x) => x.entityType).sort()).toEqual(['firm_account_mapping', 'firm_contact_mapping']);

    const p = await service.previewGlobalMatches(ctx(), rule, { limit: 25, offset: 0 });
    expect(p.clients[0]!.targets.map((t) => t.current)).toEqual([
      { via: 'mapping', id: bUtilities, name: 'Utilities - Electric' },
      { via: 'mapping', id: bVendor, name: 'City Power and Light Co' },
    ]);

    const actions = rule.actions as Action[];
    const resolved = await resolveActionsForTenant(tenantB, actions, { scope: 'global_firm' });
    expect(resolved).toEqual([{ type: 'set_account', accountId: bUtilities }, { type: 'set_vendor', vendorId: bVendor }]);
    const dry = await resolveActionsForTenant(tenantB, actions, { scope: 'global_firm', dryRun: true });
    expect(dry).toEqual(resolved);

    // A mapping to a since-deactivated vendor reads as unmapped: back to the exact-name lookup.
    await db.update(contacts).set({ isActive: false }).where(eq(contacts.id, bVendor));
    const after = await resolveActionsForTenant(tenantB, actions, { scope: 'global_firm', dryRun: true });
    expect(after[1]).toEqual({ type: 'set_vendor', vendorId: srcVendor }); // dry run leaves an unresolved vendor as-is
    void newCaches;
  });

  it('saves nothing when any client is refused', async () => {
    await expect(service.saveGlobalMatches(ctx(), rule, [
      { tenantId: tenantB, kind: 'account', sourceId: srcAccount, targetId: bUtilities },
      { tenantId: tenantC, kind: 'account', sourceId: srcAccount, targetId: bUtilities },
    ])).rejects.toMatchObject({ code: 'TENANT_ACCESS_DENIED' });
    await expect(service.saveGlobalMatches(ctx(), rule, [
      { tenantId: outsider, kind: 'account', sourceId: srcAccount, targetId: bUtilities },
    ])).rejects.toMatchObject({ code: 'TENANT_NOT_IN_FIRM' });
    await expect(service.saveGlobalMatches(ctx(), rule, [
      { tenantId: tenantA, kind: 'account', sourceId: srcAccount, targetId: srcAccount },
    ])).rejects.toMatchObject({ code: 'SOURCE_CLIENT' });
    // A valid row before a bad one: the valid row is not written either.
    await expect(service.saveGlobalMatches(ctx(), rule, [
      { tenantId: tenantB, kind: 'vendor', sourceId: srcVendor, targetId: bVendor },
      { tenantId: tenantB, kind: 'account', sourceId: srcAccount, targetId: bAsset },
    ])).rejects.toMatchObject({ code: 'ACCOUNT_TYPE_MISMATCH' });
    await expect(service.saveGlobalMatches(ctx(), rule, [
      { tenantId: tenantB, kind: 'account', sourceId: srcAccount, targetId: bUtilities },
      { tenantId: tenantB, kind: 'vendor', sourceId: srcVendor, targetId: bUtilities },
    ])).rejects.toMatchObject({ code: 'CONTACT_NOT_IN_TENANT' });
    expect(await db.select().from(tenantFirmContactMappings).where(eq(tenantFirmContactMappings.firmId, firmId))).toHaveLength(0);
    expect(await db.select().from(tenantFirmAccountMappings).where(eq(tenantFirmAccountMappings.firmId, firmId))).toHaveLength(0);
  });
});

// Standard tags (migration 0303): a chart seeded from a template tags its
// everyday accounts, so a rule written on A's starter "Utilities" finds B's
// starter "Utilities" with no mapping.
describe('standard account tags', () => {
  const seeded = async (tenantId: string, name: string) => {
    // Not the "Utilities" the setup adds by hand under the same name.
    const [row] = await db.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.name, name), ne(accounts.id, srcAccount)));
    return row!;
  };
  const ruleOn = async (accountId: string) => {
    const [r] = await db.insert(conditionalRules).values({
      tenantId: tenantA, scope: 'tenant_firm', ownerFirmId: firmId, name: 'Power → Utilities', priority: 100,
      conditions: { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'POWER' },
      actions: [{ type: 'set_account', accountId }], active: true,
    }).returning();
    return r as unknown as ConditionalRule;
  };

  it("a new client's chart tags its everyday accounts, and not its system accounts", async () => {
    expect((await seeded(tenantA, 'Utilities')).standardTag).toBe('utilities');
    expect((await seeded(tenantA, 'Office Supplies')).standardTag).toBe('office_supplies');
    const system = await db.select().from(accounts).where(and(eq(accounts.tenantId, tenantA), eq(accounts.isSystem, true)));
    expect(system.length).toBeGreaterThan(0);
    expect(system.every((x) => x.standardTag === null)).toBe(true);
    expect((await db.select().from(accounts).where(eq(accounts.id, srcAccount)))[0]!.standardTag).toBeNull(); // added by hand
  });

  it("the resolver and the preview find the other client's account by the tag; a mapping still wins", async () => {
    const aUtil = await seeded(tenantA, 'Utilities');
    const bUtil = await seeded(tenantB, 'Utilities');
    const r = await ruleOn(aUtil.id);
    const actions = r.actions as Action[];
    expect(await resolveActionsForTenant(tenantB, actions, { scope: 'global_firm' })).toEqual([{ type: 'set_account', accountId: bUtil.id }]);
    expect(await resolveActionsForTenant(tenantB, actions, { scope: 'global_firm', dryRun: true })).toEqual([{ type: 'set_account', accountId: bUtil.id }]);
    const p = await service.previewGlobalMatches(ctx(), r, { limit: 25, offset: 0 });
    expect(p.clients[0]!.targets[0]!.current).toEqual({ via: 'tag', id: bUtil.id, name: 'Utilities' });

    await service.saveGlobalMatches(ctx(), r, [{ tenantId: tenantB, kind: 'account', sourceId: aUtil.id, targetId: bUtilities }]);
    expect(await resolveActionsForTenant(tenantB, actions, { scope: 'global_firm' })).toEqual([{ type: 'set_account', accountId: bUtilities }]);
  });

  it('no match when two accounts hold the tag, or the only one is inactive', async () => {
    const aUtil = await seeded(tenantA, 'Utilities');
    const bUtil = await seeded(tenantB, 'Utilities');
    const actions = (await ruleOn(aUtil.id)).actions as Action[];
    await db.update(accounts).set({ standardTag: 'utilities' }).where(eq(accounts.id, bUtilities));
    expect(await resolveActionsForTenant(tenantB, actions, { scope: 'global_firm' })).toEqual([]);
    await db.update(accounts).set({ standardTag: null }).where(eq(accounts.id, bUtilities));
    await db.update(accounts).set({ isActive: false }).where(eq(accounts.id, bUtil.id));
    expect(await resolveActionsForTenant(tenantB, actions, { scope: 'global_firm' })).toEqual([]);
  });

  it("changing the account's type clears its tag; renaming keeps it; the tag cannot be set through an edit", async () => {
    const util = await seeded(tenantB, 'Utilities');
    await accountsService.update(tenantB, util.id, { name: 'Utilities - All' } as Parameters<typeof accountsService.update>[2]);
    expect((await seeded(tenantB, 'Utilities - All')).standardTag).toBe('utilities');
    await accountsService.update(tenantB, util.id, { standardTag: 'software' } as unknown as Parameters<typeof accountsService.update>[2]);
    expect((await seeded(tenantB, 'Utilities - All')).standardTag).toBe('utilities');
    await accountsService.update(tenantB, util.id, { accountType: 'other_expense', detailType: null } as unknown as Parameters<typeof accountsService.update>[2]);
    expect((await seeded(tenantB, 'Utilities - All')).standardTag).toBeNull();
  });
});
