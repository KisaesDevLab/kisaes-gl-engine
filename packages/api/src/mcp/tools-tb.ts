// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Trial Balance and adjusting entries, over MCP.
//
// Every tool mirrors a /api/v1/tb route, whose chain is: signed in, not a
// client user, TRIAL_BALANCE_V1, a company the caller may open, and
// trial_balance (view for GET, full for the rest). /tb/fs adds
// FINANCIAL_STATEMENTS_V1. The owner-only routes (firm tax codes, tax
// profile, statement library), the closing date, sign-offs and the TB status
// have no tool that writes.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { createAjeSchema, tbWorkpaperColumns } from '@kis-books/shared';
import { db } from '../db/index.js';
import { contacts, firmTaxCodes, transactions } from '../db/schema/index.js';
import { auditLog } from '../middleware/audit.js';
import { listTagMappings, listUnits } from '../services/tb/activity-units.service.js';
import { createAje, firstOfNextMonth, formatAjeNumber, getAje, listAjes, reverseAje, updateAje } from '../services/tb/aje.service.js';
import { computeWorkpaper, listAssignments } from '../services/tb/balance-engine.service.js';
import { listClosedPeriodChanges } from '../services/tb/closed-period.service.js';
import { runDiagnostics } from '../services/tb/diagnostics.service.js';
import { impact, listVersions, versionDetail } from '../services/tb/fs/fs-issuance.service.js';
import { getReportRow, listReports, settingsOf } from '../services/tb/fs/fs-reports.service.js';
import {
  applyTickmark, createNote, listAccountsForGrouping, listGroupings, listNotes, listTickmarkApplications, listTickmarks, setAccountGrouping,
} from '../services/tb/groupings.service.js';
import { buildM1, buildM2 } from '../services/tb/m1.service.js';
import { periodEndSchema, resolvePeriodScope } from '../services/tb/period-scope.js';
import { getWorkflowStatus, listSignoffs } from '../services/tb/signoffs.service.js';
import { listTaxEntries } from '../services/tb/tax-entries.service.js';
import { getProfile } from '../services/tb/tax-profile.service.js';
import { assertNoYearComplete, assertNotSignedOff, assertTrialBalanceOpen } from './close-month.js';
import {
  McpToolError, date, id, jsonArray, money, optBool, optDate, optId, optInt, optText, practiceTool, practiceTwoStepTool, type ToolContext,
} from './registry.js';
import { accountsById, amount, assertOpenPeriod, offsetArg, ownOrShared, requireAccounts, requireTags, total, userNames, type AccountName } from './tb-payroll-shared.js';
import { untrusted } from './untrusted.js';

const TB = { resource: 'trial_balance', flags: ['TRIAL_BALANCE_V1'] } as const;

const absent = (v: unknown) => (v === '' || v === null ? undefined : v);
const periodEnd = periodEndSchema.describe('The workpaper date: the trial balance is as of this day (YYYY-MM-DD)');
const basis = z.preprocess(absent, z.enum(['accrual', 'cash']).optional()).describe('Accounting basis; accrual when omitted');
const year = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : absent(v));
const taxYear = z.preprocess(year, z.number().int().min(2000).max(2100)).describe('Tax year, e.g. 2026');
const optTaxYear = z.preprocess(year, z.number().int().min(2000).max(2100).optional())
  .describe('Tax year; taken from the date under the company\'s fiscal calendar when omitted');

const page = <T>(rows: readonly T[], offset: number | undefined, limit: number | undefined, most: number): T[] =>
  rows.slice(offset ?? 0, (offset ?? 0) + (limit ?? most));

const label = (a: AccountName | undefined) => ({ account_number: a?.number ?? null, account_name: a?.name ?? null });

// ─── Reading the workpaper ──────────────────────────────────────

practiceTool('get_workpaper_trial_balance', {
  title: 'Workpaper trial balance',
  description: 'The Trial Balance workpaper as of a date, one row per account: unadjusted, adjusting entries (AJE), adjusted, tax entries (RJE) and tax balance. '
    + 'A positive amount is a debit, a negative one a credit. Totals are for the whole trial balance, not for the page shown. Reads only.',
  input: {
    period_end: periodEnd, basis, tax_year: optTaxYear,
    tag_id: optId('Only transactions that carry this tag'),
    search: optText('Only accounts whose number or name contains this text'),
    limit: optInt('How many accounts (default 200)', 500), offset: offsetArg,
  },
  ...TB, mode: 'read',
  handler: async (p, ctx) => {
    if (p.tag_id) await requireTags(ctx, [p.tag_id]);
    const wp = await computeWorkpaper(ctx.tenantId, ctx.companyId, {
      periodEnd: p.period_end, basis: p.basis ?? 'accrual', taxYear: p.tax_year, tagId: p.tag_id ?? null,
    });
    const needle = p.search?.trim().toLowerCase();
    const rows = needle ? wp.rows.filter((r) => `${r.accountNumber ?? ''} ${r.name}`.toLowerCase().includes(needle)) : wp.rows;
    const t = wp.totals;
    const side = (debit: number, credit: number) => ({ debit: amount(debit), credit: amount(credit) });
    return {
      period_end: wp.periodEnd, fiscal_year_start: wp.fyStart, tax_year: wp.taxYear, basis: wp.basis,
      totals: {
        unadjusted: side(t.unadjustedDr, t.unadjustedCr), adjusting: side(t.ajeDr, t.ajeCr), adjusted: side(t.adjustedDr, t.adjustedCr),
        tax_entries: side(t.taxRjeDr, t.taxRjeCr), tax: side(t.taxDr, t.taxCr),
      },
      total_accounts: rows.length,
      accounts: page(rows, p.offset, p.limit, 200).map((r) => ({
        account_id: r.isVirtualRe ? null : r.accountId, account_number: r.accountNumber, name: r.name, type: r.accountType,
        unadjusted: amount(r.unadjusted), adjusting: amount(r.aje), adjusted: amount(r.adjusted), tax_entries: amount(r.taxRje), tax: amount(r.tax),
      })),
    };
  },
});

practiceTool('get_trial_balance_diagnostics', {
  title: 'Trial balance diagnostics',
  description: 'The problems the Trial Balance finds as of a date: columns out of balance, accounts without a tax code, activity units without a code and similar. '
    + 'Errors come first. Reads only and fixes nothing.',
  input: { period_end: periodEnd, basis, tax_year: optTaxYear, limit: optInt('How many findings (default 100)', 500), offset: offsetArg },
  ...TB, mode: 'read',
  handler: async (p, ctx) => {
    const r = await runDiagnostics(ctx.tenantId, ctx.companyId, { periodEnd: p.period_end, basis: p.basis ?? 'accrual', taxYear: p.tax_year });
    const sorted = [...r.diagnostics].sort((a, b) => Number(b.severity === 'error') - Number(a.severity === 'error'));
    return {
      errors: r.errorCount, warnings: r.warningCount, total: sorted.length,
      findings: page(sorted, p.offset, p.limit, 100).map((d) => ({
        kind: d.kind, severity: d.severity, account_id: d.accountId ?? null, account_name: d.accountName ?? null, message: d.message,
      })),
    };
  },
});

practiceTool('get_trial_balance_status', {
  title: 'Trial balance status and closed-period changes',
  description: 'Where the trial balance stands: open, in review or complete, who signed off each leadsheet and whether the books changed since, the closing date, '
    + 'and the transactions in the closed period that were added or changed after it was closed (the newest 50). '
    + 'Reads only. Signing off, marking complete, reopening and moving the closing date are done in the app.',
  input: { period_end: periodEnd },
  ...TB, mode: 'read',
  handler: async (p, ctx) => {
    const scope = await resolvePeriodScope(ctx.tenantId, ctx.companyId, { periodEnd: p.period_end });
    const [status, signed, { groupings }, closed] = await Promise.all([
      getWorkflowStatus(ctx.tenantId, ctx.companyId, scope.taxYear),
      listSignoffs(ctx.tenantId, ctx.companyId, scope.periodEnd),
      listGroupings(ctx.tenantId, ctx.companyId),
      listClosedPeriodChanges(ctx.tenantId, ctx.companyId),
    ]);
    const nameOf = new Map(groupings.map((g) => [g.id, g.name]));
    return {
      period_end: scope.periodEnd, tax_year: scope.taxYear, status: status.workflowState,
      leadsheets: groupings.length,
      sign_offs: signed.signoffs.map((s) => ({
        leadsheet: nameOf.get(s.groupingId) ?? null, role: s.role, signed_by: s.signedByName, signed_at: s.signedAt, books_changed_since: s.stale,
      })),
      closing_date: closed.closingDate,
      changed_after_closing: {
        total: closed.total,
        transactions: closed.changes.map((c) => ({
          id: c.id, type: c.txn_type, date: c.txn_date, amount: c.total === null ? null : amount(c.total),
          memo: untrusted(c.memo, 'transaction memo'), created_at: c.created_at, updated_at: c.updated_at,
        })),
      },
    };
  },
});

// ─── Groupings and tax codes ────────────────────────────────────

practiceTool('list_trial_balance_groupings', {
  title: 'Trial balance groupings',
  description: 'The leadsheet groupings of the trial balance with the accounts in each, and the active accounts in no grouping. Reads only.',
  input: { grouping_id: optId('Only this grouping') },
  ...TB, mode: 'read',
  handler: async (p, ctx) => {
    const MOST = 500;
    const [{ groupings }, chart, active] = await Promise.all([
      listGroupings(ctx.tenantId, ctx.companyId), accountsById(ctx), listAccountsForGrouping(ctx.tenantId, ctx.companyId),
    ]);
    const chosen = p.grouping_id ? groupings.filter((g) => g.id === p.grouping_id) : groupings;
    if (p.grouping_id && chosen.length === 0) throw new McpToolError('NOT_FOUND', 'Grouping not found');
    const grouped = new Set(groupings.flatMap((g) => g.accountIds));
    const loose = active.filter((a) => !grouped.has(a.id));
    return {
      total: chosen.length,
      groupings: chosen.map((g) => ({
        id: g.id, name: g.name, leadsheet_code: g.leadsheetCode, parent_id: g.parentId, account_count: g.accountIds.length,
        accounts: g.accountIds.slice(0, MOST).map((a) => ({ account_id: a, ...label(chart.get(a)) })),
      })),
      ...(p.grouping_id ? {} : {
        ungrouped: { total: loose.length, accounts: loose.slice(0, MOST).map((a) => ({ account_id: a.id, account_number: a.accountNumber, account_name: a.name })) },
      }),
    };
  },
});

practiceTool('set_account_grouping', {
  title: 'Put an account in a grouping',
  description: 'Moves one account into a trial balance grouping (leadsheet), or out of every grouping when grouping_id is left out. '
    + 'Changes only how the workpapers group the account: no balance, account or tax code changes. The answer names the earlier grouping, so it can be put back. '
    + 'Refused while the trial balance of any year is marked Complete, because a grouping counts for every year.',
  input: { account_id: id('The account to move'), grouping_id: optId('The grouping to put it in; leave out to remove it from its grouping') },
  ...TB, mode: 'write', idempotent: true, simpleMode: null,
  handler: async (p, ctx) => {
    await assertNoYearComplete(ctx);
    const account = (await requireAccounts(ctx, [p.account_id])).get(p.account_id);
    const { groupings } = await listGroupings(ctx.tenantId, ctx.companyId);
    const to = p.grouping_id ? groupings.find((g) => g.id === p.grouping_id) : undefined;
    if (p.grouping_id && !to) throw new McpToolError('NOT_FOUND', 'Grouping not found');
    const from = groupings.find((g) => g.accountIds.includes(p.account_id));
    await setAccountGrouping(ctx.tenantId, ctx.companyId, p.account_id, to?.id ?? null, ctx.userId);
    const show = (g: typeof to) => (g ? { id: g.id, name: g.name } : null);
    return { account_id: p.account_id, ...label(account), grouping: show(to), previous_grouping: show(from) };
  },
});

practiceTool('list_tax_code_mappings', {
  title: 'Tax code mappings',
  description: 'Which tax code each account is mapped to, with the return form, the activity units and the tags mapped to them. '
    + 'get_trial_balance_diagnostics lists the accounts that still need a code. Reads only; codes are assigned in the app.',
  input: { limit: optInt('How many mappings (default 200)', 500), offset: offsetArg },
  ...TB, mode: 'read',
  handler: async (p, ctx) => {
    const [{ profile, fiscal }, units, assigned, chart, tagMap] = await Promise.all([
      getProfile(ctx.tenantId, ctx.companyId), listUnits(ctx.tenantId, ctx.companyId, true), listAssignments(ctx.tenantId, ctx.companyId),
      accountsById(ctx), listTagMappings(ctx.tenantId, ctx.companyId),
    ]);
    const firmIds = [...new Set(assigned.map((a) => a.firmCodeId).filter((x): x is string => !!x))];
    const firm = new Map(firmIds.length === 0 ? [] : (await db.select({ id: firmTaxCodes.id, code: firmTaxCodes.code, description: firmTaxCodes.description })
      .from(firmTaxCodes).where(inArray(firmTaxCodes.id, firmIds))).map((c) => [c.id, c]));
    const unitName = new Map(units.map((u) => [u.id, u.displayName]));
    const numberOf = (a: (typeof assigned)[number]) => `${chart.get(a.accountId)?.number ?? ''} ${chart.get(a.accountId)?.name ?? ''} ${a.id}`;
    const sorted = [...assigned].sort((a, b) => numberOf(a).localeCompare(numberOf(b)));
    return {
      return_form: profile?.returnForm ?? null, mapping_mode: profile?.taxCodeMappingMode ?? null,
      default_activity: profile?.defaultActivityType ?? null, current_tax_year: fiscal.currentTaxYear,
      activity_units: units.map((u) => ({
        id: u.id, name: u.displayName, activity: u.activityType, number: u.instanceNumber, is_default: u.isDefault, archived: u.archivedAt !== null,
      })),
      tags: tagMap.tags.filter((t) => t.activityUnitId).map((t) => ({ tag_id: t.id, tag: t.name, activity_unit: unitName.get(t.activityUnitId!) ?? null })),
      total: sorted.length,
      mappings: page(sorted, p.offset, p.limit, 200).map((a) => {
        const own = a.firmCodeId ? firm.get(a.firmCodeId) : undefined;
        return {
          account_id: a.accountId, ...label(chart.get(a.accountId)),
          activity_unit: a.activityUnitId ? unitName.get(a.activityUnitId) ?? null : null,
          tax_code: a.seedCode ?? own?.code ?? null, activity: a.seedActivityType, firm_code: a.firmCodeId !== null,
          firm_code_description: own?.description ?? null, assigned_by_ai: a.source === 'ai',
        };
      }),
    };
  },
});

// ─── Adjusting entries ──────────────────────────────────────────

type Aje = Awaited<ReturnType<typeof getAje>>;
type StoredLine = Aje['lines'][number];

const AJE_TEXT = 'journal entry text';
const showLines = (rows: readonly StoredLine[], chart: ReadonlyMap<string, AccountName>) => rows.map((l) => ({
  account_id: l.accountId, ...label(chart.get(l.accountId)), debit: amount(l.debit), credit: amount(l.credit),
  description: untrusted(l.description, AJE_TEXT), tag_id: l.tagId, contact_id: l.contactId, project_id: l.projectId,
}));

const showAje = (a: Pick<Aje, 'id' | 'ajeNumberLabel' | 'txnDate' | 'memo' | 'basis' | 'status' | 'lines'>, chart: ReadonlyMap<string, AccountName>) => ({
  id: a.id, number: a.ajeNumberLabel, date: a.txnDate, memo: untrusted(a.memo, AJE_TEXT), basis: a.basis, status: a.status,
  total: total(a.lines.map((l) => l.debit)), lines: showLines(a.lines, chart),
});

async function requireContacts(ctx: ToolContext, ids: readonly string[]): Promise<void> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return;
  const found = await db.select({ id: contacts.id }).from(contacts)
    .where(and(eq(contacts.tenantId, ctx.tenantId), ownOrShared(contacts.companyId, ctx), inArray(contacts.id, wanted)));
  if (found.length !== wanted.length) throw new McpToolError('CONTACT_NOT_FOUND', `A contact_id is not a contact of ${ctx.companyName}. Nothing was changed.`);
}

const ajeLine = z.object({
  account_id: z.string().uuid(),
  debit: money('Debit').optional(),
  credit: money('Credit').optional(),
  description: z.string().max(2000).nullish(),
  tag_id: z.string().uuid().nullish(),
  contact_id: z.string().uuid().nullish(),
});
const ajeLines = jsonArray(
  z.array(ajeLine).min(2).max(500),
  'Lines (at least 2): {account_id, debit or credit, description?, tag_id?, contact_id?}; amounts are decimal strings. Total debits must equal total credits.',
);
const ajeBasis = z.preprocess(absent, z.enum(['both', 'accrual', 'cash']).optional())
  .describe('Which books the entry is for: both, accrual only or cash only');

/**
 * Adjusting entries over MCP go only into an open period, a month whose close
 * is not signed off and a trial balance that is not marked Complete. The app
 * allows the last two; here they need a person, like undoing them does.
 */
async function assertAjeDates(ctx: ToolContext, dates: readonly string[]): Promise<void> {
  await assertOpenPeriod(ctx, dates);
  await assertNotSignedOff(ctx, dates);
}

/** Entries that already have this date and total, void ones too. In `state`, so a second code for the same entry stops working once the first has posted. */
async function sameEntries(ctx: ToolContext, date: string, amountTotal: string) {
  return db.select({ id: transactions.id, number: transactions.ajeNumber, status: transactions.status }).from(transactions).where(and(
    eq(transactions.tenantId, ctx.tenantId), eq(transactions.companyId, ctx.companyId), eq(transactions.txnType, 'aje'),
    eq(transactions.txnDate, date),
    // An adjusting entry has no stored total.
    sql`(SELECT SUM(jl.debit) FROM journal_lines jl WHERE jl.transaction_id = ${transactions.id} AND jl.tenant_id = ${ctx.tenantId}) = ${amountTotal}::numeric`,
  )).orderBy(transactions.id);
}

interface AjeDraft { date: string; memo?: string; basis?: 'both' | 'accrual' | 'cash'; lines: ReadonlyArray<z.infer<typeof ajeLine>> }

/** The route's own validation, plus the checks a preview should fail on instead of the posting. */
async function checkAje(ctx: ToolContext, d: AjeDraft) {
  const input = createAjeSchema.parse({
    txnDate: d.date, memo: d.memo, basis: d.basis ?? 'both',
    lines: d.lines.map((l) => ({
      accountId: l.account_id, debit: l.debit ?? '0', credit: l.credit ?? '0', description: l.description ?? undefined,
      tagId: l.tag_id, contactId: l.contact_id,
    })),
  });
  const chart = await requireAccounts(ctx, input.lines.map((l) => l.accountId));
  await requireTags(ctx, input.lines.flatMap((l) => (l.tagId ? [l.tagId] : [])));
  await requireContacts(ctx, input.lines.flatMap((l) => (l.contactId ? [l.contactId] : [])));
  const debits = total(input.lines.map((l) => l.debit));
  const credits = total(input.lines.map((l) => l.credit));
  if (debits !== credits) throw new McpToolError('TB_UNBALANCED', `The entry does not balance: debits ${debits}, credits ${credits}. Nothing was changed.`);
  if (Number(debits) === 0) throw new McpToolError('TB_UNBALANCED', 'The entry has no amounts. Nothing was changed.');
  return {
    input,
    show: {
      date: input.txnDate, memo: untrusted(input.memo, AJE_TEXT), basis: input.basis, total: debits,
      lines: input.lines.map((l) => ({
        ...label(chart.get(l.accountId)), debit: amount(l.debit), credit: amount(l.credit),
        description: untrusted(l.description, AJE_TEXT), tag_id: l.tagId ?? null, contact_id: l.contactId ?? null,
      })),
    },
  };
}

practiceTool('list_adjusting_entries', {
  title: 'Adjusting entries',
  description: 'The adjusting journal entries (AJEs) of the company with their lines, newest first; or one entry when adjusting_entry_id is given, '
    + 'with the entry that reverses it, if any. Reads only.',
  input: {
    adjusting_entry_id: optId('Show only this entry'), fiscal_year: optTaxYear.describe('Only entries dated in this fiscal year'),
    include_void: optBool('Also list void entries (default no)'),
    limit: optInt('How many (default 50)', 200), offset: offsetArg,
  },
  ...TB, mode: 'read',
  handler: async (p, ctx) => {
    if (p.adjusting_entry_id) {
      const aje = await getAje(ctx.tenantId, ctx.companyId, p.adjusting_entry_id);
      const chart = await accountsById(ctx, aje.lines.map((l) => l.accountId));
      return { total: 1, adjusting_entries: [{ ...showAje(aje, chart), reversed_by: showReversal(aje) }] };
    }
    const r = await listAjes(ctx.tenantId, ctx.companyId, {
      fiscalYear: p.fiscal_year, includeVoid: p.include_void ?? false, limit: p.limit ?? 50, offset: p.offset ?? 0,
    });
    const chart = await accountsById(ctx, r.ajes.flatMap((a) => a.lines.map((l) => l.accountId)));
    return { total: r.total, adjusting_entries: r.ajes.map((a) => showAje(a, chart)) };
  },
});

const showReversal = (a: Aje) => (a.reversal
  ? { id: a.reversal.id, number: a.reversal.ajeNumber ? formatAjeNumber(a.reversal.ajeNumber) : null, date: a.reversal.txnDate } : null);

practiceTwoStepTool('create_adjusting_entry', {
  title: 'Post an adjusting entry',
  description: 'Posts an adjusting journal entry (AJE) to the general ledger under the next AJE number. It changes account balances, the workpaper and the reports at once. '
    + 'A date in a closed period, or in a year whose trial balance is marked Complete, is refused; that is done in the app.',
  input: { date: date('Entry date'), lines: ajeLines, memo: optText('Memo'), basis: ajeBasis },
  ...TB, simpleMode: { op: 'create', kind: 'journal_entry' },
  preview: async (p, ctx) => {
    const { show } = await checkAje(ctx, p);
    await assertAjeDates(ctx, [show.date]);
    const same = await sameEntries(ctx, show.date, show.total);
    const posted = same.filter((t) => t.status === 'posted');
    return {
      show: {
        will_post: show,
        ...(posted.length ? { already_posted_with_this_date_and_total: posted.map((t) => (t.number ? formatAjeNumber(t.number) : t.id)) } : {}),
      },
      state: same.map((t) => t.id),
    };
  },
  handler: async (p, ctx) => {
    const { input } = await checkAje(ctx, p);
    await assertAjeDates(ctx, [input.txnDate]);
    const aje = await createAje(ctx.tenantId, ctx.companyId, input, ctx.userId);
    return { posted: true, id: aje.id, number: aje.ajeNumberLabel, date: aje.txnDate };
  },
});

/** The stored entry with the caller's changes laid over it. */
async function checkAjeChange(ctx: ToolContext, p: { adjusting_entry_id: string; date?: string; memo?: string; basis?: AjeDraft['basis']; lines?: AjeDraft['lines'] }) {
  const before = await getAje(ctx.tenantId, ctx.companyId, p.adjusting_entry_id);
  if (before.status !== 'posted') throw new McpToolError('AJE_NOT_POSTED', 'Only a posted adjusting entry can be changed. Nothing was changed.');
  if (p.date === undefined && p.memo === undefined && p.basis === undefined && p.lines === undefined) {
    throw new McpToolError('INVALID_PARAMS', 'Say what to change: date, memo, basis or lines.');
  }
  const next = await checkAje(ctx, {
    date: p.date ?? before.txnDate, memo: p.memo ?? before.memo ?? undefined, basis: p.basis ?? (before.basis as AjeDraft['basis']),
    // Projects and custom fields are left out: the ledger keeps the stored ones on matching lines.
    lines: p.lines ?? before.lines.map((l) => ({
      account_id: l.accountId, debit: amount(l.debit), credit: amount(l.credit), description: l.description, tag_id: l.tagId, contact_id: l.contactId,
    })),
  });
  await assertAjeDates(ctx, [before.txnDate, next.input.txnDate]);
  return { before, ...next };
}

practiceTwoStepTool('change_adjusting_entry', {
  title: 'Change an adjusting entry',
  description: 'Changes a posted adjusting entry in the general ledger: its date, memo, basis or lines. What is left out stays as it is; lines, when given, replace all lines. '
    + 'Balances, the workpaper and the reports change at once. The number stays. An entry in a closed period or a completed trial balance, or moved into one, is refused. '
    + 'A reversal posted earlier is not changed with it.',
  input: {
    adjusting_entry_id: id('The entry to change'), date: optDate('New entry date'), memo: optText('New memo'), basis: ajeBasis,
    lines: z.preprocess(absent, ajeLines.optional()).describe('All lines of the entry as they should be: {account_id, debit or credit, description?, tag_id?, contact_id?}'),
  },
  ...TB, simpleMode: { op: 'edit', kind: 'journal_entry' },
  preview: async (p, ctx) => {
    const { before, show } = await checkAjeChange(ctx, p);
    const chart = await accountsById(ctx, before.lines.map((l) => l.accountId));
    return {
      show: { now: showAje(before, chart), will_become: show, reversal_that_stays_unchanged: showReversal(before) },
      state: { updated_at: before.updatedAt },
    };
  },
  handler: async (p, ctx) => {
    const { before, input } = await checkAjeChange(ctx, p);
    await updateAje(ctx.tenantId, ctx.companyId, before.id, input, ctx.userId);
    return { changed: true, id: before.id, number: before.ajeNumberLabel, date: input.txnDate };
  },
});

async function checkReversal(ctx: ToolContext, ajeId: string) {
  const aje = await getAje(ctx.tenantId, ctx.companyId, ajeId);
  if (aje.status !== 'posted') throw new McpToolError('AJE_NOT_POSTED', 'Only a posted adjusting entry can be reversed. Nothing was changed.');
  const live = showReversal(aje);
  if (live) {
    throw new McpToolError('AJE_ALREADY_REVERSED', `${aje.ajeNumberLabel ?? 'This entry'} is already reversed by ${live.number ?? 'another entry'}, dated ${live.date}. Nothing was changed.`);
  }
  const reversalDate = firstOfNextMonth(aje.txnDate);
  await assertAjeDates(ctx, [reversalDate]);
  return { aje, reversalDate };
}

practiceTwoStepTool('reverse_adjusting_entry', {
  title: 'Reverse an adjusting entry',
  description: 'Posts a new adjusting entry with debits and credits swapped, dated the first day of the month after the original. The original stays posted. '
    + 'An entry has one reversal at a time. Refused when that day is in a closed period or a completed trial balance.',
  input: { adjusting_entry_id: id('The entry to reverse') },
  ...TB, simpleMode: { op: 'create', kind: 'journal_entry' },
  preview: async (p, ctx) => {
    const { aje, reversalDate } = await checkReversal(ctx, p.adjusting_entry_id);
    const original = showAje(aje, await accountsById(ctx, aje.lines.map((l) => l.accountId)));
    return {
      show: { original, reversal: { date: reversalDate, basis: aje.basis, total: original.total, lines: original.lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })) } },
      state: { updated_at: aje.updatedAt },
    };
  },
  handler: async (p, ctx) => {
    const { aje } = await checkReversal(ctx, p.adjusting_entry_id);
    const reversal = await reverseAje(ctx.tenantId, ctx.companyId, aje.id, ctx.userId);
    return { posted: true, id: reversal.id, number: reversal.ajeNumberLabel, date: reversal.txnDate, reverses: aje.ajeNumberLabel };
  },
});

// ─── Notes and tickmarks ────────────────────────────────────────

practiceTool('list_workpaper_notes', {
  title: 'Workpaper notes and tickmarks',
  description: 'The preparer notes and tickmarks on the trial balance workpaper of one date, and the tickmarks the firm can use. Reads only.',
  input: { period_end: periodEnd, account_id: optId('Only notes and tickmarks on this account'), open_only: optBool('Leave out resolved notes (default no)') },
  ...TB, mode: 'read',
  handler: async (p, ctx) => {
    const MOST = 500;
    if (p.account_id) await requireAccounts(ctx, [p.account_id]);
    const [allNotes, allMarks, library, chart] = await Promise.all([
      listNotes(ctx.tenantId, ctx.companyId, p.period_end), listTickmarkApplications(ctx.tenantId, ctx.companyId, p.period_end),
      listTickmarks(ctx.tenantId), accountsById(ctx),
    ]);
    const here = (accountId: string | null) => !p.account_id || accountId === p.account_id;
    const notes = allNotes.filter((n) => here(n.accountId) && !(p.open_only && n.resolvedAt));
    const marks = allMarks.filter((m) => here(m.accountId));
    const nameOf = await userNames([...notes.flatMap((n) => [n.authorId, n.resolvedBy]), ...marks.map((m) => m.appliedBy)]);
    const mark = new Map(library.map((t) => [t.id, t]));
    const on = (accountId: string | null) => (accountId ? { account_id: accountId, ...label(chart.get(accountId)) } : { account_id: null });
    return {
      period_end: p.period_end,
      total_notes: notes.length,
      notes: notes.slice(0, MOST).map((n) => ({
        id: n.id, ...on(n.accountId), text: untrusted(n.body, 'workpaper note'), written_by: nameOf(n.authorId), written_at: n.createdAt,
        resolved: n.resolvedAt !== null, resolved_by: nameOf(n.resolvedBy), resolved_at: n.resolvedAt,
      })),
      total_tickmarks: marks.length,
      tickmarks: marks.slice(0, MOST).map((m) => ({
        id: m.id, ...on(m.accountId), column: m.column, symbol: mark.get(m.tickmarkId)?.symbol ?? null, meaning: mark.get(m.tickmarkId)?.description ?? null,
        note: untrusted(m.note, 'workpaper note'), applied_by: nameOf(m.appliedBy), applied_at: m.appliedAt,
      })),
      available_tickmarks: library.filter((t) => t.isActive).map((t) => ({ tickmark_id: t.id, symbol: t.symbol, meaning: t.description })),
    };
  },
});

practiceTool('add_workpaper_note', {
  title: 'Add a workpaper note',
  description: 'Adds a preparer note to the trial balance workpaper of one date, on one account or on the workpaper as a whole. '
    + 'Firm staff see it; the client does not, and no balance changes. It can be resolved or deleted in the app.',
  input: {
    period_end: periodEnd, text: z.string().min(1).max(5000).describe('The note'),
    account_id: optId('The account the note is about; leave out for a note on the whole workpaper'),
  },
  ...TB, mode: 'write', simpleMode: null,
  handler: async (p, ctx) => {
    if (p.account_id) await requireAccounts(ctx, [p.account_id]);
    const note = await createNote(ctx.tenantId, ctx.companyId, { periodEnd: p.period_end, accountId: p.account_id ?? null, body: p.text }, ctx.userId);
    await auditLog(ctx.tenantId, 'create', 'tb_note', note.id, null, { companyId: ctx.companyId, periodEnd: note.periodEnd, accountId: note.accountId, via: 'mcp' }, ctx.userId);
    return { added: true, id: note.id, period_end: note.periodEnd };
  },
});

practiceTool('add_workpaper_tickmark', {
  title: 'Add a tickmark',
  description: 'Puts one of the firm\'s tickmarks on an account in one column of the trial balance workpaper of a date. '
    + 'A tickmark says the work it stands for was done, so add one only when the user says so. It is not a sign-off, no balance changes, and it can be removed in the app. Refused once that year\'s trial balance is marked Complete. '
    + 'list_workpaper_notes lists the tickmarks to choose from.',
  input: {
    period_end: periodEnd, account_id: id('The account'), tickmark_id: id('The tickmark, from available_tickmarks of list_workpaper_notes'),
    column: z.enum(tbWorkpaperColumns).describe('The workpaper column: unadjusted, aje, adjusted, tax_rje or tax'),
    note: z.preprocess(absent, z.string().max(1000).optional()).describe('A short explanation'),
  },
  ...TB, mode: 'write', simpleMode: null,
  handler: async (p, ctx) => {
    await assertTrialBalanceOpen(ctx, [p.period_end]);
    await requireAccounts(ctx, [p.account_id]);
    const mark = await applyTickmark(ctx.tenantId, ctx.companyId, {
      periodEnd: p.period_end, accountId: p.account_id, column: p.column, tickmarkId: p.tickmark_id, note: p.note ?? null,
    }, ctx.userId);
    await auditLog(ctx.tenantId, 'create', 'tb_tickmark_application', mark.id, null,
      { companyId: ctx.companyId, periodEnd: mark.periodEnd, accountId: mark.accountId, column: mark.column, tickmarkId: mark.tickmarkId, via: 'mcp' }, ctx.userId);
    return { added: true, id: mark.id, period_end: mark.periodEnd };
  },
});

// ─── Book to tax ────────────────────────────────────────────────

practiceTool('get_schedule_m1_m2', {
  title: 'Schedule M-1 and M-2 preview',
  description: 'The Schedule M-1 preview (book income to taxable income, by account) and the M-2 preview (equity from the start to the end of the year) for a tax year. '
    + 'Computed from the trial balance; a preview for the preparer, not a filed schedule. Reads only.',
  input: { tax_year: taxYear, basis },
  ...TB, mode: 'read',
  handler: async (p, ctx) => {
    const MOST = 500;
    const opts = { taxYear: p.tax_year, basis: p.basis ?? 'accrual' };
    const m1 = await buildM1(ctx.tenantId, ctx.companyId, opts);
    const m2 = await buildM2(ctx.tenantId, ctx.companyId, opts);
    return {
      tax_year: m1.taxYear, period_end: m1.periodEnd, basis: m1.basis,
      m1: {
        book_income: amount(m1.bookIncome), additions: amount(m1.additions), subtractions: amount(m1.subtractions),
        computed_tax_income: amount(m1.computedTaxIncome), tax_income: amount(m1.taxIncome), reconciles: m1.reconciles,
        total_lines: m1.lines.length, lines_without_m1_code: m1.unexplained.length,
        lines: m1.lines.slice(0, MOST).map((l) => ({
          account_id: l.accountId, account_number: l.accountNumber, account_name: l.name, category: l.category, amount: amount(l.amount), has_m1_code: l.flagged,
        })),
      },
      m2: {
        beginning: amount(m2.beginning), book_income: amount(m2.bookIncome), contributions: amount(m2.contributions), distributions: amount(m2.distributions),
        other: amount(m2.other), computed_ending: amount(m2.computedEnding), books_ending: amount(m2.glEndingEquity),
        unreconciled: amount(m2.unreconciled), reconciles: m2.reconciles, total_accounts: m2.accounts.length,
        accounts: m2.accounts.slice(0, MOST).map((a) => ({
          account_number: a.accountNumber, account_name: a.name, role: a.role, beginning: amount(a.beginning), activity: amount(a.activity), ending: amount(a.ending),
        })),
      },
    };
  },
});

practiceTool('list_tax_entries', {
  title: 'Tax entries',
  description: 'The tax adjusting entries (RJEs) of a tax year with their lines. They change only the tax column of the workpaper, never the general ledger. '
    + 'Reads only; they are added and changed in the app.',
  input: { tax_year: taxYear, limit: optInt('How many (default 50)', 200), offset: offsetArg },
  ...TB, mode: 'read',
  handler: async (p, ctx) => {
    const { entries } = await listTaxEntries(ctx.tenantId, ctx.companyId, p.tax_year);
    const [chart, units] = await Promise.all([accountsById(ctx), listUnits(ctx.tenantId, ctx.companyId, true)]);
    const unitName = new Map(units.map((u) => [u.id, u.displayName]));
    return {
      total: entries.length,
      tax_entries: page(entries, p.offset, p.limit, 50).map((e) => ({
        id: e.id, number: e.entryNumberLabel, memo: e.memo, affects_m1: e.isM1, total: total(e.lines.map((l) => l.debit)),
        lines: e.lines.map((l) => ({
          account_id: l.accountId, ...label(chart.get(l.accountId)), debit: amount(l.debit), credit: amount(l.credit), description: l.description,
          activity_unit: l.activityUnitId ? unitName.get(l.activityUnitId) ?? null : null,
        })),
      })),
    };
  },
});

// ─── Financial statements ───────────────────────────────────────

const cell = (v: number | null | undefined) => (v === null || v === undefined ? null : String(v));

practiceTool('get_financial_statements', {
  title: 'Financial statements',
  description: 'The firm\'s financial statement reports. Without report_id: the list. With report_id: that report and its issued versions. '
    + 'With version_no too: the figures of that issued version as they were frozen, and whether the books have changed since. '
    + 'Reads only. Drafting, issuing, reopening and publishing to the client portal are done in the app.',
  input: {
    report_id: optId('One report, from the list'), version_no: optInt('An issued version of report_id', 100000),
    limit: optInt('How many reports in the list (default 50)', 200), offset: offsetArg,
  },
  resource: 'trial_balance', flags: ['TRIAL_BALANCE_V1', 'FINANCIAL_STATEMENTS_V1'], mode: 'read',
  handler: async (p, ctx) => {
    if (!p.report_id) {
      if (p.version_no) throw new McpToolError('INVALID_PARAMS', 'version_no needs report_id.');
      const r = await listReports(ctx.tenantId, ctx.companyId, { limit: p.limit ?? 50, offset: p.offset ?? 0 });
      return {
        total: r.total,
        reports: r.reports.map((x) => ({
          id: x.id, name: x.name, period_start: x.periodStart, period_end: x.periodEnd, framework: x.framework, basis: x.bookBasis, status: x.status, updated_at: x.updatedAt,
          current_version: x.currentVersion ? {
            version_no: x.currentVersion.versionNo, issued_at: x.currentVersion.finalizedAt, on_client_portal_since: x.currentVersion.publishedAt,
            books_changed_since: x.currentVersion.stale,
          } : null,
        })),
      };
    }
    const report = await getReportRow(ctx.tenantId, ctx.companyId, p.report_id);
    const settings = settingsOf(report);
    const head = { id: report.id, name: report.name, status: report.status, period_end: settings.periodEnd, framework: settings.framework, basis: settings.bookBasis };
    if (!p.version_no) {
      const versions = await listVersions(ctx.tenantId, ctx.companyId, report.id);
      return {
        report: head, total_versions: versions.length,
        versions: versions.slice(0, 100).map((v) => ({
          version_no: v.versionNo, status: v.status, issued_at: v.finalizedAt, on_client_portal_since: v.publishedAt, pages: v.pageCount, issued_with_open_checks: v.validationOverride,
        })),
      };
    }
    const v = await versionDetail(ctx.tenantId, ctx.companyId, report.id, p.version_no);
    const now = await impact(ctx.tenantId, ctx.companyId, report.id, p.version_no);
    const nameOf = await userNames([v.finalizedBy]);
    const MOST = 1500;
    let left = MOST;
    const statement = (s: (typeof v.model.statements)[number]) => {
      const rows = s.rows.filter((r) => r.kind !== 'blank' && r.kind !== 'page_break');
      const shown = rows.slice(0, Math.max(0, left));
      left -= shown.length;
      return {
        title: s.title, dates: s.dateLine, columns: s.columns.map((c) => c.label), total_rows: rows.length,
        rows: shown.map((r) => ({ kind: r.kind, level: r.level, caption: r.caption, values: r.values.map(cell) })),
      };
    };
    return {
      report: head,
      version: {
        version_no: v.versionNo, status: v.status, issued_at: v.finalizedAt, issued_by: nameOf(v.finalizedBy), on_client_portal_since: v.publishedAt,
        issued_with_open_checks: v.validationOverride, reason_given: v.overrideReason, books_changed_since: now.stale, figures_would_differ_today: now.changed,
      },
      statements: v.model.statements.map(statement), schedules: v.model.schedules.map(statement),
    };
  },
});
