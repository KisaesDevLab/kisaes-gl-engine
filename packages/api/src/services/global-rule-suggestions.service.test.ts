// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Suggested Global rules: how the firm's clients code the same bank payee.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { GLOBAL_RULE_SUGGESTION_DEFAULTS, globalRuleSuggestionSettingsSchema, type GlobalRuleSuggestionSettings } from '@kis-books/shared';
import { db } from '../db/index.js';
import {
  tenants, users, sessions, companies, accounts, auditLog, conditionalRules, firms, tenantFirmAssignments,
  userTenantAccess, bankConnections, bankFeedItems, transactions, journalLines, tenantFeatureFlags,
  firmRuleSuggestionSettings, firmRuleSuggestionDismissals,
} from '../db/schema/index.js';
import * as authService from './auth.service.js';
import * as service from './global-rule-suggestions.service.js';
import { contextFromFeedItem } from './conditional-rules-engine.service.js';
import * as bankFeedService from './bank-feed.service.js';

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let userId = '';
let firmId = '';
/** Six clients the caller works, then one the firm manages that the caller does not work. */
let clients: string[] = [];
let notWorked = '';
const bankAccount = new Map<string, string>();
const connection = new Map<string, string>();

async function cleanup() {
  const tids = [...clients, notWorked].filter(Boolean);
  if (firmId) {
    await db.delete(firmRuleSuggestionDismissals).where(eq(firmRuleSuggestionDismissals.firmId, firmId));
    await db.delete(firmRuleSuggestionSettings).where(eq(firmRuleSuggestionSettings.firmId, firmId));
    await db.delete(auditLog).where(eq(auditLog.tenantId, firmId));
    await db.delete(conditionalRules).where(eq(conditionalRules.ownerFirmId, firmId));
    await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.firmId, firmId));
    await db.delete(firms).where(eq(firms.id, firmId));
    firmId = '';
  }
  if (tids.length) {
    await db.delete(bankFeedItems).where(inArray(bankFeedItems.tenantId, tids));
    await db.delete(journalLines).where(inArray(journalLines.tenantId, tids));
    await db.delete(transactions).where(inArray(transactions.tenantId, tids));
    await db.delete(bankConnections).where(inArray(bankConnections.tenantId, tids));
    await db.delete(tenantFeatureFlags).where(inArray(tenantFeatureFlags.tenantId, tids));
    await db.delete(conditionalRules).where(inArray(conditionalRules.tenantId, tids));
    await db.delete(auditLog).where(inArray(auditLog.tenantId, tids));
    await db.delete(accounts).where(inArray(accounts.tenantId, tids));
    await db.delete(companies).where(inArray(companies.tenantId, tids));
    await db.delete(userTenantAccess).where(inArray(userTenantAccess.tenantId, tids));
    const us = await db.select({ id: users.id }).from(users).where(inArray(users.tenantId, tids));
    if (us.length) await db.delete(sessions).where(inArray(sessions.userId, us.map((u) => u.id)));
    await db.delete(users).where(inArray(users.tenantId, tids));
    await db.delete(tenants).where(inArray(tenants.id, tids));
  }
  clients = []; notWorked = ''; userId = '';
  bankAccount.clear(); connection.clear();
}

async function registerTenant(label: string) {
  const { user } = await authService.register({
    email: `grs-${label}-${uniq()}@example.com`, password: 'password123',
    displayName: `${label} User`, companyName: `${label} Co`,
  });
  return user;
}

// Numbers no starter chart uses: a random 5-digit number sometimes hit one (23505).
let accountSeq = 0;
async function addAccount(tenantId: string, name: string, opts: { type?: 'expense' | 'asset'; detail?: string; sensitive?: boolean } = {}) {
  const [row] = await db.insert(accounts).values({
    tenantId, name, accountType: opts.type ?? 'expense', detailType: opts.detail ?? 'other_expense',
    accountNumber: String(9_900_000 + ++accountSeq), isSensitive: opts.sensitive ?? false,
  }).returning();
  return row!.id;
}

/** The client's own Utilities account from its starter chart (standard tag utilities). */
async function utilitiesOf(tenantId: string) {
  const [row] = await db.select({ id: accounts.id, tag: accounts.standardTag }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.name, 'Utilities')));
  expect(row?.tag).toBe('utilities');
  return row!.id;
}

interface PostOpts { date?: string; split?: string; ruleId?: string; voided?: boolean; txnType?: string; payee?: string; noBankLine?: boolean }

/** A bank line a person categorized: money out from the client's checking to `codedAccount`. */
async function post(tenantId: string, text: string, amount: string, codedAccount: string, opts: PostOpts = {}) {
  const date = opts.date ?? new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10);
  const [tx] = await db.insert(transactions).values({ tenantId, txnType: opts.txnType ?? 'expense', txnDate: date }).returning();
  const [bankLine] = await db.insert(journalLines).values({ tenantId, transactionId: tx!.id, accountId: bankAccount.get(tenantId)!, credit: amount }).returning();
  if (opts.split) {
    const half = (Number(amount) / 2).toFixed(2);
    await db.insert(journalLines).values([
      { tenantId, transactionId: tx!.id, accountId: codedAccount, debit: half },
      { tenantId, transactionId: tx!.id, accountId: opts.split, debit: (Number(amount) - Number(half)).toFixed(2) },
    ]);
  } else {
    await db.insert(journalLines).values({ tenantId, transactionId: tx!.id, accountId: codedAccount, debit: amount });
  }
  await db.insert(bankFeedItems).values({
    tenantId, bankConnectionId: connection.get(tenantId)!, feedDate: date, amount,
    description: text, originalDescription: text, status: 'categorized',
    matchedTransactionId: tx!.id, matchedJournalLineId: opts.noBankLine ? null : bankLine!.id,
    ...(opts.payee ? { payeeNameOnCheck: opts.payee } : {}),
    ...(opts.ruleId ? { suggestedRuleId: opts.ruleId, suggestedRuleKind: 'conditional' } : {}),
    ...(opts.voided ? { entryVoidedAt: new Date() } : {}),
  });
}

/** Three City Power lines per client, in the different ways banks write them. */
const CITY_POWER = [
  (n: number) => `CITY POWER & LIGHT #${n} WEB PMT`,
  (n: number) => `ACH DEBIT CITY POWER & LIGHT ${n}`,
  (n: number) => `City Power & Light - Web Pmt ${n}`,
];

async function cityPowerAt(tenantId: string, lines = 3) {
  const util = await utilitiesOf(tenantId);
  for (let i = 0; i < lines; i++) await post(tenantId, CITY_POWER[i % 3]!(1000 + i), `${120 + i}.50`, util);
  return util;
}

const ctx = (firmRole: 'firm_admin' | 'firm_staff' = 'firm_admin') => ({ userId, firmId, firmRole });
const settings = (over: Partial<GlobalRuleSuggestionSettings> = {}): GlobalRuleSuggestionSettings => ({ ...GLOBAL_RULE_SUGGESTION_DEFAULTS, ...over });

beforeEach(async () => {
  await cleanup();
  const first = await registerTenant('A');
  userId = first.id;
  clients = [first.tenantId];
  for (const l of ['B', 'C', 'D', 'E', 'F']) clients.push((await registerTenant(l)).tenantId);
  notWorked = (await registerTenant('G')).tenantId;
  const [firm] = await db.insert(firms).values({ name: 'Suggest Firm', slug: `suggest-firm-${uniq()}` }).returning();
  firmId = firm!.id;
  for (const t of [...clients, notWorked]) {
    if (t !== clients[0]) await db.insert(userTenantAccess).values({ userId, tenantId: t, role: 'accountant' }).onConflictDoNothing();
    await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, t));
    await db.insert(tenantFirmAssignments).values({ tenantId: t, firmId });
    await db.insert(tenantFeatureFlags).values({ tenantId: t, flagKey: 'RULES_TIERED_V1', enabled: true, rolloutPercent: 100 }).onConflictDoNothing();
    const bank = await addAccount(t, 'Operating Checking', { type: 'asset', detail: 'checking' });
    bankAccount.set(t, bank);
    const [conn] = await db.insert(bankConnections).values({ tenantId: t, accountId: bank, provider: 'manual' }).returning();
    connection.set(t, conn!.id);
  }
  // The caller does not work G.
  await db.delete(userTenantAccess).where(and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, notWorked)));
});

afterEach(async () => {
  await cleanup();
});

describe('payeeKeys', () => {
  it('drops bank filler words and stops at the first number', () => {
    expect(service.payeeKeys('ACH DEBIT CITY POWER & LIGHT 1001')).toEqual(['city', 'city power', 'city power & light']);
    expect(service.payeeKeys('CITY POWER & LIGHT #1000 WEB PMT')).toEqual(['city', 'city power', 'city power & light']);
    expect(service.payeeKeys('CHECK 3301')).toEqual([]);
    expect(service.payeeKeys('POS PURCHASE ABC')).toEqual([]); // one word under 4 characters
    expect(service.payeeKeys('Lakeside Telecom of Ohio')).toEqual(['lakeside', 'lakeside telecom']); // never ends on "of"
  });
});

describe('settings', () => {
  it('validates the bounds', () => {
    const ok = settings();
    expect(globalRuleSuggestionSettingsSchema.safeParse(ok).success).toBe(true);
    for (const bad of [{ minClients: 1 }, { minClients: 51 }, { months: 0 }, { months: 37 }, { minLines: 0 }, { agreementPct: 49 },
      { nameMatchPct: 101 }, { minAmount: '5.001' }, { minAmount: '-1' }, { minAmount: '1000000.01' }]) {
      expect(globalRuleSuggestionSettingsSchema.safeParse({ ...ok, ...bad }).success).toBe(false);
    }
  });

  it('uses the defaults until saved, then saves and audits', async () => {
    expect(await service.getSettings(firmId)).toEqual({ settings: GLOBAL_RULE_SUGGESTION_DEFAULTS, saved: false });
    const saved = await service.saveSettings(firmId, settings({ minClients: 3, minAmount: '10' }), userId);
    expect(saved).toMatchObject({ minClients: 3, minAmount: '10.00' });
    expect((await service.getSettings(firmId)).saved).toBe(true);
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, firmId), eq(auditLog.entityType, 'firm_rule_suggestion_settings')));
    expect(audits).toHaveLength(1);
  });
});

describe('analyse', () => {
  it('suggests a payee five clients code to the same tagged account, with the longest key', async () => {
    const utils: string[] = [];
    for (const t of clients.slice(0, 5)) utils.push(await cityPowerAt(t));
    // G codes it too, but the caller does not work G.
    await cityPowerAt(notWorked);

    const out = await service.analyse(userId, firmId, settings());
    expect(out.clientsAnalysed).toBe(6);
    expect(out.suggestions).toHaveLength(1);
    const s = out.suggestions[0]!;
    expect(s).toMatchObject({
      keyText: 'city power & light', accountKey: 'tag:expense:standard:utilities', clientCount: 5, lineCount: 15,
      condition: { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'city power & light' },
      tag: { kind: 'standard', key: 'utilities' },
    });
    expect(s.clients.map((c) => c.accountId).sort()).toEqual([...utils].sort());
    expect(s.clients.map((c) => c.tenantId)).not.toContain(notWorked);
    for (const c of s.clients) expect(c).toMatchObject({ matchingLines: 3, agreeingLines: 3, agreementPct: 100, hasRule: false });
  });

  it('needs the client minimum', async () => {
    for (const t of clients.slice(0, 4)) await cityPowerAt(t);
    await cityPowerAt(notWorked);
    expect((await service.analyse(userId, firmId, settings())).suggestions).toEqual([]);
    expect((await service.analyse(userId, firmId, settings({ minClients: 4 }))).suggestions).toHaveLength(1);
  });

  it('leaves out rule-posted, voided and small lines', async () => {
    for (const t of clients.slice(0, 5)) await cityPowerAt(t, 2);
    const [a, b, , , e] = clients as [string, string, string, string, string];
    const [ruleRow] = await db.insert(conditionalRules).values({
      tenantId: a, scope: 'tenant_user', ownerUserId: userId, name: 'old', priority: 100, active: false,
      conditions: { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'zzz' }, actions: [],
    }).returning();
    await post(a, 'CITY POWER & LIGHT 77', '99.00', await utilitiesOf(a), { ruleId: ruleRow!.id });
    await post(b, 'CITY POWER & LIGHT 77', '99.00', await utilitiesOf(b), { voided: true });
    await post(e, 'CITY POWER & LIGHT 77', '2.00', await utilitiesOf(e));
    // None of those count, so each client has two lines: under a minimum of three.
    expect((await service.analyse(userId, firmId, settings())).suggestions).toEqual([]);
    const two = (await service.analyse(userId, firmId, settings({ minLines: 2 }))).suggestions;
    expect(two).toHaveLength(1);
    expect(two[0]!.lineCount).toBe(10);

    // F codes City Power only to a sensitive account: never a client of the suggestion.
    const hidden = await addAccount(clients[5]!, 'Owner Utilities', { sensitive: true });
    for (let i = 0; i < 3; i++) await post(clients[5]!, CITY_POWER[0]!(i), '50.00', hidden);
    const again = (await service.analyse(userId, firmId, settings({ minLines: 2 }))).suggestions;
    expect(again[0]!.clients.map((x) => x.tenantId)).not.toContain(clients[5]);
  });

  it('a split, a transfer or a line to a hidden account counts against agreement', async () => {
    // A Global rule would fire on those lines too, so they are lines the suggestion would code differently.
    for (const t of clients.slice(0, 5)) await cityPowerAt(t);
    const [a, , c, d] = clients as [string, string, string, string];
    const hidden = await addAccount(a, 'Owner Utilities', { sensitive: true });
    await post(a, 'CITY POWER & LIGHT 77', '99.00', hidden);
    await post(c, 'CITY POWER & LIGHT 77', '99.00', await utilitiesOf(c), { split: await addAccount(c, 'Office Expense') });
    await post(d, 'CITY POWER & LIGHT 77', '99.00', await utilitiesOf(d), { txnType: 'transfer' });
    // 3 of 4 = 75% at A, C and D: under the default 80%, so two clients are left.
    expect((await service.analyse(userId, firmId, settings())).suggestions).toEqual([]);
    const at75 = (await service.analyse(userId, firmId, settings({ agreementPct: 75 }))).suggestions;
    expect(at75).toHaveLength(1);
    for (const t of [a, c, d]) {
      expect(at75[0]!.clients.find((x) => x.tenantId === t)).toMatchObject({ matchingLines: 4, agreeingLines: 3, agreementPct: 75 });
    }
  });

  it('counts a client only when one account has the agreement share', async () => {
    for (const t of clients.slice(0, 4)) await cityPowerAt(t);
    const e = clients[4]!;
    await cityPowerAt(e);
    const office = await addAccount(e, 'Office Expense');
    await post(e, 'CITY POWER & LIGHT 9', '40.00', office);
    await post(e, 'CITY POWER & LIGHT 10', '40.00', office); // 3 of 5 = 60%
    expect((await service.analyse(userId, firmId, settings())).suggestions).toEqual([]);
    const at60 = (await service.analyse(userId, firmId, settings({ agreementPct: 60 }))).suggestions;
    expect(at60[0]!.clients.find((x) => x.tenantId === e)).toMatchObject({ matchingLines: 5, agreeingLines: 3, agreementPct: 60 });
  });

  it('counts a client with its own rule for the payee without the lines minimum', async () => {
    for (const t of clients.slice(0, 4)) await cityPowerAt(t);
    const e = clients[4]!;
    await db.insert(conditionalRules).values({
      tenantId: e, scope: 'tenant_user', ownerUserId: userId, name: 'City Power', priority: 100, active: true,
      conditions: { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'CITY POWER' },
      actions: [{ type: 'set_account', accountId: await utilitiesOf(e) }],
    });
    const s = (await service.analyse(userId, firmId, settings())).suggestions;
    expect(s).toHaveLength(1);
    expect(s[0]!.clients.find((x) => x.tenantId === e)).toMatchObject({ hasRule: true, agreeingLines: 0 });
  });

  it('groups untagged accounts by name at the name-match bar', async () => {
    const names = ['Software Subscriptions', 'Software Subscription', 'Software subscriptions', 'Subscriptions - Software', 'Software Subscriptions Exp'];
    for (const [i, t] of clients.slice(0, 5).entries()) {
      const acct = await addAccount(t, names[i]!);
      for (let n = 0; n < 3; n++) await post(t, `ZOOMCAST VIDEO MONTHLY ${n}`, '29.99', acct);
    }
    const s = (await service.analyse(userId, firmId, settings())).suggestions;
    expect(s).toHaveLength(1);
    expect(s[0]!.accountKey.startsWith('name:expense:')).toBe(true);
    expect(s[0]!.tag).toBeNull();
    const byName = s[0]!.clients.filter((c) => c.matchedBy === 'name');
    expect(byName.length).toBe(4);
    for (const c of byName) expect(c.namePercent).toBeGreaterThanOrEqual(70);
    // At 100% only identical names group: three, under five clients.
    expect((await service.analyse(userId, firmId, settings({ nameMatchPct: 100 }))).suggestions).toEqual([]);
  });

  it('leaves out a payee a Global rule already catches', async () => {
    for (const t of clients.slice(0, 5)) await cityPowerAt(t);
    await db.insert(conditionalRules).values({
      tenantId: null, scope: 'global_firm', ownerFirmId: firmId, name: 'City Power', priority: 100, active: true,
      conditions: { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'CITY POWER' },
      actions: [{ type: 'set_account', accountId: await utilitiesOf(clients[0]!) }],
    });
    expect((await service.analyse(userId, firmId, settings())).suggestions).toEqual([]);
  });

  it('a dismissed suggestion stays hidden on the next run until dismissals are cleared', async () => {
    for (const t of clients.slice(0, 5)) await cityPowerAt(t);
    const [s] = (await service.analyse(userId, firmId, settings())).suggestions;
    await service.dismiss(firmId, { keyText: s!.keyText, accountKey: s!.accountKey }, userId);
    await service.dismiss(firmId, { keyText: s!.keyText, accountKey: s!.accountKey }, userId); // twice: one row
    const out = await service.analyse(userId, firmId, settings());
    expect(out.suggestions).toEqual([]);
    expect(out.dismissedCount).toBe(1);
    expect(await service.clearDismissals(firmId, userId)).toEqual({ restored: 1 });
    expect((await service.analyse(userId, firmId, settings())).suggestions).toHaveLength(1);
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, firmId), eq(auditLog.entityType, 'firm_rule_suggestion_dismissal')));
    expect(audits.map((x) => x.action).sort()).toEqual(['create', 'delete']);
  });

  it('reads lines imported and categorized through the bank feed', async () => {
    for (const t of clients.slice(0, 5)) {
      const csv = ['Date,Description,Amount', ...CITY_POWER.map((f, i) => `2026-11-0${i + 1},${f(2000 + i)},${130 + i}.25`)].join('\n');
      await bankFeedService.importFromCsv(t, connection.get(t)!, csv, { date: 0, description: 1, amount: 2 });
      const items = await db.select({ id: bankFeedItems.id }).from(bankFeedItems).where(eq(bankFeedItems.tenantId, t));
      expect(items).toHaveLength(3);
      const util = await utilitiesOf(t);
      for (const it of items) await bankFeedService.categorize(t, it.id, { accountId: util }, userId);
    }
    const [s] = (await service.analyse(userId, firmId, settings({ months: 36 }))).suggestions;
    expect(s).toMatchObject({ keyText: 'city power & light', clientCount: 5, lineCount: 15 });
  });

  it('reports clients where the condition fires but the coding differs', async () => {
    for (const t of clients.slice(0, 5)) await cityPowerAt(t);
    const office = await addAccount(clients[5]!, 'Office Expense');
    for (let i = 0; i < 3; i++) await post(clients[5]!, CITY_POWER[i]!(i), '60.00', office);
    const [s] = (await service.analyse(userId, firmId, settings())).suggestions;
    expect(s).toMatchObject({ keyText: 'city power & light', clientCount: 5, otherClients: 1, otherLines: 3 });
  });

  it('keeps the narrower key when a broader one only adds clients that code it differently', async () => {
    for (const t of clients.slice(0, 5)) await cityPowerAt(t);
    // A also pays CITY PARKING to Office Expense: "city" fires there at 60%, so A dissents on "city".
    const office = await addAccount(clients[0]!, 'Office Expense');
    await post(clients[0]!, 'CITY PARKING GARAGE 1', '12.00', office);
    await post(clients[0]!, 'CITY PARKING GARAGE 2', '12.00', office);
    // F codes CITY WATER to Utilities: "city" gains F.
    const fUtil = await utilitiesOf(clients[5]!);
    for (let i = 0; i < 3; i++) await post(clients[5]!, `CITY WATER DEPT ${i}`, '40.00', fUtil);
    const keys = (await service.analyse(userId, firmId, settings())).suggestions.map((x) => x.keyText);
    expect(keys).toEqual(['city power & light']);
  });

  it("matches a check by the payee read off it, and reads rows with no recorded bank line", async () => {
    for (const t of clients.slice(0, 5)) {
      const util = await utilitiesOf(t);
      await post(t, 'CHECK 3301', '80.00', util, { payee: 'Granite Water Co' });
      await post(t, 'CHECK 3302', '80.00', util, { payee: 'Granite Water Co' });
      await post(t, 'GRANITE WATER CO AUTOPAY', '80.00', util, { noBankLine: true });
    }
    const [s] = (await service.analyse(userId, firmId, settings())).suggestions;
    expect(s).toMatchObject({ keyText: 'granite water', clientCount: 5, lineCount: 15 });
  });

  it('a dismissed name group stays dismissed when the evidence changes', async () => {
    const names = ['Software Subscriptions', 'Software Subscription', 'Software subscriptions', 'Subscriptions - Software', 'Software Subscriptions Exp'];
    const accts: string[] = [];
    for (const [i, t] of clients.slice(0, 5).entries()) {
      accts.push(await addAccount(t, names[i]!));
      for (let n = 0; n < 3; n++) await post(t, `ZOOMCAST VIDEO MONTHLY ${n}`, '29.99', accts[i]!);
    }
    const [s] = (await service.analyse(userId, firmId, settings())).suggestions;
    await service.dismiss(firmId, { keyText: s!.keyText, accountKey: s!.accountKey }, userId);
    // More lines at the client with the odd name do not move the group's reference.
    for (let n = 0; n < 9; n++) await post(clients[4]!, `ZOOMCAST VIDEO MONTHLY ${n + 10}`, '29.99', accts[4]!);
    expect((await service.analyse(userId, firmId, settings())).suggestions).toEqual([]);
  });

  it('list pages the suggestions and says who may edit', async () => {
    for (const t of clients.slice(0, 5)) await cityPowerAt(t);
    const admin = await service.list(ctx('firm_admin'), { limit: 25, offset: 0 });
    expect(admin).toMatchObject({ canEdit: true, total: 1, settingsSaved: false, clientsAnalysed: 6 });
    const staff = await service.list(ctx('firm_staff'), { limit: 25, offset: 1 });
    expect(staff).toMatchObject({ canEdit: false, total: 1, suggestions: [] });
    // A firm the system administrator manages: its writes need a super admin.
    await db.update(firms).set({ superAdminManaged: true }).where(eq(firms.id, firmId));
    try {
      expect((await service.list(ctx('firm_admin'), { limit: 1, offset: 0 })).canEdit).toBe(false);
      expect((await service.list({ ...ctx('firm_admin'), isSuperAdmin: true }, { limit: 1, offset: 0 })).canEdit).toBe(true);
    } finally {
      await db.update(firms).set({ superAdminManaged: false }).where(eq(firms.id, firmId));
    }
  });
});

describe('suggestFromEvidence timing', () => {
  it('handles 50 clients with 3,000 lines each', async () => {
    const payees = Array.from({ length: 300 }, (_, i) => `VENDOR${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))} SUPPLY ${['WEB PMT', 'ACH', 'POS'][i % 3]}`);
    const evidence: service.ClientEvidence[] = Array.from({ length: 50 }, (_, c) => {
      const accountsMap = new Map<string, service.AccountInfo>();
      for (let a = 0; a < 20; a++) {
        accountsMap.set(`acct-${c}-${a}`, { id: `acct-${c}-${a}`, name: `Expense ${a}`, accountNumber: null, accountType: 'expense', systemTag: null, standardTag: a < 10 ? `tag${a}` : null });
      }
      const lines: service.EvidenceLine[] = Array.from({ length: 3_000 }, (_, i) => {
        const pi = (i * 13 + c) % payees.length;
        const p = payees[pi]!;
        const text = `${p} ${1000 + i}`;
        const ctx = contextFromFeedItem({ description: text, originalDescription: text, amount: '25.00', feedDate: '2026-11-01', bankConnectionAccountId: 'bank' });
        return { ctx, lower: text.toLowerCase(), keys: service.payeeKeys(text), accountId: `acct-${c}-${pi % 20}` };
      });
      return { tenantId: `t${c}`, tenantName: `Client ${c}`, lines, accounts: accountsMap, rules: [], truncated: false };
    });
    const t0 = performance.now();
    const out = await service.suggestFromEvidence(evidence, [], settings());
    const ms = performance.now() - t0;
    console.info(`suggestFromEvidence: 50 x 3,000 lines in ${ms.toFixed(0)} ms, ${out.length} suggestions`);
    expect(out.length).toBeGreaterThan(100); // the grouping path runs, not only the key scan
    expect(ms).toBeLessThan(20_000);
  });
});
