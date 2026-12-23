// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Payroll import, over MCP. Mirrors /api/v1/payroll-import, whose chain is:
// signed in, a company the caller may open, payroll_import (view for GET,
// full for the rest), and on /sessions/:id the session's own company must not
// be one the caller is excluded from (404).
//
// What leaves here: totals, accounts and row numbers. Never the file's raw
// rows, its headers, its stored path or hash, or a list of who was paid what.
// Text that came out of the file is scrubbed of tax ids and account numbers
// (tax-id-scrub.ts) and marked as untrusted.

import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  PAYROLL_LINE_TYPE_LABELS, PayrollLineType, PROVIDER_DISPLAY_NAMES, type PayrollJEPreview,
} from '@kis-books/shared';
import { db } from '../db/index.js';
import { transactions } from '../db/schema/index.js';
import { auditLog } from '../middleware/audit.js';
import * as importService from '../services/payroll-import.service.js';
import * as jeService from '../services/payroll-je.service.js';
import * as modeBService from '../services/payroll-modeb.service.js';
import { dispatchValidation } from '../services/payroll-validation.service.js';
import { coveredByKey, getUserCompanies } from './context.js';
import { assertNotSignedOff } from './close-month.js';
import { McpToolError, id, optInt, practiceTool, practiceTwoStepTool, type ToolContext } from './registry.js';
import { accountsById, amount, assertOpenPeriod, offsetArg, requireAccounts, total } from './tb-payroll-shared.js';
import { scrub } from './tax-id-scrub.js';
import { untrusted } from './untrusted.js';

const PAYROLL = { resource: 'payroll_import', flags: [] } as const;
const DOOR = { op: 'create', kind: 'payroll_import' } as const;

type Session = Awaited<ReturnType<typeof importService.getSession>>;

const fileText = (value: string | null | undefined, source: string) => untrusted(value ? scrub(value) : null, source);

/**
 * The session, if the caller may see it here. It must belong to the client
 * and to the company of this call. A session of a company the caller cannot
 * open (excluded, or outside a restricted key) answers as one that does not
 * exist, like the route; of a sibling they can open, it says so. In a file
 * with several companies a session tied to none is left to the app: nothing
 * says whose payroll it is.
 */
async function openSession(ctx: ToolContext, sessionId: string): Promise<Session> {
  const session = await importService.getSession(ctx.tenantId, sessionId);
  if (session.companyId === ctx.companyId) return session;
  if (!session.companyId) {
    if (ctx.readCompanyId === undefined) return session;
    throw new McpToolError('NO_COMPANY', 'This payroll import is not tied to a company, and this client file has several. Use the app for it. Nothing was changed.');
  }
  const open = coveredByKey(ctx.auth, await getUserCompanies(ctx.userId));
  if (!open.some((c) => c.id === session.companyId)) throw new McpToolError('NOT_FOUND', 'Import session not found');
  throw new McpToolError(
    'WRONG_COMPANY',
    `This payroll import belongs to another company in the same client file, not ${ctx.companyName}. `
      + 'Nothing was changed. Call the tool with that company\'s company_id (list_companies shows them).',
  );
}

const KIND: Record<string, string> = { employee_level: 'employee detail', prebuilt_je: 'ready-made journal entry', check_register: 'check register' };

const showSession = (s: Session) => ({
  id: s.id, status: s.status, kind: KIND[s.importMode] ?? s.importMode,
  provider: s.detectedProvider ? PROVIDER_DISPLAY_NAMES[s.detectedProvider] ?? s.detectedProvider : null,
  file_name: fileText(s.originalFilename, 'uploaded file name'),
  pay_period_start: s.payPeriodStart, pay_period_end: s.payPeriodEnd, check_date: s.checkDate,
  rows: s.rowCount, rows_with_errors: s.errorCount, uploaded_at: s.createdAt,
});

/** The ledger entries a session made: journal entries and its posted checks. */
async function postedEntries(ctx: ToolContext, session: Session) {
  const checks = await modeBService.getChecks(ctx.tenantId, session.id);
  const ids = [...new Set([...jeService.sessionEntryIds(session), ...checks.flatMap((c) => (c.posted && c.transactionId ? [c.transactionId] : []))])];
  const rows = ids.length === 0 ? [] : await db.select({
    id: transactions.id, companyId: transactions.companyId, date: transactions.txnDate, status: transactions.status, type: transactions.txnType,
    total: transactions.total, updatedAt: transactions.updatedAt,
  }).from(transactions).where(and(eq(transactions.tenantId, ctx.tenantId), inArray(transactions.id, ids))).orderBy(transactions.txnDate, transactions.id);
  return { checks, rows, foreign: rows.some((r) => r.companyId !== null && r.companyId !== ctx.companyId) };
}

// ─── Reading ────────────────────────────────────────────────────

practiceTool('list_payroll_imports', {
  title: 'Payroll imports',
  description: 'The payroll files imported for the company, newest first, with their status: uploaded, mapped, validated, failed (has errors), posted or cancelled (reversed). '
    + 'Reads only. A file is uploaded in the app.',
  input: {
    status: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.enum(['uploaded', 'mapped', 'validated', 'posted', 'failed', 'cancelled']).optional())
      .describe('Only imports with this status'),
    limit: optInt('How many (default 50)', 200), offset: offsetArg,
  },
  ...PAYROLL, mode: 'read',
  handler: async (p, ctx) => {
    // One company's sessions; in a one-company file also those tied to none.
    const r = await importService.listSessions(ctx.tenantId, {
      companyId: ctx.readCompanyId, status: p.status, limit: p.limit ?? 50, offset: p.offset ?? 0,
    });
    return { total: r.total, payroll_imports: r.data.map(showSession) };
  },
});

practiceTool('get_payroll_import', {
  title: 'Payroll import detail',
  description: 'One payroll import: its status and dates, the ledger entries it posted, how many payroll checks it holds and their total, and, '
    + 'for a ready-made journal entry file, which descriptions still need an account. Shows no employee names or pay. Reads only.',
  input: { payroll_import_id: id('The import, from list_payroll_imports') },
  ...PAYROLL, mode: 'read',
  handler: async (p, ctx) => {
    const MOST = 200;
    const session = await openSession(ctx, p.payroll_import_id);
    const { checks, rows } = await postedEntries(ctx, session);
    const mine = rows.filter((r) => r.companyId === null || r.companyId === ctx.companyId);
    const descriptions = session.importMode === 'prebuilt_je' ? await importService.getDescriptionMap(ctx.tenantId, session.id) : [];
    const chart = await accountsById(ctx, descriptions.flatMap((d) => (d.accountId ? [d.accountId] : [])));
    return {
      ...showSession(session),
      employee_detail_discarded: session.detailDiscardedAt !== null,
      total_entries: mine.length,
      entries: mine.slice(0, MOST).map((r) => ({ transaction_id: r.id, type: r.type, date: r.date, status: r.status })),
      checks: { count: checks.length, posted: checks.filter((c) => c.posted).length, total: total(checks.map((c) => c.amount)) },
      ...(session.importMode === 'prebuilt_je' ? {
        total_descriptions: descriptions.length,
        descriptions: descriptions.slice(0, MOST).map((d) => {
          const account = d.accountId ? chart.get(d.accountId) : undefined;
          return {
            description: fileText(d.sourceDescription, 'payroll file'), side: d.debitOrCredit,
            state: d.status, account_number: account?.number ?? null, account_name: account?.name ?? null,
          };
        }),
      } : {}),
    };
  },
});

practiceTool('validate_payroll_import', {
  title: 'Check a payroll import',
  description: 'Runs the app\'s checks on a payroll import that is not posted yet and lists the errors and warnings by row. '
    + 'It saves the outcome: the import becomes validated, or failed when there are errors. Nothing is posted and the file is not changed.',
  input: { payroll_import_id: id('The import, from list_payroll_imports'), limit: optInt('How many messages (default 100)', 500) },
  ...PAYROLL, mode: 'write', idempotent: true, simpleMode: DOOR,
  handler: async (p, ctx) => {
    const session = await openSession(ctx, p.payroll_import_id);
    // The check writes the status. On a posted or reversed import that would lose the fact that it was.
    if (session.status === 'posted' || session.status === 'cancelled') {
      throw new McpToolError('PAYROLL_NOT_OPEN', `This payroll import is ${session.status === 'posted' ? 'already posted' : 'reversed'}, so it cannot be checked again. Nothing was changed.`);
    }
    const r = await dispatchValidation(ctx.tenantId, session.id);
    const after = await importService.getSession(ctx.tenantId, session.id);
    await auditLog(ctx.tenantId, 'update', 'payroll_import_validate', session.id, { status: session.status }, { status: after.status, via: 'mcp' }, ctx.userId);
    const messages = [...r.messages].sort((a, b) => Number(b.severity === 'error') - Number(a.severity === 'error'));
    return {
      status: after.status, rows: r.totalRows, valid: r.validRows, with_warnings: r.warningRows, with_errors: r.errorRows,
      total_messages: messages.length,
      messages: messages.slice(0, p.limit ?? 100).map((m) => ({
        severity: m.severity, code: m.code, field: m.field, row: m.rowNumber ?? null, message: m.code === 'DUPLICATE_EMPLOYEE' ? 'The same employee appears on an earlier row too' : fileText(m.message, 'payroll file check'),
      })),
    };
  },
});

// ─── Account mappings ───────────────────────────────────────────

const LINE_TYPES = Object.values(PayrollLineType) as [PayrollLineType, ...PayrollLineType[]];

practiceTool('list_payroll_account_mappings', {
  title: 'Payroll account mappings',
  description: 'Which account each kind of payroll amount (gross wages, employer tax, each liability, payroll clearing) posts to for this company. '
    + 'A kind without an account stops a posting that needs it. Reads only.',
  input: {},
  ...PAYROLL, mode: 'read',
  handler: async (_p, ctx) => {
    const mapped = await importService.getAccountMappings(ctx.tenantId, ctx.companyId);
    const chart = await accountsById(ctx, mapped.map((m) => m.accountId));
    const saved = new Map(mapped.map((m) => [m.lineType, m.accountId]));
    return {
      total: LINE_TYPES.length,
      mappings: LINE_TYPES.map((t) => {
        const account = chart.get(saved.get(t) ?? '');
        return {
          line_type: t, label: PAYROLL_LINE_TYPE_LABELS[t],
          account: account ? { account_id: account.id, account_number: account.number, account_name: account.name } : null,
        };
      }),
    };
  },
});

practiceTool('set_payroll_account_mapping', {
  title: 'Map a payroll amount to an account',
  description: 'Sets the account one kind of payroll amount posts to in this company. It applies to payroll imports posted from now on; entries already posted do not change. '
    + 'The answer names the earlier account, so it can be put back.',
  input: { line_type: z.enum(LINE_TYPES).describe('The kind of amount, from list_payroll_account_mappings'), account_id: id('The account it posts to') },
  ...PAYROLL, mode: 'write', idempotent: true, simpleMode: DOOR,
  handler: async (p, ctx) => {
    const account = (await requireAccounts(ctx, [p.account_id])).get(p.account_id)!;
    if (!account.active) throw new McpToolError('ACCOUNT_INACTIVE', `${account.name} is inactive. Nothing was changed.`);
    const before = (await importService.getAccountMappings(ctx.tenantId, ctx.companyId)).find((m) => m.lineType === p.line_type);
    const previous = before ? (await accountsById(ctx, [before.accountId])).get(before.accountId) : undefined;
    await importService.saveAccountMappings(ctx.tenantId, ctx.companyId, { [p.line_type]: p.account_id }, ctx.userId);
    return {
      line_type: p.line_type, label: PAYROLL_LINE_TYPE_LABELS[p.line_type], account_id: account.id, account_number: account.number, account_name: account.name,
      previous_account: previous ? { account_id: previous.id, account_number: previous.number, account_name: previous.name } : null,
    };
  },
});

// ─── Posting and reversing ──────────────────────────────────────

/** Everything that would refuse the posting, checked before the preview is shown and again right before posting. */
async function checkPost(ctx: ToolContext, sessionId: string) {
  const session = await openSession(ctx, sessionId);
  if (session.importMode === 'check_register') {
    throw new McpToolError('USE_THE_APP', 'A check register is posted as checks, on the check register step in the app. Nothing was changed.');
  }
  if (session.status === 'posted') throw new McpToolError('PAYROLL_ALREADY_POSTED', 'This payroll import is already posted. Nothing was changed.');
  if (session.status !== 'validated') {
    throw new McpToolError('PAYROLL_NOT_READY', `This payroll import is ${session.status}. Only a validated import can be posted: run validate_payroll_import first. Nothing was changed.`);
  }
  await importService.checkDuplicateFileHash(ctx.tenantId, session);
  const { previews } = session.importMode === 'prebuilt_je'
    ? await modeBService.generateModeBJE(ctx.tenantId, session.id)
    : await jeService.generateJE(ctx.tenantId, session.id, { aggregationMode: 'summary' });
  jeService.assertPreviewsPostable(previews, session.importMode === 'prebuilt_je' ? 'descriptions' : 'mappings');
  await requireAccounts(ctx, previews.flatMap((e) => e.lines.map((l) => l.accountId!)));
  const dates = previews.map((e) => e.date);
  await assertOpenPeriod(ctx, dates);
  await assertNotSignedOff(ctx, dates);
  const overlaps = await jeService.checkPayrollPeriodOverlap(ctx.tenantId, session, dates);
  if (overlaps.length > 0) throw overlapRefused(overlaps);
  return { session, previews };
}

function overlapRefused(overlaps: ReadonlyArray<{ payPeriod: string }>): McpToolError {
  return new McpToolError(
    'PAYROLL_OVERLAP',
    `This payroll may already be in the books: ${overlaps.length} posted import(s) cover the same or nearby dates (${overlaps.slice(0, 3).map((o) => o.payPeriod).join('; ')}). `
      + 'Nothing was posted. Compare them in the app; if both are right, post this one there.',
  );
}

const showEntry = (e: PayrollJEPreview, fromFile: boolean) => ({
  date: e.date, total_debits: e.totalDebits, total_credits: e.totalCredits,
  lines: e.lines.map((l) => ({
    description: fromFile ? fileText(l.description, 'payroll file') : l.description,
    account_number: l.accountNumber, account_name: l.accountName, debit: amount(l.debit), credit: amount(l.credit),
  })),
});

practiceTwoStepTool('post_payroll_import', {
  title: 'Post a payroll import',
  description: 'Posts a validated payroll import to the general ledger: one summary journal entry per pay date, never one per employee. All entries post or none. '
    + 'It pays nobody and files nothing. Refused when the import is not validated, an account mapping is missing, an entry does not balance, a date is in a closed period, '
    + 'or a posted import covers the same dates. Entries per employee, department tags and check registers are posted in the app.',
  input: { payroll_import_id: id('The import, from list_payroll_imports') },
  ...PAYROLL, simpleMode: DOOR,
  preview: async (p, ctx) => {
    const { session, previews } = await checkPost(ctx, p.payroll_import_id);
    return {
      show: { payroll_import: showSession(session), entry_count: previews.length, entries: previews.map((e) => showEntry(e, session.importMode === 'prebuilt_je')) },
      state: { updated_at: session.updatedAt, token: jeService.previewTokenOf(previews) },
    };
  },
  handler: async (p, ctx) => {
    const { session, previews } = await checkPost(ctx, p.payroll_import_id);
    const opts = { previewToken: jeService.previewTokenOf(previews) };
    // forcePost stays false: the service looks for an overlap again, with the session locked.
    const result = session.importMode === 'prebuilt_je'
      ? await modeBService.postModeBJE(ctx.tenantId, session.id, ctx.userId, false, ctx.companyId, {}, opts)
      : await jeService.postJE(ctx.tenantId, session.id, ctx.userId, false, 'summary', ctx.companyId, {}, undefined, opts);
    if ('requiresConfirmation' in result) throw overlapRefused(result.overlaps);
    return { posted: true, entry_count: result.count, transaction_ids: result.journalEntryIds };
  },
});

/** The entries a reversal would void. The app may have posted some under another company of the file; those are not touched from here. */
async function checkReverse(ctx: ToolContext, sessionId: string) {
  const session = await openSession(ctx, sessionId);
  if (session.status !== 'posted') {
    throw new McpToolError('PAYROLL_NOT_POSTED', `Only a posted payroll import can be reversed; this one is ${session.status}. Nothing was changed.`);
  }
  const { rows, foreign } = await postedEntries(ctx, session);
  if (foreign) {
    throw new McpToolError('WRONG_COMPANY', 'Some entries of this payroll import were posted in another company of the client file. Reverse it in the app. Nothing was changed.');
  }
  const live = rows.filter((r) => r.status !== 'void' && r.status !== 'deleted');
  await assertOpenPeriod(ctx, live.map((r) => r.date));
  await assertNotSignedOff(ctx, live.map((r) => r.date));
  return { session, live, gone: rows.length - live.length };
}

practiceTwoStepTool('reverse_payroll_import', {
  title: 'Reverse a payroll import',
  description: 'Voids every ledger entry a posted payroll import made, its posted payroll checks included, with reversing lines, and marks the import cancelled. All or none. '
    + 'Nothing is deleted, and no payment or tax filing is undone. The same file can then be imported again. Refused when an entry is in a closed period.',
  input: {
    payroll_import_id: id('The posted import, from list_payroll_imports'),
    reason: z.string().trim().min(1).max(500).describe('Why it is reversed (kept in the audit trail)'),
  },
  ...PAYROLL, destructive: true, simpleMode: DOOR,
  preview: async (p, ctx) => {
    const { session, live, gone } = await checkReverse(ctx, p.payroll_import_id);
    return {
      show: {
        payroll_import: showSession(session), entries_to_void: live.length, entries_already_void: gone,
        entries: live.slice(0, 200).map((r) => ({ transaction_id: r.id, type: r.type, date: r.date })),
      },
      state: { updated_at: session.updatedAt, entries: live.map((r) => [r.id, r.updatedAt]) },
    };
  },
  handler: async (p, ctx) => {
    const { session } = await checkReverse(ctx, p.payroll_import_id);
    const result = await jeService.reverseJE(ctx.tenantId, session.id, p.reason, ctx.userId);
    return { reversed: true, entries_voided: result.reversed, transaction_ids: result.journalEntryIds };
  },
});

