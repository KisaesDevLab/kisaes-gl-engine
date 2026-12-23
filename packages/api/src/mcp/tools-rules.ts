// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Bank rules (Practice > Rules), over MCP. Mirrors conditional-rules.routes.ts
// (CONDITIONAL_RULES_V1, practice access, 'banking': view for GET, full
// otherwise) and, for one client, client-rules-overview.routes.ts (a person's
// own sign-in, staff, 'banking', no flag).
//
// - Global (firm-wide) rules are read only here (owner decision): nothing in
//   this file creates, changes, promotes or demotes one. Their targets are
//   accounts of the client they were written on, so those ids are not shown.
// - A rule stamped with a sibling company is treated as not found. The rule
//   engine itself does not look at that stamp: a rule is tried on the bank
//   lines of every company in the client file, and the previews say so.

import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import {
  CONDITION_FIELDS, CONDITION_FIELDS_DEFERRED, FIELD_OPERATOR_MAP, actionsFieldSchema, conditionAstSchema, createConditionalRuleSchema,
  updateConditionalRuleSchema, type ActionsField, type ConditionAST, type ConditionalRule,
} from '@kis-books/shared';
import { db } from '../db/index.js';
import { accounts, bankConnections, bankFeedItems, contacts, tags } from '../db/schema/index.js';
import { auditLog } from '../middleware/audit.js';
import * as overview from '../services/client-rules-overview.service.js';
import * as rules from '../services/conditional-rules.service.js';
import * as rulesApply from '../services/conditional-rules-apply.service.js';
import { assertAccountsInScope } from '../services/ledger.service.js';
import { assertContactsInScope } from '../services/line-contacts.service.js';
import { assertCanAuthorScope, resolveRuleFirmContext } from '../services/rule-authoring.service.js';
import { detectSuggestions } from '../services/rule-suggestions.service.js';
import * as sandbox from '../services/rule-test-sandbox.service.js';
import {
  McpToolError, id, jsonArray, optBool, optDate, optId, optInt, optText, practiceTool, practiceTwoStepTool, type ToolContext,
} from './registry.js';
import { ruleLabels } from './rule-names.js';
import { flow } from './tools-uncategorized.js';
import { untrusted } from './untrusted.js';

const RULES = { resource: 'banking', flags: ['CONDITIONAL_RULES_V1'] } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const firmContext = (ctx: ToolContext) => resolveRuleFirmContext(ctx.tenantId, ctx.userId, ctx.isSuperAdmin);

/** Every uuid anywhere in a rule body. */
function uuidsIn(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    if (UUID.test(value)) out.add(value.toLowerCase());
  } else if (Array.isArray(value)) value.forEach((v) => uuidsIn(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => uuidsIn(v, out));
  return out;
}

/** Names of accounts, contacts and tags this company may see. */
async function visibleNames(ctx: ToolContext, ids: Iterable<string>): Promise<Record<string, string>> {
  const list = [...ids];
  if (list.length === 0) return {};
  const [a, c, t] = await Promise.all([
    db.select({ id: accounts.id, name: accounts.name }).from(accounts).where(and(
      eq(accounts.tenantId, ctx.tenantId), inArray(accounts.id, list), or(isNull(accounts.companyId), eq(accounts.companyId, ctx.companyId)))),
    db.select({ id: contacts.id, name: contacts.displayName }).from(contacts).where(and(
      eq(contacts.tenantId, ctx.tenantId), inArray(contacts.id, list), or(isNull(contacts.companyId), eq(contacts.companyId, ctx.companyId)))),
    db.select({ id: tags.id, name: tags.name }).from(tags).where(and(
      eq(tags.tenantId, ctx.tenantId), inArray(tags.id, list), or(isNull(tags.companyId), eq(tags.companyId, ctx.companyId)))),
  ]);
  return Object.fromEntries([...a, ...c, ...t].map((r) => [r.id, r.name]));
}

/** The same JSON with every id that is not in `names` taken out. */
function withoutUnknownIds(value: unknown, names: Record<string, string>): unknown {
  if (typeof value === 'string') return UUID.test(value) && !names[value.toLowerCase()] ? '(not in this company)' : value;
  if (Array.isArray(value)) return value.map((v) => withoutUnknownIds(v, names));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutUnknownIds(v, names)]));
  return value;
}

const LEVEL = { tenant_user: 'client', tenant_firm: 'client_firm', global_firm: 'global' } as const;
/** RULES_TIERED_V1 off: the list route shows only the first tier. */
const levelOf = (r: ConditionalRule) => LEVEL[r.scope];

async function showBody(ctx: ToolContext, body: { conditions: unknown; actions: unknown }) {
  const names = await visibleNames(ctx, uuidsIn(body));
  return { conditions: withoutUnknownIds(body.conditions, names), actions: withoutUnknownIds(body.actions, names), names };
}

const showHead = (r: ConditionalRule) => ({
  rule_id: r.id, name: untrusted(r.name, 'rule name'), level: levelOf(r), priority: r.priority, active: r.active, continue_after_match: r.continueAfterMatch,
});

const visible = (ctx: ToolContext) => (r: ConditionalRule) => !r.companyId || r.companyId === ctx.companyId;

/** A rule the caller may see; a sibling company's is not found. */
async function ruleOf(ctx: ToolContext, ruleId: string): Promise<ConditionalRule> {
  const firm = await firmContext(ctx);
  const rule = await rules.getById(ctx.tenantId, ruleId, { firmId: firm.firmId });
  if (!visible(ctx)(rule)) throw new McpToolError('NOT_FOUND', 'Conditional rule not found');
  return rule;
}

// GET /practice/conditional-rules, /{id}, /{id}/audit and /suggestions.
practiceTool('list_bank_rules', {
  title: 'List bank rules',
  description: 'Lists the bank rules of this client in the order they are tried, with how often each was used. level "client" and "client_firm" belong '
    + 'to this client; "global" rules are the firm\'s for all clients and can only be read here. Pass rule_id for one rule with its conditions, '
    + 'actions and latest uses. include_suggestions adds rules the app proposes from past choices, only in a client file with one company. Reads only.',
  input: {
    rule_id: optId('One rule, in full'),
    active_only: optBool('true to leave out switched-off rules'),
    include_suggestions: optBool('true to add proposed rules'),
    limit: optInt('How many (default 100)', 200), offset: optInt('Skip this many', 10_000),
  },
  mode: 'read', ...RULES,
  handler: async (p, ctx) => {
    const stats = new Map((await rules.statsForTenant(ctx.tenantId)).map((s) => [s.ruleId, s]));
    // The counters cover the whole client file, so they are left out when that is more than this company.
    const usage = (ruleId: string) => {
      const s = ctx.readCompanyId ? undefined : stats.get(ruleId);
      return s ? { times_used: s.firesTotal, last_30_days: s.fires30d, changed_afterwards: s.overrides, last_used_at: s.lastFiredAt } : null;
    };
    if (p.rule_id) {
      const rule = await ruleOf(ctx, p.rule_id);
      const { rows } = await rules.listAudit(ctx.tenantId, rule.id, { limit: 20 });
      const itemIds = rows.flatMap((r) => r.bankFeedItemId ?? []);
      const items = itemIds.length ? await db.select({ item: bankFeedItems, connectionCompany: bankConnections.companyId }).from(bankFeedItems)
        .leftJoin(bankConnections, eq(bankConnections.id, bankFeedItems.bankConnectionId))
        .where(and(eq(bankFeedItems.tenantId, ctx.tenantId), inArray(bankFeedItems.id, itemIds))) : [];
      const own = new Map(items.filter((i) => [null, ctx.companyId].includes(i.item.companyId ?? i.connectionCompany)).map((i) => [i.item.id, i.item]));
      return {
        ...showHead(rule), ...await showBody(ctx, rule), usage: usage(rule.id),
        latest_uses: rows.flatMap((r) => {
          const item = r.bankFeedItemId ? own.get(r.bankFeedItemId) : undefined;
          return item ? [{
            used_at: r.matchedAt, feed_item_id: item.id, date: item.feedDate, description: untrusted(item.description, 'bank line'), ...flow(item.amount),
            changed_afterwards: r.wasOverridden,
          }] : [];
        }),
      };
    }
    const firm = await firmContext(ctx);
    const all = (await rules.listForTenant(ctx.tenantId, { scope: firm.tieredEnabled ? undefined : 'tenant_user', firmId: firm.firmId }))
      .filter(visible(ctx)).filter((r) => !p.active_only || r.active);
    const offset = p.offset ?? 0;
    const page = all.slice(offset, offset + (p.limit ?? 100));
    let suggestions: unknown[] | undefined;
    // What the app learned from past choices does not say in which company they were made.
    if (p.include_suggestions && !ctx.readCompanyId) {
      const found = await detectSuggestions(ctx.tenantId);
      const names = await visibleNames(ctx, found.map((s) => s.accountId));
      suggestions = found.filter((s) => names[s.accountId]).slice(0, 50).map((s) => ({
        when_description_contains: untrusted(s.payeePattern, 'bank line'), account_id: s.accountId, category: s.accountName,
        times_confirmed: s.timesConfirmed,
      }));
    }
    return {
      total: all.length, rules: page.map((r) => ({ ...showHead(r), usage: usage(r.id) })), ...(suggestions ? { suggestions } : {}),
      ...(p.include_suggestions && ctx.readCompanyId
        ? { suggestions_note: 'Not shown: this client file has several companies, and proposed rules do not say which company they come from. See them in the app.' } : {}),
    };
  },
});

// ─── Writing rules ──────────────────────────────────────────────

/** Accounts, payees and tags a rule names must be this company's; the app's route does not check them. */
async function assertTargets(ctx: ToolContext, conditions: ConditionAST | undefined, actions: ActionsField | undefined): Promise<void> {
  const found = { accounts: [] as string[], contacts: [] as string[], tags: [] as string[] };
  const walkCondition = (c: ConditionAST): void => {
    if (c.type === 'group') c.children.forEach(walkCondition);
    else if (c.field === 'account_source_id') {
      if (typeof c.value !== 'string' || !UUID.test(c.value)) throw new McpToolError('INVALID_PARAMS', 'account_source_id: give the id of a bank account');
      found.accounts.push(c.value);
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
      if (act.type === 'set_account') found.accounts.push(act.accountId);
      else if (act.type === 'set_vendor') found.contacts.push(act.vendorId);
      else if (act.type === 'set_tag') {
        if (!act.tagId) throw new McpToolError('INVALID_PARAMS', 'set_tag: give tagId');
        found.tags.push(act.tagId);
      } else if (act.type === 'set_class' || act.type === 'set_location') {
        throw new McpToolError('INVALID_PARAMS', `${act.type} is not in use yet`);
      } else if (act.type === 'split_by_percentage' || act.type === 'split_by_fixed') {
        for (const s of act.splits) { found.accounts.push(s.accountId); if (s.tagId) found.tags.push(s.tagId); }
      }
    }
  };
  if (conditions) walkCondition(conditions);
  if (actions) walkActions(actions);
  await assertAccountsInScope(db, ctx.tenantId, ctx.companyId, found.accounts);
  await assertContactsInScope(db, ctx.tenantId, ctx.companyId, found.contacts, 'A payee of this rule was not found in this company.');
  const tagIds = [...new Set(found.tags)];
  const names = await visibleNames(ctx, tagIds);
  if (tagIds.some((t) => !names[t.toLowerCase()])) throw new McpToolError('VALIDATION_ERROR', 'A tag of this rule was not found in this company.');
}

const fieldsHelp = CONDITION_FIELDS.filter((f) => !(CONDITION_FIELDS_DEFERRED as readonly string[]).includes(f))
  .map((f) => `${f} (${FIELD_OPERATOR_MAP[f].join(', ')})`).join('; ');

/** An object argument; its JSON text is accepted too. The shape is published as described, and checked by the app's own schema. */
const jsonObject = (what: string) => z.preprocess((v) => {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
}, z.record(z.unknown())).describe(what);

const CONDITIONS = 'When the rule applies: {"type":"leaf","field":"descriptor","operator":"contains","value":"ADOBE"}, or several joined as '
  + `{"type":"group","op":"AND" or "OR","children":[...]}. Fields and operators: ${fieldsHelp}. amount is positive for money out, negative for money in; `
  + 'amount_sign is 1 or -1; account_source_id is the bank account\'s account id';
const ACTIONS = 'What it sets, a list of: {"type":"set_account","accountId"}, {"type":"set_vendor","vendorId"}, {"type":"set_tag","tagId"}, '
  + '{"type":"set_memo","memo"}, {"type":"split_by_percentage","splits":[{"accountId","percent"}]}, '
  + '{"type":"split_by_fixed","splits":[{"accountId","amount"}]}, {"type":"mark_for_review"}, {"type":"skip_ai"}';
const actionList = jsonArray(z.array(z.record(z.unknown())).min(1).max(20), ACTIONS);
const RULE_NAME = 'Name of the rule';

const rangeNote = (ctx: ToolContext) => (ctx.readCompanyId
  ? { applies_to: 'Bank lines of every company in this client file, not only this one' } : {});

const GLOBAL_BLOCKED = 'This is a global rule of the firm. Global rules are created and changed in the app only. Nothing was changed.';

/** Tries a rule on this company's latest bank lines; changes nothing. */
async function tryOut(ctx: ToolContext, body: { conditions: ConditionAST; actions: ActionsField }, show: number) {
  const r = await sandbox.runOnLast100(ctx.tenantId, body, 100, { companyScope: ctx.readCompanyId });
  return {
    bank_lines_tried: r.totalScanned, would_match: r.totalMatched,
    examples: r.firstMatches.slice(0, show).map((m) => ({
      feed_item_id: m.bankFeedItemId, date: m.feedDate, description: untrusted(m.description, 'bank line'), ...flow(m.amount), would_set: m.appliedActions,
    })),
  };
}

interface NewRuleArgs { name: string; conditions: Record<string, unknown>; actions: Array<Record<string, unknown>>; level?: 'client' | 'client_firm'; priority?: number }

async function newRule(p: NewRuleArgs, ctx: ToolContext) {
  const firm = await firmContext(ctx);
  const scope = p.level === 'client_firm' ? 'tenant_firm' as const : 'tenant_user' as const;
  // The route quietly makes a client rule while tiers are off; say so instead.
  if (scope === 'tenant_firm' && !firm.tieredEnabled) {
    throw new McpToolError('FEATURE_OFF', 'Firm-level rules are not switched on for this client. Leave out level to make a client rule.');
  }
  assertCanAuthorScope(scope, firm);
  const input = createConditionalRuleSchema.parse({
    name: p.name, conditions: p.conditions, actions: p.actions, priority: p.priority, companyId: ctx.readCompanyId ?? null,
  });
  await assertTargets(ctx, input.conditions, input.actions);
  return { firm, scope, input };
}

// POST /practice/conditional-rules (requireRuleCreateScope); never a global rule.
practiceTwoStepTool('create_bank_rule', {
  title: 'Create a bank rule',
  description: 'Creates a bank rule for this client, active at once. A rule fills in the category, payee, tag or split of new bank lines that fit; it does '
    + 'not post them and does not change lines already posted. The preview shows which recent lines it would have matched. Global (firm-wide) rules '
    + 'are made in the app only.',
  input: {
    name: z.string().trim().min(1).max(255).describe(RULE_NAME),
    conditions: jsonObject(CONDITIONS), actions: actionList,
    level: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.enum(['client', 'client_firm']).optional())
      .describe('client (default): a rule in this client. client_firm: the firm\'s rule for this one client; needs a role in the firm'),
    priority: optInt('Lower is tried first (default 100)', 1_000_000),
  },
  ...RULES, simpleMode: null,
  preview: async (p, ctx) => {
    const { input, scope } = await newRule(p, ctx);
    return {
      show: {
        what: 'Create this bank rule', name: input.name, level: LEVEL[scope], priority: input.priority ?? 100, ...rangeNote(ctx),
        ...await showBody(ctx, input),
      },
    };
  },
  handler: async (p, ctx) => {
    const { firm, scope, input } = await newRule(p, ctx);
    const rule = await rules.create(ctx.tenantId, input, { scope, currentUserId: ctx.userId, firmId: firm.firmId }, ctx.userId);
    await auditLog(ctx.tenantId, 'create', 'conditional_rule', rule.id, null, { name: rule.name, priority: rule.priority, scope: rule.scope }, ctx.userId);
    return { created: true, ...showHead(rule), on_recent_bank_lines: await tryOut(ctx, rule, 3) };
  },
});

interface EditRuleArgs {
  rule_id: string; name?: string; conditions?: Record<string, unknown>; actions?: Array<Record<string, unknown>>; priority?: number; active?: boolean;
}

async function ruleEdit(p: EditRuleArgs, ctx: ToolContext) {
  const before = await ruleOf(ctx, p.rule_id);
  if (before.scope === 'global_firm') throw new McpToolError('GLOBAL_RULE', GLOBAL_BLOCKED);
  const firm = await firmContext(ctx);
  assertCanAuthorScope(before.scope, firm);
  const change = updateConditionalRuleSchema.parse({
    name: p.name, conditions: p.conditions, actions: p.actions, priority: p.priority, active: p.active,
  });
  if (Object.values(change).every((v) => v === undefined)) throw new McpToolError('INVALID_PARAMS', 'Nothing to change was given.');
  // The update schema leaves out the depth checks of the create one.
  createConditionalRuleSchema.parse({ name: before.name, conditions: change.conditions ?? before.conditions, actions: change.actions ?? before.actions });
  await assertTargets(ctx, change.conditions, change.actions);
  return { before, firm, change };
}

// PUT /practice/conditional-rules/{id} (requireRuleEditScope); never a global rule.
practiceTwoStepTool('update_bank_rule', {
  title: 'Change a bank rule',
  description: 'Changes a bank rule of this client: its name, conditions, actions, order (priority), or switches it off or on (active). Give only what '
    + 'changes. New bank lines follow the changed rule; lines already posted stay as they are. Rules are deleted in the app; global rules are '
    + 'changed in the app only.',
  input: {
    rule_id: id('The rule, from list_bank_rules'),
    name: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.string().trim().min(1).max(255).optional()).describe(RULE_NAME),
    conditions: z.preprocess((v) => (v === '' || v === null ? undefined : v), jsonObject(CONDITIONS).optional()).describe(`Replaces all conditions. ${CONDITIONS}`),
    actions: z.preprocess((v) => (v === '' || v === null ? undefined : v), actionList.optional()).describe(`Replaces all actions. ${ACTIONS}`),
    priority: optInt('Lower is tried first', 1_000_000), active: optBool('false switches the rule off, true on'),
  },
  ...RULES, simpleMode: null, idempotent: true,
  preview: async (p, ctx) => {
    const { before, change } = await ruleEdit(p, ctx);
    const now = { ...showHead(before), ...await showBody(ctx, before) };
    const next = { ...before, ...change } as ConditionalRule;
    return {
      show: { what: 'Change this bank rule', ...rangeNote(ctx), now, after: { ...showHead(next), ...await showBody(ctx, next) } },
      state: before.updatedAt,
    };
  },
  handler: async (p, ctx) => {
    const { before, firm, change } = await ruleEdit(p, ctx);
    const after = await rules.update(ctx.tenantId, before.id, change, { firmId: firm.firmId, userId: ctx.userId });
    return { changed: true, ...showHead(after), on_recent_bank_lines: await tryOut(ctx, after, 3) };
  },
});

// POST /practice/conditional-rules/sandbox/run, /sandbox/run-batch and /evaluate. POST routes, so full banking access, though they change nothing.
practiceTool('test_bank_rules', {
  title: 'Test bank rules',
  description: 'Tries rules without saving or changing anything. mode "draft": a rule you have not saved yet, on the latest 100 bank lines, or on one line '
    + 'with feed_item_id. mode "active": what the saved, switched-on rules would set for a description, amount and bank account you give.',
  input: {
    mode: z.enum(['draft', 'active']).describe('What to try'),
    conditions: z.preprocess((v) => (v === '' || v === null ? undefined : v), jsonObject(CONDITIONS).optional()).describe(`For draft. ${CONDITIONS}`),
    actions: z.preprocess((v) => (v === '' || v === null ? undefined : v), actionList.optional()).describe(`For draft. ${ACTIONS}`),
    feed_item_id: optId('For draft: one bank line to try it on'),
    description: optText('For active: the bank description, up to 1000 characters'),
    amount: z.preprocess((v) => (typeof v === 'number' ? String(v) : v === '' || v === null ? undefined : v),
      z.string().regex(/^-?\d{1,15}(\.\d{1,4})?$/, 'Use a decimal string such as "125.00"').optional())
      .describe('For active: decimal string, positive for money out, negative for money in'),
    bank_account_id: optId('For active: the account the bank line is on'),
    contact_id: optId('For active: the payee, if known'), date: optDate('For active: the date; today when left out'),
  },
  mode: 'write', ...RULES, simpleMode: null, idempotent: true,
  handler: async (p, ctx) => {
    if (p.mode === 'draft') {
      if (!p.conditions || !p.actions) throw new McpToolError('INVALID_PARAMS', 'draft needs conditions and actions');
      const { conditions, actions } = createConditionalRuleSchema.parse({ name: 'draft', conditions: p.conditions, actions: p.actions });
      await assertTargets(ctx, conditions, actions);
      const body = { conditions: conditionAstSchema.parse(conditions) as ConditionAST, actions: actionsFieldSchema.parse(actions) as ActionsField };
      if (!p.feed_item_id) return { saved: false, ...await tryOut(ctx, body, 10) };
      const [line] = await db.select({ item: bankFeedItems, connectionCompany: bankConnections.companyId }).from(bankFeedItems)
        .leftJoin(bankConnections, eq(bankConnections.id, bankFeedItems.bankConnectionId))
        .where(and(eq(bankFeedItems.tenantId, ctx.tenantId), eq(bankFeedItems.id, p.feed_item_id))).limit(1);
      const owner = line?.item.companyId ?? line?.connectionCompany;
      if (!line || (owner && owner !== ctx.companyId)) throw new McpToolError('NOT_FOUND', 'Bank line not found in this company.');
      const r = await sandbox.runOnSample(ctx.tenantId, body, { sampleFeedItemId: p.feed_item_id });
      return { saved: false, matched: r.matched, conditions_checked: r.trace, would_set: r.appliedActions };
    }
    if (p.description === undefined || p.amount === undefined || !p.bank_account_id) {
      throw new McpToolError('INVALID_PARAMS', 'active needs description, amount and bank_account_id');
    }
    if (p.description.length > 1000) throw new McpToolError('INVALID_PARAMS', 'description: at most 1000 characters');
    await assertAccountsInScope(db, ctx.tenantId, ctx.companyId, [p.bank_account_id]);
    if (p.contact_id) await assertContactsInScope(db, ctx.tenantId, ctx.companyId, [p.contact_id], 'Contact not found');
    const given = await visibleNames(ctx, p.contact_id ? [p.contact_id] : []);
    const m = await rulesApply.evaluateForInput(ctx.tenantId, {
      description: p.description, amount: p.amount, bankAccountId: p.bank_account_id,
      payeeName: p.contact_id ? given[p.contact_id.toLowerCase()] ?? null : null, date: p.date,
    }, { currentUserId: ctx.userId });
    if (!m) return { matched: false };
    const names = await visibleNames(ctx, [m.accountId, m.contactId, m.tagId].filter((v): v is string => !!v));
    const named = (v: string | null) => (v ? names[v] ?? '(not in this company)' : null);
    return { matched: true, first_rule: (await ruleLabels(ctx)).name(m.ruleId, m.ruleName), category: named(m.accountId), payee: named(m.contactId), tag: named(m.tagId) };
  },
});

// GET /practice/client-rules-overview, for the client of the call only.
practiceTool('get_bank_rules_overview', {
  title: 'What the bank rules would do now',
  description: 'For this client\'s bank lines that wait to be posted: how many the rules match, how many are ready to post, how many wait for the firm to say '
    + 'which account a global rule should use here, and how many a rule marks for review. Per rule too. Reads only; posting by rule is done in the app.',
  input: {},
  mode: 'read', resource: 'banking', flags: [], signedInOnly: true,
  handler: async (_p, ctx) => {
    const [c, excluded, labels] = await Promise.all([
      overview.ruleCountsForTenant(ctx.tenantId, ctx.userId, ctx.readCompanyId), overview.isExcluded(ctx.tenantId), ruleLabels(ctx),
    ]);
    return {
      waiting_bank_lines: c.pendingItems, only_first_part_counted: c.truncated, matched: c.matched, ready_to_post: c.ready,
      waiting_for_account_mapping: c.needsMapping, marked_for_review: c.needsReview,
      // Their names belong to other clients, so only the number.
      global_rule_accounts_without_mapping: c.unmappedAccounts.length,
      left_out_of_bulk_posting: excluded,
      total_rules: c.rules.length,
      rules: c.rules.slice(0, 100).map((r) => ({
        rule_id: labels.hidden(r.ruleId) ? null : r.ruleId, name: labels.name(r.ruleId, r.ruleName), level: LEVEL[r.scope], matched: r.matched, ready_to_post: r.ready,
        waiting_for_account_mapping: r.needsMapping, marked_for_review: r.needsReview,
      })),
    };
  },
});
