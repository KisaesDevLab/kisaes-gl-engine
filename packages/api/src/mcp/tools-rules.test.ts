// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Bank rules through the real dispatcher.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));
import { db, pool } from '../db/index.js';
import {
  accounts, bankConnections, bankFeedItems, categorizationHistory, companies, conditionalRules, firmUsers, tenantFirmAssignments,
} from '../db/schema/index.js';
import { setFlag } from '../services/feature-flags.service.js';
import { setUserPermissions } from '../services/permission.service.js';
import {
  addCompany, callTool, cleanMcpDb, data, failure, grant, makeClient, makeKey, makeOAuthToken, makeStaff, setUpSystem, type TestClient,
} from './practice-test-kit.js';

const NONE = '00000000-0000-4000-8000-000000000000';
const leaf = (value: string) => ({ type: 'leaf', field: 'descriptor', operator: 'contains', value });
const setAccount = (accountId: string) => [{ type: 'set_account', accountId }];

let alpha: TestClient;
let stranger: TestClient;
let sibling = '';
let firmId = '';
let staffId = '';
let key = '';
let bank = '';
let rent = '';
let siblingAccount = '';
let strangerAccount = '';

interface Shown { done: boolean; preview: Record<string, unknown>; confirm_token: string }
const call = (name: string, args: Record<string, unknown> = {}, token = key) => callTool(token, name, { company_id: alpha.companyId, ...args });
async function confirmed<T = Record<string, unknown>>(name: string, args: Record<string, unknown>, token = key): Promise<{ preview: string; result: T }> {
  const seen = data<Shown>(await call(name, args, token));
  return { preview: JSON.stringify(seen.preview), result: data<T>(await call(name, { ...args, confirm_token: seen.confirm_token }, token)) };
}
const account = async (tenantId: string, companyId: string, name: string, accountType = 'expense', detailType?: string) =>
  (await db.insert(accounts).values({ tenantId, companyId, name, accountType, detailType }).returning())[0]!.id;
const ruleCount = async () => (await db.select({ id: conditionalRules.id }).from(conditionalRules)).length;
async function storedRule(v: Partial<typeof conditionalRules.$inferInsert> = {}) {
  const [row] = await db.insert(conditionalRules).values({
    tenantId: alpha.tenantId, name: 'Stored', scope: 'tenant_user', ownerUserId: staffId, conditions: leaf('ADOBE'), actions: setAccount(rent), ...v,
  }).returning();
  return row!.id;
}
const globalRule = () => storedRule({ tenantId: null, scope: 'global_firm', ownerUserId: null, ownerFirmId: firmId, name: 'Global', actions: setAccount(strangerAccount) });

beforeAll(async () => {
  await cleanMcpDb();
  await setUpSystem();
  alpha = await makeClient('Alpha', ['CONDITIONAL_RULES_V1', 'RULES_TIERED_V1']);
  stranger = await makeClient('Stranger', ['CONDITIONAL_RULES_V1', 'RULES_TIERED_V1']);
  sibling = await addCompany(alpha, 'Sibling Co');
  bank = await account(alpha.tenantId, alpha.companyId, 'Checking', 'asset', 'bank');
  rent = await account(alpha.tenantId, alpha.companyId, 'Rent');
  siblingAccount = await account(alpha.tenantId, sibling, 'Sibling Rent');
  strangerAccount = await account(stranger.tenantId, stranger.companyId, 'Stranger Rent');
  staffId = await makeStaff(alpha);
  await grant(staffId, alpha, 'accountant');
  key = await makeKey(staffId, alpha.tenantId, 'practice');
  // Registration puts the client under the default practice.
  const [managed] = await db.select().from(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, alpha.tenantId));
  firmId = managed!.firmId;
  await db.insert(firmUsers).values({ firmId, userId: staffId, firmRole: 'firm_admin' });
  for (const [companyId, description] of [[alpha.companyId, 'ADOBE SYSTEMS'], [alpha.companyId, 'OTHER'], [sibling, 'ADOBE SIBLING']] as const) {
    const [conn] = await db.insert(bankConnections).values({ tenantId: alpha.tenantId, companyId, accountId: bank, institutionName: 'Bank' }).returning();
    await db.insert(bankFeedItems).values({
      tenantId: alpha.tenantId, companyId, bankConnectionId: conn!.id, feedDate: '2026-05-10', description, amount: '20.0000', status: 'pending',
    });
  }
}, 60_000);

beforeEach(async () => { await db.execute(sql`DELETE FROM conditional_rules`); });

afterAll(async () => {
  await db.execute(sql`DELETE FROM conditional_rules`);
  await db.execute(sql`DELETE FROM bank_feed_items`);
  await db.delete(firmUsers).where(eq(firmUsers.userId, staffId));
  await cleanMcpDb();
  await pool.end();
});

const ALL: Array<[string, Record<string, unknown>]> = [
  ['list_bank_rules', {}],
  ['create_bank_rule', { name: 'x', conditions: leaf('X'), actions: [{ type: 'skip_ai' }] }],
  ['update_bank_rule', { rule_id: NONE, active: false }],
  ['test_bank_rules', { mode: 'draft', conditions: leaf('X'), actions: [{ type: 'skip_ai' }] }],
];

describe('who may call the tools', () => {
  const codes = async (token: string, companyId = alpha.companyId) =>
    Promise.all(ALL.map(async ([name, args]) => failure(await callTool(token, name, { ...args, company_id: companyId }))?.split(':')[0]));
  const all = (code: string) => ALL.map(() => code);

  it('checks scope, permission, role, feature, consent and client', async () => {
    expect(await codes(await makeKey(staffId, alpha.tenantId, 'read,write,banking'))).toEqual(all('SCOPE_DENIED'));
    expect(await codes(await makeKey(staffId, alpha.tenantId, 'practice_read'))).toEqual([undefined, 'SCOPE_DENIED', 'SCOPE_DENIED', 'SCOPE_DENIED']);
    const clerk = await makeStaff(alpha, 'bookkeeper');
    await setUserPermissions(alpha.tenantId, clerk, { overrides: { banking: 'view' } });
    const clerkKey = await makeKey(clerk, alpha.tenantId, 'all');
    expect(await codes(clerkKey)).toEqual([undefined, 'PERMISSION_DENIED', 'PERMISSION_DENIED', 'PERMISSION_DENIED']);
    await setUserPermissions(alpha.tenantId, clerk, { overrides: { contacts: 'full' } });
    expect(await codes(clerkKey)).toEqual(all('PERMISSION_DENIED'));
    expect((await codes(await makeKey(await makeStaff(alpha, 'readonly'), alpha.tenantId, 'all')))[0]).toBe('PRACTICE_STAFF_ONLY');
    expect(await codes(await makeKey(await makeStaff(alpha, 'owner', 'client'), alpha.tenantId, 'all'))).toEqual(all('FEATURE_NOT_AVAILABLE'));
    await setFlag(alpha.tenantId, 'CONDITIONAL_RULES_V1', { enabled: false });
    expect(await codes(key)).toEqual(all('FEATURE_OFF'));
    await setFlag(alpha.tenantId, 'CONDITIONAL_RULES_V1', { enabled: true });
    await db.update(companies).set({ aiEnabled: false }).where(eq(companies.id, alpha.companyId));
    expect(await codes(key)).toEqual(all('AI_NOT_OPTED_IN'));
    await db.update(companies).set({ aiEnabled: true }).where(eq(companies.id, alpha.companyId));
    expect(await codes(key, stranger.companyId)).toEqual(all('ACCESS_DENIED'));
  });

  it('gives the overview to a signed-in person only', async () => {
    expect(failure(await call('get_bank_rules_overview'))).toMatch(/^SIGN_IN_REQUIRED/);
    await storedRule();
    const token = await makeOAuthToken(staffId, 'practice_read');
    expect(data(await call('get_bank_rules_overview', {}, token))).toMatchObject({
      waiting_bank_lines: 2, matched: 1, ready_to_post: 1, total_rules: 1, rules: [{ name: { untrusted: true, text: 'Stored' }, level: 'client' }],
    });
    await db.execute(sql`INSERT INTO accountant_company_exclusions (user_id, company_id) VALUES (${staffId}, ${alpha.companyId})`);
    expect(failure(await call('get_bank_rules_overview', {}, token))).toMatch(/^ACCESS_DENIED/);
    expect(failure(await call('list_bank_rules'))).toMatch(/^ACCESS_DENIED/);
    await db.execute(sql`DELETE FROM accountant_company_exclusions`);
  });
});

describe('reading rules', () => {
  it('lists this company\'s, shared and global rules, not a sibling\'s, and hides other clients\' ids', async () => {
    const shared = await storedRule();
    const theirs = await storedRule({ companyId: sibling, name: 'Sibling rule' });
    const global = await globalRule();
    const r = data<{ total: number; rules: Array<{ rule_id: string; level: string }> }>(await call('list_bank_rules'));
    expect(r.rules.map((x) => [x.rule_id, x.level]).sort()).toEqual([[shared, 'client'], [global, 'global']].sort());
    expect(data(await call('list_bank_rules', { rule_id: shared }))).toMatchObject({ conditions: leaf('ADOBE'), names: { [rent]: 'Rent' }, latest_uses: [] });
    expect(JSON.stringify(data(await call('list_bank_rules', { rule_id: global })))).not.toContain(strangerAccount);
    expect(failure(await call('list_bank_rules', { rule_id: theirs }))).toMatch(/^NOT_FOUND/);
  });

  it('shows only client rules while firm tiers are off', async () => {
    await storedRule();
    await globalRule();
    await setFlag(alpha.tenantId, 'RULES_TIERED_V1', { enabled: false });
    expect(data(await call('list_bank_rules'))).toMatchObject({ total: 1 });
    expect(failure(await call('create_bank_rule', { name: 'x', level: 'client_firm', conditions: leaf('X'), actions: setAccount(rent) }))).toMatch(/^FEATURE_OFF/);
    await setFlag(alpha.tenantId, 'RULES_TIERED_V1', { enabled: true });
  });
});

describe('creating and changing rules', () => {
  it('creates a rule after a preview that saves nothing', async () => {
    const args = { name: 'Adobe', conditions: leaf('ADOBE'), actions: setAccount(rent), priority: 5 };
    data(await call('create_bank_rule', args));
    expect(await ruleCount()).toBe(0);
    const { preview, result } = await confirmed('create_bank_rule', args);
    expect(preview).toContain('every company in this client file');
    expect(result).toMatchObject({ created: true, level: 'client', priority: 5, on_recent_bank_lines: { bank_lines_tried: 2, would_match: 1 } });
    const [row] = await db.select().from(conditionalRules);
    expect(row).toMatchObject({ scope: 'tenant_user', tenantId: alpha.tenantId, companyId: alpha.companyId, ownerUserId: staffId, autoAccept: false });
  });

  it('makes a firm rule for the client only with a role in the firm', async () => {
    const args = { name: 'Firm', level: 'client_firm', conditions: leaf('ADOBE'), actions: setAccount(rent) };
    expect((await confirmed('create_bank_rule', args)).result).toMatchObject({ level: 'client_firm' });
    const outsider = await makeKey(await makeStaff(alpha), alpha.tenantId, 'practice');
    expect(failure(await call('create_bank_rule', args, outsider))).toMatch(/^NOT_FIRM_STAFF/);
    const [firmRule] = await db.select().from(conditionalRules);
    expect(failure(await call('update_bank_rule', { rule_id: firmRule!.id, active: false }, outsider))).toMatch(/^NOT_FIRM_STAFF/);
  });

  it('never makes or changes a global rule, even for a firm admin', async () => {
    const body = { name: 'G', conditions: leaf('X'), actions: setAccount(rent) };
    expect(failure(await call('create_bank_rule', { ...body, level: 'global' }))).toMatch(/^INVALID_PARAMS/);
    // An unknown argument is dropped, never passed on.
    await confirmed('create_bank_rule', { ...body, scope: 'global_firm' });
    expect((await db.select().from(conditionalRules)).map((r) => r.scope)).toEqual(['tenant_user']);
    const global = await globalRule();
    expect(failure(await call('update_bank_rule', { rule_id: global, active: false }))).toMatch(/^GLOBAL_RULE/);
    expect((await db.query.conditionalRules.findFirst({ where: eq(conditionalRules.id, global) }))!.active).toBe(true);
  });

  it('refuses accounts of another client or a sibling company, wherever they are in the rule', async () => {
    for (const bad of [strangerAccount, siblingAccount]) {
      const bodies = [
        { conditions: leaf('X'), actions: setAccount(bad) },
        { conditions: leaf('X'), actions: [{ type: 'split_by_percentage', splits: [{ accountId: rent, percent: 50 }, { accountId: bad, percent: 50 }] }] },
        { conditions: { type: 'group', op: 'AND', children: [{ type: 'leaf', field: 'account_source_id', operator: 'eq', value: bad }] }, actions: setAccount(rent) },
      ];
      for (const body of bodies) {
        expect(failure(await call('create_bank_rule', { name: 'x', ...body }))).toMatch(/do not belong|different company/);
        expect(failure(await call('test_bank_rules', { mode: 'draft', ...body }))).toMatch(/do not belong|different company/);
      }
      const mine = await storedRule();
      expect(failure(await call('update_bank_rule', { rule_id: mine, actions: setAccount(bad) }))).toMatch(/do not belong|different company/);
    }
    expect(failure(await call('create_bank_rule', { name: 'x', conditions: leaf('X'), actions: [{ type: 'set_tag', tagId: NONE }] }))).toMatch(/tag/);
  });

  it('changes a rule, switches it off, and refuses a stale confirmation or a sibling\'s rule', async () => {
    const rule = await storedRule();
    const { result } = await confirmed('update_bank_rule', { rule_id: rule, active: false, priority: 7 });
    expect(result).toMatchObject({ changed: true, active: false, priority: 7 });
    const args = { rule_id: rule, name: 'New name' };
    const seen = data<Shown>(await call('update_bank_rule', args));
    await db.update(conditionalRules).set({ name: 'Changed by a person', updatedAt: new Date() }).where(eq(conditionalRules.id, rule));
    expect(failure(await call('update_bank_rule', { ...args, confirm_token: seen.confirm_token }))).toMatch(/^CHANGED_SINCE_PREVIEW/);
    expect(failure(await call('update_bank_rule', { rule_id: rule }))).toMatch(/^INVALID_PARAMS/);
    expect(failure(await call('update_bank_rule', { rule_id: await storedRule({ companyId: sibling }), active: false }))).toMatch(/^NOT_FOUND/);
  });
});

describe('testing rules', () => {
  it('tries a draft on this company\'s lines, on one line, and the saved rules, saving nothing', async () => {
    const draft = { mode: 'draft', conditions: leaf('ADOBE'), actions: setAccount(rent) };
    const r = data<{ would_match: number; bank_lines_tried: number }>(await call('test_bank_rules', draft));
    expect(r).toMatchObject({ saved: false, bank_lines_tried: 2, would_match: 1 });
    const lines = await db.select().from(bankFeedItems).where(eq(bankFeedItems.tenantId, alpha.tenantId));
    const own = lines.find((l) => l.description === 'ADOBE SYSTEMS')!;
    const theirs = lines.find((l) => l.companyId === sibling)!;
    expect(data(await call('test_bank_rules', { ...draft, feed_item_id: own.id }))).toMatchObject({ matched: true });
    expect(failure(await call('test_bank_rules', { ...draft, feed_item_id: theirs.id }))).toMatch(/^NOT_FOUND/);
    expect(await ruleCount()).toBe(0);
    await storedRule();
    const active = { mode: 'active', description: 'ADOBE INC', amount: '20.00', bank_account_id: bank };
    expect(data(await call('test_bank_rules', active))).toMatchObject({ matched: true, first_rule: { untrusted: true, text: 'Stored' }, category: 'Rent' });
    expect(data(await call('test_bank_rules', { ...active, description: 'nothing' }))).toEqual({ matched: false });
    expect(failure(await call('test_bank_rules', { ...active, bank_account_id: strangerAccount }))).toMatch(/do not belong/);
  });
});

describe('a client file with several companies', () => {
  it('shows no rule name or proposed rule of a sibling company', async () => {
    const theirs = await storedRule({ companyId: sibling, name: 'Sibling secret' });
    const active = { mode: 'active', description: 'ADOBE INC', amount: '20.00', bank_account_id: bank };
    const tried = await call('test_bank_rules', active);
    expect(data(tried)).toMatchObject({ matched: true, first_rule: 'A rule of another company in this client file' });
    const overview = await call('get_bank_rules_overview', {}, await makeOAuthToken(staffId, 'practice_read'));
    expect(data(overview)).toMatchObject({ total_rules: 1, rules: [{ rule_id: null, matched: 1 }] });
    expect(JSON.stringify([tried, overview])).not.toMatch(new RegExp(`Sibling secret|${theirs}`));

    // Learned in the sibling, on an account both companies share.
    const [shared] = await db.insert(accounts).values({ tenantId: alpha.tenantId, companyId: null, name: 'Shared', accountType: 'expense' }).returning();
    await db.insert(categorizationHistory).values({
      tenantId: alpha.tenantId, payeePattern: 'sibling payee', accountId: shared!.id, timesConfirmed: 9, timesOverridden: 0,
    });
    const listed = await call('list_bank_rules', { include_suggestions: true });
    expect(data(listed)).toHaveProperty('suggestions_note');
    expect(JSON.stringify(listed)).not.toContain('sibling payee');
    await db.execute(sql`DELETE FROM categorization_history`);
  });
});
