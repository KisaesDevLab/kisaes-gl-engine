// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Suggested Global rules (owner Q&A 2026-12-03/04): how the firm's clients
 * code the same bank payee, so a firm admin can turn a common coding into a
 * Global rule. Run on demand from Firm -> Rules; nothing is stored but the
 * firm's thresholds and its dismissals.
 *
 * Evidence, per client the caller works (firmClientScope) with banking read
 * and Global rules (RULES_TIERED_V1) on:
 *   - posted bank-feed lines in the window: categorized by a person (no rule
 *     suggestion), the entry neither voided nor changed since, one coded line
 *     (no splits), not a transfer and not to a bank or card account, not to a
 *     sensitive account or its sub-accounts, at least the minimum amount;
 *   - the client's own active Mine/Firm rules with a descriptor condition and
 *     a set_account action (such a client counts without the lines minimum).
 *
 * Payee key: from each line's raw bank text (what the rules test), leading
 * filler words dropped ("ACH DEBIT"), then the 1-3 word prefixes up to the
 * first word with a digit. A key is proposed as `descriptor contains <key>`,
 * and a client's lines count only where that condition fires through the
 * rule engine's own evaluator (evaluateCondition on contextFromFeedItem), so a
 * suggestion never relies on text the rule would not match.
 *
 * Same account across clients: a shared system or standard tag of the same
 * type first; otherwise an untagged account whose name scores at least the
 * name-match bar against the group's reference name (same type; one reference
 * per group, so matches never chain).
 *
 * A suggestion the firm's Global rules already catch is left out: a Global
 * rule whose descriptor text overlaps the key, or whose conditions fire on at
 * least half of the suggestion's lines.
 */

import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  GLOBAL_RULE_SUGGESTION_DEFAULTS,
  type ConditionAST,
  type ConditionalRuleContext,
  type GlobalRuleSuggestion,
  type GlobalRuleSuggestionClient,
  type GlobalRuleSuggestionDismissInput,
  type GlobalRuleSuggestionSettings,
  type GlobalRuleSuggestionsQuery,
  type GlobalRuleSuggestionsResponse,
} from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, conditionalRules, firmRuleSuggestionDismissals, firmRuleSuggestionSettings, firms } from '../db/schema/index.js';
import { auditLog } from '../middleware/audit.js';
import { matchScore, normalizeMatchText } from '../utils/fuzzy-match.js';
import { contextFromFeedItem, evaluateCondition } from './conditional-rules-engine.service.js';
import { assertBankingAccess } from './client-rules-overview.service.js';
import { firmClientScope } from './global-rule-match.service.js';
import * as featureFlagsService from './feature-flags.service.js';
import { sensitiveAccountIds } from './visibility.js';
import { BANK_DETAIL_TYPES } from './bank-account-types.js';

/** Posted lines read per client (newest first). */
export const SCAN_LIMIT = 3_000;
const CONCURRENCY = 4;
const MAX_KEY_WORDS = 3;
/** A key is stored on a dismissal (key_text varchar(100)); a longer one is never proposed. */
export const MAX_KEY_LENGTH = 100;

/** Words a bank adds around the payee: dropped from the front, and a key never ends on one. */
const FILLER = new Set([
  'ach', 'debit', 'credit', 'pos', 'purchase', 'online', 'pmt', 'payment', 'web', 'card', 'recurring',
  'checkcard', 'dbt', 'withdrawal', 'deposit', 'autopay', 'transfer', 'xfer', 'check', 'chk', 'ck',
  'ppd', 'ccd', 'id', 'ref', 'visa', 'mc', 'electronic', 'preauthorized', 'bill', 'pay', 'paid', 'to',
  'from', 'the', 'and', 'of', 'at', 'in', 'on', 'for', 'www', 'com', 'inc', 'llc', 'co', 'corp', 'ltd',
]);

// ─── Settings ─────────────────────────────────────────────────

export async function getSettings(firmId: string): Promise<{ settings: GlobalRuleSuggestionSettings; saved: boolean }> {
  const [row] = await db.select().from(firmRuleSuggestionSettings).where(eq(firmRuleSuggestionSettings.firmId, firmId)).limit(1);
  if (!row) return { settings: { ...GLOBAL_RULE_SUGGESTION_DEFAULTS }, saved: false };
  return {
    saved: true,
    settings: {
      minClients: row.minClients,
      months: row.months,
      minLines: row.minLines,
      agreementPct: row.agreementPct,
      nameMatchPct: row.nameMatchPct,
      minAmount: Number(row.minAmount).toFixed(2),
    },
  };
}

export async function saveSettings(firmId: string, input: GlobalRuleSuggestionSettings, userId: string): Promise<GlobalRuleSuggestionSettings> {
  const before = await getSettings(firmId);
  const values = { ...input, updatedBy: userId, updatedAt: new Date() };
  await db.insert(firmRuleSuggestionSettings).values({ firmId, ...values })
    .onConflictDoUpdate({ target: firmRuleSuggestionSettings.firmId, set: values });
  const after = await getSettings(firmId);
  await auditLog(firmId, 'update', 'firm_rule_suggestion_settings', firmId,
    before.saved ? before.settings : null, after.settings, userId);
  return after.settings;
}

// ─── Dismissals ───────────────────────────────────────────────

export async function dismiss(firmId: string, input: GlobalRuleSuggestionDismissInput, userId: string): Promise<{ dismissed: true }> {
  const [row] = await db.insert(firmRuleSuggestionDismissals)
    .values({ firmId, keyText: input.keyText, accountKey: input.accountKey, dismissedBy: userId })
    .onConflictDoNothing()
    .returning({ id: firmRuleSuggestionDismissals.id });
  if (row) {
    await auditLog(firmId, 'create', 'firm_rule_suggestion_dismissal', row.id, null,
      { keyText: input.keyText, accountKey: input.accountKey }, userId);
  }
  return { dismissed: true };
}

/** Show every dismissed suggestion again. */
export async function clearDismissals(firmId: string, userId: string): Promise<{ restored: number }> {
  const rows = await db.delete(firmRuleSuggestionDismissals)
    .where(eq(firmRuleSuggestionDismissals.firmId, firmId))
    .returning({ id: firmRuleSuggestionDismissals.id });
  if (rows.length) {
    await auditLog(firmId, 'delete', 'firm_rule_suggestion_dismissal', firmId, { count: rows.length }, null, userId);
  }
  return { restored: rows.length };
}

// ─── Payee keys ───────────────────────────────────────────────

/**
 * The 1-3 word prefixes of the payee in a raw bank text, shortest first. Each
 * is a literal piece of the lower-cased text, since the evaluator's
 * `contains` is a plain lower-case substring test. Filler words are dropped
 * from the front; the payee ends at the first word with a digit, '#' or '*'.
 * A one-word key needs 4 characters; a key never ends on a filler word.
 */
export function payeeKeys(raw: string): string[] {
  const words = raw.toLowerCase().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length) {
    const norm = normalizeMatchText(words[i]!);
    if (norm && !FILLER.has(norm)) break;
    i++;
  }
  const out: string[] = [];
  const kept: string[] = [];
  let counted = 0;
  for (; i < words.length && counted < MAX_KEY_WORDS; i++) {
    const w = words[i]!;
    if (/[\d#*]/.test(w)) break;
    kept.push(w);
    const norm = normalizeMatchText(w);
    if (!norm) continue; // "&", "-": kept inside a key, never at its end
    counted++;
    if (FILLER.has(norm)) continue;
    if (counted === 1 && norm.length < 4) continue;
    const key = kept.join(' ').replace(/[^\p{L}\p{N}]+$/u, '');
    if (key && key.length <= MAX_KEY_LENGTH) out.push(key);
  }
  return out;
}

/** A rule's descriptor text and a payee key name the same payee. */
function textOverlapsKey(value: string, key: string): boolean {
  const v = value.trim().toLowerCase();
  if (v.length < 3) return false;
  return v.includes(key) || key.includes(v);
}

/** Descriptor texts a rule tests with contains / equals / starts_with. */
function descriptorTexts(cond: unknown, depth = 0): string[] {
  if (!cond || typeof cond !== 'object' || depth > 10) return [];
  const c = cond as { type?: unknown; field?: unknown; operator?: unknown; value?: unknown; children?: unknown };
  if (c.type === 'leaf') {
    return c.field === 'descriptor' && typeof c.value === 'string'
      && (c.operator === 'contains' || c.operator === 'equals' || c.operator === 'starts_with')
      ? [c.value] : [];
  }
  if (c.type === 'group' && Array.isArray(c.children)) return c.children.flatMap((ch) => descriptorTexts(ch, depth + 1));
  return [];
}

/** The account of a rule's flat set_account action (branching actions are not read). */
function setAccountOf(actions: unknown): string | null {
  if (!Array.isArray(actions)) return null;
  for (const a of actions) {
    if (a && typeof a === 'object' && (a as { type?: unknown }).type === 'set_account') {
      const id = (a as { accountId?: unknown }).accountId;
      if (typeof id === 'string') return id;
    }
  }
  return null;
}

function fires(cond: ConditionAST, ctx: ConditionalRuleContext): boolean {
  try { return evaluateCondition(cond, ctx); } catch { return false; }
}

// ─── Evidence ─────────────────────────────────────────────────

export interface AccountInfo {
  id: string;
  name: string;
  accountNumber: string | null;
  accountType: string;
  systemTag: string | null;
  standardTag: string | null;
}

export interface EvidenceLine {
  ctx: ConditionalRuleContext;
  /** The descriptor, lower-cased once: `contains` is a lower-case substring test, so this prefilters exactly. */
  lower: string;
  keys: string[];
  /** The single account a person coded it to; null when coded where a suggestion can't follow (transfer, split, bank or card, hidden or inactive). */
  accountId: string | null;
}

export interface ClientEvidence {
  tenantId: string;
  tenantName: string;
  lines: EvidenceLine[];
  accounts: Map<string, AccountInfo>;
  rules: Array<{ texts: string[]; accountId: string }>;
  truncated: boolean;
}

/** The firm's clients this user works, with banking read and Global rules on. */
async function analysableClients(userId: string, firmId: string): Promise<Array<{ tenantId: string; tenantName: string }>> {
  const rows = await db.execute(sql`SELECT DISTINCT t.id AS tenant_id, t.name AS tenant_name ${firmClientScope(userId, firmId)} ORDER BY t.name, t.id`);
  const all = (rows.rows as Array<{ tenant_id: string; tenant_name: string }>).map((r) => ({ tenantId: r.tenant_id, tenantName: r.tenant_name }));
  const ok = await Promise.all(all.map(async (c) => {
    try {
      await assertBankingAccess(userId, c.tenantId, 'read');
      return await featureFlagsService.isEnabled(c.tenantId, 'RULES_TIERED_V1');
    } catch {
      return false;
    }
  }));
  return all.filter((_, i) => ok[i]);
}

async function loadEvidence(tenantId: string, tenantName: string, settings: GlobalRuleSuggestionSettings): Promise<ClientEvidence> {
  const hidden = new Set(await sensitiveAccountIds(tenantId));
  const bankTypes = sql.join(BANK_DETAIL_TYPES.map((t) => sql`${t}`), sql`, `);
  const [lineRows, accountRows, ruleRows] = await Promise.all([
    // Every line a person categorized in the window. A line coded where a
    // suggestion can't follow (a transfer, a split, the bank or card account
    // itself, a hidden or inactive account) has no coded account: it still
    // counts against agreement, since a Global rule would fire on it too.
    db.execute(sql`
      SELECT f.description, f.original_description, f.payee_name_on_check, f.amount::text AS amount,
             f.feed_date::text AS feed_date, bc.account_id AS bank_account_id,
             CASE WHEN tx.txn_type <> 'transfer' AND cl.n = 1
                   AND NOT (a.account_type = 'asset' AND COALESCE(a.detail_type, '') IN (${bankTypes}))
                   AND COALESCE(a.detail_type, '') <> 'credit_card'
                  THEN cl.account_id END AS coded_account_id
      FROM bank_feed_items f
      JOIN bank_connections bc ON bc.id = f.bank_connection_id AND bc.tenant_id = ${tenantId}
      JOIN transactions tx ON tx.id = f.matched_transaction_id AND tx.tenant_id = ${tenantId}
      -- The coded line(s): the entry's lines that are not the bank account's.
      LEFT JOIN LATERAL (
        SELECT (array_agg(jl.account_id))[1] AS account_id, count(*) AS n
        FROM journal_lines jl
        WHERE jl.transaction_id = tx.id AND jl.tenant_id = ${tenantId}
          AND jl.account_id <> bc.account_id AND jl.is_void_reversal = false
      ) cl ON true
      LEFT JOIN accounts a ON a.id = cl.account_id AND a.tenant_id = ${tenantId}
      WHERE f.tenant_id = ${tenantId}
        AND f.status = 'categorized'
        AND f.suggested_rule_id IS NULL
        AND f.entry_voided_at IS NULL
        AND f.entry_changed_at IS NULL
        AND tx.status <> 'void'
        AND f.feed_date >= (current_date - make_interval(months => ${settings.months}))::date
        AND abs(f.amount) >= ${settings.minAmount}::numeric
      ORDER BY f.feed_date DESC, f.id
      LIMIT ${SCAN_LIMIT + 1}`),
    db.select({
      id: accounts.id, name: accounts.name, accountNumber: accounts.accountNumber, accountType: accounts.accountType,
      systemTag: accounts.systemTag, standardTag: accounts.standardTag,
    }).from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.isActive, true))),
    db.select({ conditions: conditionalRules.conditions, actions: conditionalRules.actions })
      .from(conditionalRules)
      .where(and(
        eq(conditionalRules.tenantId, tenantId),
        eq(conditionalRules.active, true),
        inArray(conditionalRules.scope, ['tenant_user', 'tenant_firm']),
      )),
  ]);

  const accountMap = new Map<string, AccountInfo>();
  for (const a of accountRows) if (!hidden.has(a.id)) accountMap.set(a.id, a);

  const raw = lineRows.rows as Array<{
    description: string | null; original_description: string | null; payee_name_on_check: string | null;
    amount: string; feed_date: string;
    bank_account_id: string; coded_account_id: string | null;
  }>;
  const truncated = raw.length > SCAN_LIMIT;
  const lines: EvidenceLine[] = [];
  for (const r of raw.slice(0, SCAN_LIMIT)) {
    // As the feed pipeline builds it: a check's payee (read off the image) is part of the descriptor.
    const ctx = contextFromFeedItem({
      description: r.description, originalDescription: r.original_description, amount: r.amount,
      feedDate: r.feed_date, bankConnectionAccountId: r.bank_account_id, payeeNameOnCheck: r.payee_name_on_check,
    });
    const lower = String(ctx.descriptor ?? '').toLowerCase();
    const keys = [...new Set([...payeeKeys(lower), ...(r.payee_name_on_check ? payeeKeys(r.payee_name_on_check) : [])])];
    // Sensitive or inactive: coded elsewhere, as far as a suggestion goes.
    const accountId = r.coded_account_id && accountMap.has(r.coded_account_id) ? r.coded_account_id : null;
    lines.push({ ctx, lower, keys, accountId });
  }

  const rules: ClientEvidence['rules'] = [];
  for (const r of ruleRows) {
    const accountId = setAccountOf(r.actions);
    const texts = descriptorTexts(r.conditions);
    if (accountId && accountMap.has(accountId) && texts.length) rules.push({ texts, accountId });
  }
  return { tenantId, tenantName, lines, accounts: accountMap, rules, truncated };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

// ─── Analysis ─────────────────────────────────────────────────

export interface Entry {
  client: ClientEvidence;
  account: AccountInfo;
  matching: EvidenceLine[];
  agreeing: number;
  candidateLines: number;
  hasRule: boolean;
}

interface Group {
  accountType: string;
  tag: { kind: 'system' | 'standard'; key: string } | null;
  referenceName: string;
  accountKey: string;
  members: Array<{ entry: Entry; matchedBy: GlobalRuleSuggestionClient['matchedBy']; namePercent: number | null }>;
}

function tagOf(a: AccountInfo): Group['tag'] {
  if (a.systemTag) return { kind: 'system', key: a.systemTag };
  if (a.standardTag) return { kind: 'standard', key: a.standardTag };
  return null;
}

/** One client's coding for a key, or null when it doesn't qualify. */
function entryFor(client: ClientEvidence, key: string, settings: GlobalRuleSuggestionSettings): Entry | null {
  const cond: ConditionAST = { type: 'leaf', field: 'descriptor', operator: 'contains', value: key };
  const matching = client.lines.filter((l) => l.lower.includes(key) && fires(cond, l.ctx));
  const counts = new Map<string, number>();
  // A line with no coded account never agrees, but stays in matching.length.
  for (const l of matching) if (l.accountId) counts.set(l.accountId, (counts.get(l.accountId) ?? 0) + 1);
  let top: string | null = null;
  for (const [id, n] of counts) {
    if (top === null || n > counts.get(top)! || (n === counts.get(top)! && id < top)) top = id;
  }
  const ruleAccounts = new Set(client.rules.filter((r) => r.texts.some((t) => textOverlapsKey(t, key))).map((r) => r.accountId));
  const candidateLines = client.lines.filter((l) => l.keys.includes(key)).length;

  if (top !== null) {
    const agreeing = counts.get(top)!;
    if (agreeing >= settings.minLines && agreeing * 100 >= settings.agreementPct * matching.length) {
      return { client, account: client.accounts.get(top)!, matching, agreeing, candidateLines, hasRule: ruleAccounts.has(top) };
    }
  }
  // A client with its own rule for this payee counts without the lines minimum.
  const ruleAccount = [...ruleAccounts].sort()[0];
  if (ruleAccount) {
    return { client, account: client.accounts.get(ruleAccount)!, matching, agreeing: counts.get(ruleAccount) ?? 0, candidateLines, hasRule: true };
  }
  return null;
}

function groupEntries(entries: Entry[], nameMatchPct: number): Group[] {
  const groups: Group[] = [];
  // A group's reference must not depend on evidence counts, or its accountKey
  // (and a dismissal of it) would shift between runs: tagged accounts first,
  // then untagged names by how many clients use that name, then alphabetically.
  const nameCount = new Map<string, number>();
  for (const e of entries) {
    const n = normalizeMatchText(e.account.name);
    nameCount.set(n, (nameCount.get(n) ?? 0) + 1);
  }
  const ordered = [...entries].sort((a, b) => {
    const ta = tagOf(a.account); const tb = tagOf(b.account);
    if (!!ta !== !!tb) return ta ? -1 : 1;
    const na = normalizeMatchText(a.account.name); const nb = normalizeMatchText(b.account.name);
    return (nameCount.get(nb)! - nameCount.get(na)!) || na.localeCompare(nb)
      || a.client.tenantName.localeCompare(b.client.tenantName) || a.client.tenantId.localeCompare(b.client.tenantId);
  });
  for (const entry of ordered) {
    const a = entry.account;
    const tag = tagOf(a);
    if (tag) {
      const g = groups.find((x) => x.tag && x.accountType === a.accountType && x.tag.kind === tag.kind && x.tag.key === tag.key);
      if (g) { g.members.push({ entry, matchedBy: 'tag', namePercent: null }); continue; }
      groups.push({
        accountType: a.accountType, tag, referenceName: a.name,
        accountKey: `tag:${a.accountType}:${tag.kind}:${tag.key}`,
        members: [{ entry, matchedBy: 'reference', namePercent: null }],
      });
      continue;
    }
    let best: { g: Group; score: number } | null = null;
    for (const g of groups) {
      if (g.accountType !== a.accountType) continue;
      const score = matchScore(g.referenceName, a.name);
      if (score * 100 >= nameMatchPct && (!best || score > best.score)) best = { g, score };
    }
    if (best) {
      best.g.members.push({ entry, matchedBy: 'name', namePercent: Math.round(best.score * 100) });
      continue;
    }
    groups.push({
      accountType: a.accountType, tag: null, referenceName: a.name,
      accountKey: `name:${a.accountType}:${normalizeMatchText(a.name)}`.slice(0, 200),
      members: [{ entry, matchedBy: 'reference', namePercent: null }],
    });
  }
  return groups;
}

function toSuggestion(key: string, g: Group, other: { clients: number; lines: number }): GlobalRuleSuggestion {
  const clients: GlobalRuleSuggestionClient[] = g.members.map(({ entry, matchedBy, namePercent }) => ({
    tenantId: entry.client.tenantId,
    tenantName: entry.client.tenantName,
    accountId: entry.account.id,
    accountName: entry.account.name,
    accountNumber: entry.account.accountNumber,
    matchedBy,
    namePercent,
    matchingLines: entry.matching.length,
    agreeingLines: entry.agreeing,
    agreementPct: entry.matching.length ? Math.round((entry.agreeing * 100) / entry.matching.length) : 0,
    candidateLines: entry.candidateLines,
    hasRule: entry.hasRule,
  })).sort((a, b) => a.tenantName.localeCompare(b.tenantName) || a.tenantId.localeCompare(b.tenantId));
  return {
    id: `${key}|${g.accountKey}`,
    keyText: key,
    condition: { type: 'leaf', field: 'descriptor', operator: 'contains', value: key },
    accountKey: g.accountKey,
    accountType: g.accountType,
    tag: g.tag,
    referenceName: g.referenceName,
    clientCount: clients.length,
    lineCount: clients.reduce((n, c) => n + c.agreeingLines, 0),
    otherClients: other.clients,
    otherLines: other.lines,
    clients,
  };
}

export interface GlobalRuleForAnalysis { cond: ConditionAST; texts: string[] }

/** Keys tested between yields to the event loop, so a large firm's analysis doesn't stall other requests. */
const KEYS_PER_YIELD = 20;

/**
 * Every suggestion from loaded evidence (unpaged, dismissed ones included).
 * Reads nothing; exported for tests and timing (about 5 s for 50 clients of
 * 3,000 lines each with 300 payees shared by every client, yielding
 * throughout).
 */
export async function suggestFromEvidence(
  evidence: ClientEvidence[],
  globals: GlobalRuleForAnalysis[],
  settings: GlobalRuleSuggestionSettings,
): Promise<GlobalRuleSuggestion[]> {
  // Keys seen at enough clients (in their own lines or rules) to be worth testing.
  const keyClients = new Map<string, Set<string>>();
  for (const c of evidence) {
    const keys = new Set<string>();
    for (const l of c.lines) for (const k of l.keys) keys.add(k);
    for (const r of c.rules) for (const t of r.texts) for (const k of payeeKeys(t)) keys.add(k);
    for (const k of keys) {
      let s = keyClients.get(k);
      if (!s) keyClients.set(k, (s = new Set()));
      s.add(c.tenantId);
    }
  }

  const found: GlobalRuleSuggestion[] = [];
  let tested = 0;
  for (const [key, seenAt] of keyClients) {
    if (seenAt.size < settings.minClients) continue;
    if (++tested % KEYS_PER_YIELD === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    if (globals.some((g) => g.texts.some((t) => textOverlapsKey(t, key)))) continue;
    const cond: ConditionAST = { type: 'leaf', field: 'descriptor', operator: 'contains', value: key };
    const entries: Entry[] = [];
    // Clients where the condition fires on posted lines, with how many.
    const firing = new Map<string, number>();
    for (const c of evidence) {
      const e = entryFor(c, key, settings);
      if (e) entries.push(e);
      const n = e ? e.matching.length : c.lines.filter((l) => l.lower.includes(key) && fires(cond, l.ctx)).length;
      if (n > 0) firing.set(c.tenantId, n);
    }
    if (entries.length < settings.minClients) continue;
    for (const g of groupEntries(entries, settings.nameMatchPct)) {
      if (g.members.length < settings.minClients) continue;
      const lines = g.members.flatMap((m) => m.entry.matching);
      const caught = lines.filter((l) => globals.some((gr) => fires(gr.cond, l.ctx))).length;
      if (lines.length && caught * 2 >= lines.length) continue;
      const inGroup = new Set(g.members.map((m) => m.entry.client.tenantId));
      let otherClients = 0; let otherLines = 0;
      for (const [tid, n] of firing) if (!inGroup.has(tid)) { otherClients++; otherLines += n; }
      found.push(toSuggestion(key, g, { clients: otherClients, lines: otherLines }));
    }
  }

  // The same account under a key and a longer key (the same payee, more
  // narrowly): keep the longer one, unless the shorter one adds clients
  // without adding clients that code it differently.
  const drop = new Set<GlobalRuleSuggestion>();
  for (const short of found) {
    for (const long of found) {
      if (short === long || short.accountKey !== long.accountKey || !long.keyText.startsWith(`${short.keyText} `)) continue;
      if (short.clientCount > long.clientCount && short.otherClients <= long.otherClients) drop.add(long);
      else drop.add(short);
    }
  }
  return found.filter((s) => !drop.has(s))
    .sort((a, b) => b.clientCount - a.clientCount || b.lineCount - a.lineCount || a.keyText.localeCompare(b.keyText) || a.accountKey.localeCompare(b.accountKey));
}

/** Load the firm's evidence and compute its suggestions, dismissed ones left out. */
export async function analyse(userId: string, firmId: string, settings: GlobalRuleSuggestionSettings): Promise<{
  suggestions: GlobalRuleSuggestion[]; clientsAnalysed: number; truncated: boolean; dismissedCount: number;
}> {
  const clients = await analysableClients(userId, firmId);
  const evidence = await mapLimit(clients, CONCURRENCY, (c) => loadEvidence(c.tenantId, c.tenantName, settings));
  const [globalRows, dismissedRows] = await Promise.all([
    db.select({ conditions: conditionalRules.conditions })
      .from(conditionalRules)
      .where(and(eq(conditionalRules.ownerFirmId, firmId), eq(conditionalRules.scope, 'global_firm'), eq(conditionalRules.active, true))),
    db.select({ keyText: firmRuleSuggestionDismissals.keyText, accountKey: firmRuleSuggestionDismissals.accountKey })
      .from(firmRuleSuggestionDismissals)
      .where(eq(firmRuleSuggestionDismissals.firmId, firmId)),
  ]);
  const globals = globalRows.map((r) => ({ cond: r.conditions as ConditionAST, texts: descriptorTexts(r.conditions) }));
  const dismissed = new Set(dismissedRows.map((d) => `${d.keyText}|${d.accountKey}`));
  // Dismissals apply after the key merge, so hiding one doesn't bring back its shorter key.
  const all = await suggestFromEvidence(evidence, globals, settings);
  const suggestions = all.filter((s) => !dismissed.has(s.id));
  return {
    suggestions,
    clientsAnalysed: evidence.length,
    truncated: evidence.some((e) => e.truncated),
    dismissedCount: all.length - suggestions.length,
  };
}

export async function list(
  ctx: { userId: string; firmId: string; firmRole: string | null; isSuperAdmin?: boolean },
  query: GlobalRuleSuggestionsQuery,
): Promise<GlobalRuleSuggestionsResponse> {
  const { settings, saved } = await getSettings(ctx.firmId);
  // The same test as requireFirmAdmin, which guards the writes: on a firm the
  // system administrator manages, only a super admin may change them.
  let canEdit = ctx.firmRole === 'firm_admin';
  if (canEdit && !ctx.isSuperAdmin) {
    const [firm] = await db.select({ managed: firms.superAdminManaged }).from(firms).where(eq(firms.id, ctx.firmId)).limit(1);
    canEdit = !firm?.managed;
  }
  const out = await analyse(ctx.userId, ctx.firmId, settings);
  return {
    settings,
    settingsSaved: saved,
    canEdit,
    clientsAnalysed: out.clientsAnalysed,
    truncated: out.truncated,
    dismissedCount: out.dismissedCount,
    suggestions: out.suggestions.slice(query.offset, query.offset + query.limit),
    total: out.suggestions.length,
    limit: query.limit,
    offset: query.offset,
  };
}
