// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { expectStamp, expectItemStamps } from '../services/stale-context.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { can } from '@kis-books/shared';
import { createAccountSchema, updateAccountSchema, accountFiltersSchema, mergeAccountsSchema, bulkUpdateAccountsSchema, importAccountsSchema } from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { requireResource, resolvePermissionsForRequest } from '../middleware/permission.js';
import { requireTenantCapability } from '../middleware/firm-capabilities.js';
import { companyContext, importFenceForTenantLists } from '../middleware/company.js';
import { db } from '../db/index.js';
import { firms, firmUsers, tenantFirmAssignments } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { closingPasswordLimiter } from '../middleware/closing-password-limiter.js';
import { lockContextMiddleware } from '../services/lock-context.js';
import { idempotent } from '../middleware/idempotent.js';
import * as accountsService from '../services/accounts.service.js';
import { aiOriginOf } from '../services/ai-origin.js';
import { agentReadCompany } from '../services/principal-context.js';
import * as registerService from '../services/register.service.js';
import { parseLimit, parseOffset } from '../utils/pagination.js';

export const accountsRouter = Router();
accountsRouter.use(authenticate);

// Creating an account (the "+ Add" in every account dropdown) is open to
// the firm that keeps these books, whatever the member's role — firm staff
// set up categories on the fly while entering work. Everyone else needs
// the Chart of Accounts write permission, as for every other mutation.
async function canCreateAccount(req: Request, _res: Response, next: NextFunction) {
  if (req.isSuperAdmin) return next();
  if (can(await resolvePermissionsForRequest(req), 'accounts', 'update')) return next();
  const [member] = await db
    .select({ id: firmUsers.id })
    .from(firmUsers)
    .innerJoin(firms, eq(firms.id, firmUsers.firmId))
    .innerJoin(tenantFirmAssignments, eq(tenantFirmAssignments.firmId, firmUsers.firmId))
    .where(and(
      eq(firmUsers.userId, req.userId),
      eq(firmUsers.isActive, true),
      eq(firms.isActive, true),
      eq(tenantFirmAssignments.tenantId, req.tenantId),
      eq(tenantFirmAssignments.isActive, true),
    ))
    .limit(1);
  if (member) return next();
  throw AppError.forbidden('You do not have permission for this feature', 'PERMISSION_DENIED');
}

// Registered before the router-wide guard so a firm member without the
// accounts permission still reaches the create handler.
// Tagged for the MCP accept check (U-300): accepting an AI's new account needs the accounts right (stricter than the
// route, which also lets firm staff in; never looser). Without the tag no person could accept, reject or stop one.
accountsRouter.post('/', Object.assign(canCreateAccount, { resourceGuard: 'accounts' as const }), importFenceForTenantLists, idempotent({
  successStatus: 201,
  replay: async (req, entity) => ({ account: await accountsService.getById(req.tenantId, entity!.id) }),
}), validate(createAccountSchema), async (req, res) => {
  const account = await accountsService.create(req.tenantId, req.body, req.userId);
  res.status(201).json({ account });
});

accountsRouter.use(requireResource('accounts'));
accountsRouter.use(importFenceForTenantLists); // U-310; P35.1 review E-M4: after the permission guard, so only a caller with the right sees the running batch.

accountsRouter.get('/', async (req, res) => {
  const filters = accountFiltersSchema.parse(req.query);
  // company-scope-v2: an AI connection lists its company's and the shared accounts; people the whole chart.
  const result = await accountsService.list(req.tenantId, filters, agentReadCompany(req));
  res.json(result);
});

accountsRouter.get('/export', async (req, res) => {
  const csv = await accountsService.exportToCsv(req.tenantId);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="chart-of-accounts.csv"');
  res.send(csv);
});

accountsRouter.post('/import', validate(importAccountsSchema), async (req, res) => {
  const result = await accountsService.importFromCsv(req.tenantId, req.body, req.userId);
  res.status(201).json(result);
});

// Inventory accounts (inventory-account-v1, U-156): the note of the account write routes.
const INVENTORY_ACCOUNT_NOTE = 'An account inventory needs (the inventory asset account, or an asset, COGS or expense account an inventory '
  + 'item names: an active item, or an inactive one with stock movements) can not be made inactive, deleted, merged away or change its type: '
  + '409 ACCOUNT_IN_USE (details.accountId or details.itemIds).';

const MERGED_ACCOUNT_NOTE = 'A merged account (mergedIntoId set, account-merge-guard-v1) can not be made active again, and no '
  + 'account can be moved under it: 409 ACCOUNT_MERGED, details {accountId, mergedInto {id, accountNumber, name}}.';

// Account merge (account-merge-v1, U-31): the source's postings and every
// reference move to the target in one transaction. A moved line dated on or
// before the closing date makes it a closed-period edit (U-47): 423
// TB_PERIOD_LOCKED without `closingPassword`, 403 CLOSING_PASSWORD_INVALID
// when wrong (rate limited, 429); nothing changes either way.
const mergeAccountsBodyDoc = mergeAccountsSchema.extend({
  closingPassword: z.string().optional().describe('closing-date password (closing-password-v1); needed when a moved transaction is in a closed period; never stored or echoed'),
});

accountsRouter.post('/merge', companyContext, idempotent({
  successStatus: 200,
  // A replay without a stored body: the kept account as it is now.
  replay: async (req, entity) => ({ account: await accountsService.getById(req.tenantId, entity?.id ?? String(req.body?.targetId ?? '')) }),
}), expectItemStamps('accounts', 'refuse'), closingPasswordLimiter, lockContextMiddleware, validate(mergeAccountsSchema), describe({
  summary: 'Merge an account into another (moves postings and references; account-merge-v1)',
  description: 'account-merge-v1 (U-31): the source account\'s journal lines and every record that names it (defaults, items, '
    + 'bank rules, templates, budgets, saved reports, ...) move to the target in one transaction; both balances are '
    + 'recomputed from posted lines; the source is made inactive (name and number unchanged) and its mergedIntoId names the '
    + 'target (account-merge-guard-v1: a merged account takes no new postings or references and can not be made active, '
    + '409 ACCOUNT_MERGED {accountId, mergedInto {id, accountNumber, name}}). Response {account (the '
    + 'target), moved: {"<table>.<column>": n}, dropped: {"<table>.<column>": n} (source rows whose key the target already '
    + 'had; tax_est_account_treatment_splits.treatment_id counts the splits deleted with them), transactions: n, '
    + 'closedPeriodOverride: boolean}. moved may include report_definitions.skipped (saved reports left as they were) '
    + 'and fs_company_layouts.skipped (statement lines that keep the empty merged account because the layout already '
    + 'places the target). Budgets holding the source get version + 1. Idempotency-Key as idempotency-v1 (a replay sends the '
    + 'stored reply; only when none was stored, {account} alone). Refused '
    + 'before anything changes: the same account, '
    + 'different types, or one shared and one company account (400, ACCOUNT_MERGE_COMPANY); a bank or card register with '
    + 'any other kind, either way (400 ACCOUNT_MERGE_REGISTER); a target under the source (400 ACCOUNT_MERGE_DESCENDANT); '
    + 'an inactive target (409 ACCOUNT_MERGE_INACTIVE_TARGET); a built-in '
    + 'account on either side (409 ACCOUNT_MERGE_SYSTEM); a source with reconciliations, a bank connection, bank file '
    + 'imports or statements (409 ACCOUNT_MERGE_RECONCILED {uses}); a firm-wide rule naming the source (409 '
    + 'ACCOUNT_MERGE_FIRM_RULE); an inventory asset account as the target (409 ACCOUNT_IN_USE); one hidden and one not (409 '
    + 'ACCOUNT_MERGE_SENSITIVE). Closing date: 423 TB_PERIOD_LOCKED / 403 CLOSING_PASSWORD_INVALID. A transaction saved to '
    + `the source while the merge ran: 409 RETRY, nothing changed. ${INVENTORY_ACCOUNT_NOTE}`,
  body: mergeAccountsBodyDoc,
}), async (req, res) => {
  const result = await accountsService.merge(req.tenantId, req.body.sourceId, req.body.targetId, req.userId, req.companyId);
  res.json(result);
});

// Bulk inline edit (COA Bulk Edit table). Registered before the
// parameterized routes below so "bulk" is never captured as an :id.
accountsRouter.put('/bulk', expectItemStamps('accounts', 'drop'), validate(bulkUpdateAccountsSchema), describe({
  summary: 'Edit several accounts',
  description: `Response {updated, accounts}. ${INVENTORY_ACCOUNT_NOTE}`,
}), async (req, res) => {
  const updated = await accountsService.bulkUpdate(req.tenantId, req.body, req.userId);
  res.json({ updated: updated.length, accounts: updated });
});

// Sensitive accounts (U-33, sensitive-accounts-v1): only the company Admin
// (owner or super admin, team_management) marks or unmarks one.
const setSensitiveSchema = z.object({ isSensitive: z.boolean() }).strict();
// The writes by id keep to the request's company (security PR after A11): another company's account is 404.
accountsRouter.put('/:id/sensitive', companyContext, expectStamp('accounts'), requireTenantCapability('team_management', 'Only the Admin can mark accounts sensitive'),
  validate(setSensitiveSchema), describe({
    summary: 'Mark or unmark an account sensitive',
    description: 'Body {isSensitive}. Response {account}. Admin only (owner or super admin): 403 OWNER_REQUIRED otherwise. '
      + 'A sensitive account and its sub-accounts are hidden from users without the sensitive_accounts right. '
      + 'Idempotent: setting the current value changes nothing and writes no audit row; otherwise one audit row '
      + '(entity account, action update, before/after {isSensitive}). Marking a bank or credit card account, or a built-in '
      + 'account (A/R, A/P, undeposited funds, payments clearing, retained earnings, opening balances, sales tax payable, '
      + 'customer deposits, unapplied receipts, inventory asset, suspense) is 422 SENSITIVE_NOT_ALLOWED; unmarking is always '
      + 'allowed. PUT /accounts/:id and /accounts/bulk ignore isSensitive.',
  }), async (req, res) => {
    const account = await accountsService.setSensitive(req.tenantId, req.params['id']!, req.body.isSensitive, req.userId, req.companyId);
    res.json({ account });
  });

accountsRouter.get('/:id', describe({
  summary: 'Get an account',
  description: 'Response {account}. account.mergedIntoId (account-merge-guard-v1): the account it was merged into, else null. mcp-pra3-v1: createdByAi, createdByAiAt, createdByAiAccepted and aiUnreviewed (an AI connection '
    + 'created it and no person has saved it since), from the audit trail.',
}), async (req, res) => {
  // company-scope-v2: another company's account is 404 for an AI connection.
  const account = await accountsService.getById(req.tenantId, req.params['id']!, agentReadCompany(req));
  res.json({ account: { ...account, ...(await aiOriginOf(req.tenantId, 'account', req.params['id']!)) } });
});

accountsRouter.put('/:id', companyContext, idempotent({
  successStatus: 200,
  replay: async (req) => ({ account: await accountsService.getById(req.tenantId, req.params['id']!) }),
}), expectStamp('accounts'), validate(updateAccountSchema), describe({
  summary: 'Edit an account',
  description: `Response {account}. ${MERGED_ACCOUNT_NOTE} ${INVENTORY_ACCOUNT_NOTE}`,
}), async (req, res) => {
  const account = await accountsService.update(req.tenantId, req.params['id']!, req.body, req.userId, req.companyId);
  res.json({ account });
});

accountsRouter.delete('/:id', companyContext, expectStamp('accounts'), describe({
  summary: 'Make an account inactive',
  description: `Response {account}. ${INVENTORY_ACCOUNT_NOTE}`,
}), async (req, res) => {
  const account = await accountsService.deactivate(req.tenantId, req.params['id']!, req.userId, req.companyId);
  res.json({ account });
});

accountsRouter.get('/:id/ledger', async (req, res) => {
  const result = await accountsService.getAccountLedger(req.tenantId, req.params['id']!, {
    limit: parseLimit(req.query['limit']),
    offset: parseOffset(req.query['offset']),
  }, agentReadCompany(req));
  res.json(result);
});

// Money filter values stay as strings end-to-end so we never lose
// precision through a JS-number round-trip against the decimal(19,4)
// column. The pattern below tolerates `123`, `123.45`, `123.4567`,
// and rejects anything else (incl. exponent / signs / NaN tricks).
const MONEY_FILTER_RE = /^\d+(\.\d{1,4})?$/;
function safeMoneyFilter(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  return MONEY_FILTER_RE.test(raw) ? raw : undefined;
}

// A tag filter must be a uuid; anything else is a 400 rather than a
// silently ignored filter (the bind would fail in PostgreSQL anyway).
const TAG_ID = z.string().uuid();
function tagIdFilter(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parsed = TAG_ID.safeParse(raw);
  if (!parsed.success) throw AppError.badRequest('tag_id must be a tag id', 'VALIDATION_ERROR');
  return parsed.data;
}

// `?exact=1` / `?exact=true` (capability register-exact-v1): money as
// decimal strings. Anything else keeps the historical JSON numbers.
function exactRequested(raw: unknown): boolean {
  return raw === '1' || raw === 'true';
}

// OpenAPI documentation for the register routes (U-04 describe()).
const registerMoney = z.union([z.number(), z.string()])
  .describe('JSON number by default; a decimal string with four decimals when exact=1');
const registerQuery = z.object({
  start_date: z.string().optional().describe('YYYY-MM-DD; default 90 days before today (server UTC)'),
  end_date: z.string().optional().describe('YYYY-MM-DD; default today (server UTC)'),
  txn_type: z.string().optional(),
  payee: z.string().optional(),
  search: z.string().optional(),
  reconciled: z.enum(['all', 'cleared', 'reconciled', 'uncleared']).optional()
    .describe('matches reconciliationStatus exactly; all or absent = no filter'),
  tag_id: z.string().uuid().optional().describe('transactions with this tag on any line'),
  min_amount: z.string().optional(),
  max_amount: z.string().optional(),
  include_void: z.enum(['true', 'false']).optional(),
  sort_by: z.enum(['date', 'amount', 'type', 'ref_no']).optional(),
  sort_dir: z.enum(['asc', 'desc']).optional(),
  page: z.string().optional(),
  per_page: z.string().optional().describe('at most 200'),
  exact: z.enum(['1', 'true']).optional().describe('money as decimal strings (register-exact-v1)'),
});
const registerResponse = z.object({
  account: z.object({
    id: z.string(), name: z.string(), accountType: z.string(),
    detailType: z.string().nullable(), accountNumber: z.string().nullable(),
  }),
  balanceForward: registerMoney.describe('balance before start_date (posted only, unfiltered)'),
  endingBalance: registerMoney.describe('balance at end_date (posted only, unfiltered)'),
  filtersApplied: z.record(z.unknown()),
  pagination: z.object({ page: z.number(), perPage: z.number(), totalRows: z.number(), totalPages: z.number() }),
  allowedEntryTypes: z.array(z.string()),
  lines: z.array(z.object({
    lineId: z.string(), transactionId: z.string(), txnType: z.string(),
    txnNumber: z.string().nullable(), checkNumber: z.number().nullable(), txnDate: z.string(),
    payeeName: z.string().nullable(), contactId: z.string().nullable(),
    accountName: z.string().nullable(), accountId: z.string().nullable(),
    categoryName: z.string().nullable(), categoryAccountId: z.string().nullable(),
    memo: z.string().nullable(),
    payment: registerMoney.nullable(), deposit: registerMoney.nullable(),
    runningBalance: registerMoney.describe('account balance after this line, independent of filters'),
    reconciliationStatus: z.enum(['cleared', 'reconciled', 'uncleared']),
    hasAttachments: z.boolean(), hasSplits: z.boolean(), isEditable: z.boolean(), status: z.string(),
  })),
});

accountsRouter.get('/:id/register', describe({
  summary: 'Account register',
  query: registerQuery,
  response: registerResponse,
}), async (req, res) => {
  const q = req.query as Record<string, string>;
  // Narrow query-string casts to specific union types so the service
  // gets a typed value instead of an `any`. Invalid strings collapse to
  // undefined (the service treats undefined as "no filter"). The literal
  // sets here must match the registerService.getRegister signature.
  const reconciledOptions = ['all', 'cleared', 'reconciled', 'uncleared'] as const;
  type ReconciledFilter = (typeof reconciledOptions)[number];
  const reconciled: ReconciledFilter | undefined =
    (reconciledOptions as readonly string[]).includes(q['reconciled'] ?? '')
      ? (q['reconciled'] as ReconciledFilter)
      : undefined;
  const sortByOptions = ['type', 'date', 'amount', 'ref_no'] as const;
  type SortBy = (typeof sortByOptions)[number];
  const sortBy: SortBy | undefined = (sortByOptions as readonly string[]).includes(q['sort_by'] ?? '')
    ? (q['sort_by'] as SortBy)
    : undefined;
  const sortDir: 'asc' | 'desc' | undefined =
    q['sort_dir'] === 'asc' || q['sort_dir'] === 'desc' ? q['sort_dir'] : undefined;
  const result = await registerService.getRegister(req.tenantId, req.params['id']!, {
    startDate: q['start_date'],
    endDate: q['end_date'],
    txnType: q['txn_type'],
    payee: q['payee'],
    search: q['search'],
    reconciled,
    minAmount: safeMoneyFilter(q['min_amount']),
    maxAmount: safeMoneyFilter(q['max_amount']),
    includeVoid: q['include_void'] === 'true',
    sortBy,
    sortDir,
    page: q['page'] ? parseInt(q['page']) : undefined,
    perPage: q['per_page'] ? parseInt(q['per_page']) : undefined,
    tagId: tagIdFilter(q['tag_id']),
    exact: exactRequested(q['exact']),
  }, agentReadCompany(req)); // company-scope-v2: an AI connection sees its company's and company-less entries only
  res.json(result);
});

accountsRouter.get('/:id/register/summary', describe({
  summary: 'Account register summary',
  query: z.object({
    end_date: z.string().optional().describe('YYYY-MM-DD: endingBalance and clearedBalance through this date; default all dates'),
    exact: z.enum(['1', 'true']).optional().describe('money as decimal strings (register-exact-v1)'),
  }),
  response: z.object({
    currentBalance: registerMoney.describe('the stored account balance'),
    endingBalance: registerMoney.describe('posted balance through end_date, unfiltered, natural sign'),
    clearedBalance: registerMoney.describe('part of endingBalance whose lines are cleared in a reconciliation'),
    asOfDate: z.string().nullable(),
    unclearedCount: z.number(),
    lastReconciliationDate: z.string().nullable(),
    transactionsThisPeriod: z.number(),
  }),
}), async (req, res) => {
  const q = req.query as Record<string, string>;
  const endDate = q['end_date'] || undefined;
  if (endDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw AppError.badRequest('end_date must be YYYY-MM-DD', 'VALIDATION_ERROR');
  }
  const result = await registerService.getRegisterSummary(req.tenantId, req.params['id']!, {
    exact: exactRequested(q['exact']),
    endDate,
  }, agentReadCompany(req));
  res.json(result);
});
