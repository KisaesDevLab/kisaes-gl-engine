// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { expectStamp } from '../services/stale-context.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import {
  createJournalEntrySchema, createExpenseSchema, createTransferSchema,
  createDepositSchema, createCashSaleSchema, createCreditMemoSchema,
  createCustomerRefundSchema, voidTransactionSchema, deleteTransactionSchema, transactionFiltersSchema,
  bulkUpdateTransactionsSchema, transactionRangeReportSchema, dimensionEditSchema, can,
} from '@kis-books/shared';
import { authenticate, requireSessionAuth } from '../middleware/auth.js';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import * as reinstate from '../services/txn-reinstate.service.js';
import { requireResource, resolvePermissionsForRequest } from '../middleware/permission.js';
import { expensiveOpLimiter } from '../middleware/expensive-op-limiter.js';
import { companyContext } from '../middleware/company.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { idempotent } from '../middleware/idempotent.js';
import { apDocumentPermission, apDocumentResource } from '../middleware/ap-document-permission.js';
import * as ledger from '../services/ledger.service.js';
import * as dimensionEdit from '../services/dimension-edit.service.js';
import { DIMENSION_EDIT_TYPES } from '../services/dimension-edit.service.js';
import { txnResource } from '../services/templates/permissions.js';
import * as pdfService from '../services/pdf.service.js';
import * as emailService from '../services/email.service.js';
import * as journalEntryService from '../services/journal-entry.service.js';
import { AppError } from '../utils/errors.js';
import { lockContextMiddleware } from '../services/lock-context.js';
import { closingPasswordLimiter } from '../middleware/closing-password-limiter.js';
import * as expenseService from '../services/expense.service.js';
import * as transferService from '../services/transfer.service.js';
import * as depositService from '../services/deposit.service.js';
import * as cashSaleService from '../services/cash-sale.service.js';
import * as creditMemoService from '../services/credit-memo.service.js';
import * as customerRefundService from '../services/customer-refund.service.js';
import * as attachmentService from '../services/attachment.service.js';
import * as transactionReport from '../services/transaction-report.service.js';
import * as transactionActivity from '../services/transaction-activity.service.js';
import * as txnListExport from '../services/transaction-list-export.service.js';
import { auditLog } from '../middleware/audit.js';
import * as featureFlags from '../services/feature-flags.service.js';
import { INVENTORY_ROUTE_NOTE } from '../services/inventory-costing.service.js';
import { inventoryWarningsContext } from '../services/inventory-warnings-context.js';
import { copyingStoredDocument, parseEditBody } from '../services/stored-subcent.js';
import { HISTORICAL_EDIT_NOTE, HISTORICAL_EXPENSE_EDIT_NOTE, SOURCE_NOTE, recordResponseDoc } from '../services/imports/historical-lock.js';

export const transactionsRouter = Router();
transactionsRouter.use(authenticate);
// NEGATIVE_STOCK warnings of the costing walk on the reply (U-158).
transactionsRouter.use(inventoryWarningsContext);
transactionsRouter.use(companyContext);
transactionsRouter.use(requireResource('transactions'));
// Closed-period actor context (TB ADR-TB-04): carries userType +
// overrideConfirmed and the closing-date password (U-15) into the ledger
// choke point without threading it through every posting-service
// signature. The limiter counts failed password attempts and must see the
// body before lockContextMiddleware strips the password from it.
transactionsRouter.use(closingPasswordLimiter);
transactionsRouter.use(lockContextMiddleware);

// Idempotency-Key (idempotency-v1, U-18) on create, edit, void and delete.
// The readers replay the record as it is now, in the route's shape, when
// no stored response is left (the settle failed or the body was too big).
const keyedCreate = idempotent({
  successStatus: 201,
  replay: async (req, entity) => ({ transaction: await ledger.getTransaction(req.tenantId, entity!.id, req.companyId) }),
});
// DELETE answers {transaction, reopenedDrafts} (U-180); a replay without a stored body can't tell which drafts it reopened.
const keyedDelete = idempotent({
  successStatus: 200,
  replay: async (req) => ({ transaction: await ledger.getTransaction(req.tenantId, req.params['id']!, req.companyId), reopenedDrafts: [] }),
});

const keyedById = idempotent({
  successStatus: 200,
  replay: async (req) => ({ transaction: await ledger.getTransaction(req.tenantId, req.params['id']!, req.companyId) }),
});

transactionsRouter.get('/', describe({
  summary: 'List transactions',
  description: 'Rows carry `isAdjusting` and `reversesTransactionId` (je-adjusting-v1, je-reversing-v1); `adjusting=include|exclude|only` filters adjusting entries.',
  query: transactionFiltersSchema,
}), async (req, res) => {
  const filters = transactionFiltersSchema.parse(req.query);
  const result = await ledger.listTransactions(req.tenantId, filters, req.companyId);
  res.json(result);
});

// Transactions list → CSV / PDF. The WHOLE filtered + sorted list (every
// page, capped — see TXN_EXPORT_LIMITS), one row per transaction in the
// General Ledger's column layout. Same filters, tenant/company scope and
// permission (the router's requireResource('transactions')) as GET '/'.
// Paging params are accepted and ignored so the screen can pass its query
// string through unchanged. Static path, declared before '/:id'.
const transactionListExportSchema = transactionFiltersSchema
  .omit({ limit: true, offset: true, invoiceStatus: true })
  .extend({
    format: z.enum(['csv', 'pdf']),
    tz: z.string().max(64).optional(),
  });

transactionsRouter.get('/export', expensiveOpLimiter, async (req, res) => {
  const { limit: _l, offset: _o, ...query } = req.query;
  const parsed = transactionListExportSchema.safeParse(query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message ?? 'Invalid export filters');
  const { format, tz, ...filters } = parsed.data;
  const data = await txnListExport.buildTransactionListExport(req.tenantId, req.companyId, filters, format);

  // Metadata only — the filters asked for and what came back, never rows.
  await auditLog(req.tenantId, 'download', 'transaction_list_export', null, null, {
    format, rowCount: data.rows.length, matched: data.matched, truncated: data.truncated, companyId: req.companyId, filters,
  }, req.userId);

  res.setHeader('X-Export-Row-Count', String(data.rows.length));
  res.setHeader('X-Export-Truncated', String(data.truncated));
  res.setHeader('Access-Control-Expose-Headers', 'X-Export-Row-Count, X-Export-Truncated, Content-Disposition');
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${txnListExport.exportFileName('csv')}"`);
    res.send(txnListExport.toTransactionListCsv(data));
    return;
  }
  const pdf = await txnListExport.toTransactionListPdf(data, { timeZone: tz });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${txnListExport.exportFileName('pdf')}"`);
  res.send(pdf);
});

// How a date-range Transaction Report will be split: the parts, each with
// its dates and counts, so the screen can offer one link per part. Cheap —
// list query plus two attachment counts, no rendering.
transactionsRouter.get('/report-plan', async (req, res) => {
  const parsed = transactionRangeReportSchema.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message ?? 'Invalid report filters');
  const { part: _part, ...filters } = parsed.data;
  const { plan } = await transactionReport.planTransactionRangeReport(req.tenantId, filters, req.companyId);
  res.json(plan);
});

// Transaction Report for a date range: every matching transaction's block,
// several to a page, then their attachments. Static path, declared before
// '/:id' so "report.pdf" is not read as an id. Same limiter and the same
// attachment-permission rule as the single-transaction report below.
transactionsRouter.get('/report.pdf', expensiveOpLimiter, async (req, res) => {
  const parsed = transactionRangeReportSchema.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message ?? 'Invalid report filters');
  const perms = await resolvePermissionsForRequest(req);
  const report = await transactionReport.generateTransactionRangeReportPdf(req.tenantId, parsed.data, {
    companyId: req.companyId,
    includeAttachments: can(perms, 'attachments', 'read'),
    userId: req.userId,
  });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${report.fileName}"`);
  res.setHeader('X-Report-Warnings', String(report.warnings.length));
  res.setHeader('Access-Control-Expose-Headers', 'X-Report-Warnings, Content-Disposition');
  res.send(report.buffer);
});

// Bulk-edit Payee / Category / Tag across selected transactions from the
// list view. Static path declared before the '/:id' routes so it isn't
// captured as an id.
transactionsRouter.post('/bulk-update', validate(bulkUpdateTransactionsSchema), describe({
  summary: 'Edit the payee, category or tag of several transactions',
  description: 'A selected transaction with inventory items (stock movements, inventory-costing-v1) is 409 INVENTORY_DOCUMENT '
    + '(details.transactionId): edit it on its own form.',
}), async (req, res) => {
  const result = await ledger.bulkUpdateTransactions(req.tenantId, req.body, req.userId, req.companyId);
  res.json(result);
});

// OpenAPI only: the request bodies this route takes for the register
// entry types ClientLedger posts (deposit, transfer, expense, journal
// entry). Validation stays per txnType in the handler; other types are
// documented elsewhere.
const closingPasswordDoc = z.string().optional().describe('closing-date password (closing-password-v1); never stored or echoed');
const registerEntryBodyDoc = z.discriminatedUnion('txnType', [
  createDepositSchema.extend({ txnType: z.literal('deposit'), closingPassword: closingPasswordDoc }),
  createTransferSchema.extend({ txnType: z.literal('transfer'), closingPassword: closingPasswordDoc }),
  createExpenseSchema.extend({ txnType: z.literal('expense'), closingPassword: closingPasswordDoc }),
  createJournalEntrySchema.extend({ txnType: z.literal('journal_entry'), closingPassword: closingPasswordDoc }),
]);

transactionsRouter.post('/', keyedCreate, describe({
  summary: 'Create a transaction (body per txnType; deposit, transfer, expense and journal entry documented)',
  description: INVENTORY_ROUTE_NOTE + ' ' + 'Response 201 `{transaction}`; a deposit adds `clearingWouldGoNegative` (boolean): true when Payments Clearing holds a net credit after posting. ' +
    'A journal entry (je-names-v1, je-number-v1, je-adjusting-v1, je-reversing-v1): every A/R or A/P line needs contactId (400 JE_AR_AP_NAME_REQUIRED), any number of such lines is allowed; ' +
    'with reverseOn the response carries `reversalTransactionId` and `reverseOn` of the reversing entry posted with it. ' +
    'A cash sale or credit memo (document-numbers-v1) adds `warnings` (duplicate-number warnings of a warnOnly request, else []); ' +
    'an idempotent replay (same Idempotency-Key) returns only `{transaction}`, without `warnings`: treat it as absent-safe.',
  body: registerEntryBodyDoc,
}), async (req, res) => {
  const { txnType, ...body } = req.body;
  let result;
  // Deposit warnings (clearingWouldGoNegative); empty for other types.
  let extra: Record<string, unknown> = {};

  switch (txnType) {
    case 'aje':
      // AJEs are created only through the TB module router, which is
      // firm-only and handles AJE numbering (rule TB3).
      throw AppError.badRequest('Adjusting journal entries are managed in the Trial Balance module', 'TB_AJE_ROUTE');
    case 'journal_entry':
      result = await journalEntryService.createJournalEntry(req.tenantId, createJournalEntrySchema.parse(body), req.userId, req.companyId);
      break;
    case 'expense':
      result = await expenseService.createExpense(req.tenantId, createExpenseSchema.parse(body), req.userId, req.companyId);
      break;
    case 'transfer':
      result = await transferService.createTransfer(req.tenantId, createTransferSchema.parse(body), req.userId, req.companyId);
      break;
    case 'deposit': {
      const deposit = await depositService.createDepositWithWarnings(req.tenantId, createDepositSchema.parse(body), req.userId, req.companyId);
      result = deposit.transaction;
      extra = { clearingWouldGoNegative: deposit.clearingWouldGoNegative };
      break;
    }
    case 'cash_sale':
    {
      const created = await cashSaleService.createCashSaleWithWarnings(req.tenantId, createCashSaleSchema.parse(body), req.userId, req.companyId);
      result = created.transaction;
      extra = { warnings: created.warnings };
      break;
    }
    case 'credit_memo':
    {
      const created = await creditMemoService.createCreditMemoWithWarnings(req.tenantId, createCreditMemoSchema.parse(body), req.userId, req.companyId);
      result = created.transaction;
      extra = { warnings: created.warnings };
      break;
    }
    case 'customer_refund':
      result = await customerRefundService.createCustomerRefund(req.tenantId, createCustomerRefundSchema.parse(body), req.userId, req.companyId);
      break;
    default:
      res.status(400).json({ error: { message: `Unknown transaction type: ${txnType}` } });
      return;
  }

  // Reassign any draft attachments to the newly created transaction
  if (req.body.draftAttachmentId && result?.id) {
    await attachmentService.reassignDraftAttachments(
      req.tenantId, req.body.draftAttachmentId, txnType, result.id, undefined, req.companyId,
    );
  }

  res.status(201).json({ transaction: result, ...extra });
});

transactionsRouter.put('/:id', apDocumentPermission('update'), keyedById, expectStamp('transactions'), describe({
  summary: 'Edit a transaction (body per txnType; deposit, transfer, expense and journal entry documented)',
  description: HISTORICAL_EDIT_NOTE + ' ' + HISTORICAL_EXPENSE_EDIT_NOTE + ' ' + 'imports-historical-typed-v2: an imported transfer (txnType transfer) '
    + 'takes the header-only edit: txnDate, fromAccountId (its credit line), toAccountId (its debit line) and amount (its total) sent back as stored; '
    + 'memo is written; anything else is 409 IMPORT_HISTORICAL_LOCKED {changed}. ' + INVENTORY_ROUTE_NOTE + ' ' + 'Response 200 `{transaction}`; a deposit adds `clearingWouldGoNegative` (boolean). A deposit edit on a transaction that is not a deposit is 404. ' +
    'A journal entry edit: reverseOn omitted keeps the automatic reversal on its stored date (re-posted there when the edit changes it), null removes it, ' +
    'a date moves or creates it; replacing or removing a reversal changed since it was created is 409 REVERSAL_EDITED. ' +
    'ledger-guards-v1: a deposit edit that sends a linked line (payment or vendor refund) back without its sourceTransactionId while keeping an unlinked line on that account is 409 DEPOSIT_LINKS_DROPPED (details.sourceTransactionIds); ' +
    'an expense edit of a printed check that changes its printed face (amount, payee, memo line, bank account, date) is 409 CHECK_PRINTED (details.checkNumber, printedAt, changedFields), edit it with PUT /checks/:id; ' +
    'a check keeps its own header tags. A finance-charge invoice keeps its client: a contactId change is 409 FINANCE_CHARGE_CLIENT_CHANGE; ' +
    'another invoice with a live payment or credit applied: 409 INVOICE_HAS_PAYMENTS (invoice-client-guard-v1). ' +
    'An entry cleared in a completed reconciliation keeps its date and balance-sheet lines: a change to either is 409 RECONCILED_TRANSACTION ' +
    '(details.action update, field txnDate | lines, reconciliationId, statementDate; reconcile-qa-v1).',
  body: registerEntryBodyDoc,
  params: z.object({ id: z.string().uuid() }),
}), async (req, res) => {
  const txnId = req.params['id']!;
  const { txnType, ...body } = req.body;
  let result;

  // An AJE can't be edited here — nor re-typed into an editable kind by
  // sending a different txnType against its id (rule TB3).
  const existingType = await ledger.getTransactionType(req.tenantId, txnId);
  if (txnType === 'aje' || existingType === 'aje') {
    throw AppError.badRequest('Adjusting journal entries are managed in the Trial Balance module', 'TB_AJE_ROUTE');
  }

  switch (txnType) {
    case 'journal_entry':
      result = await journalEntryService.updateJournalEntry(req.tenantId, txnId, parseEditBody(createJournalEntrySchema, body), req.userId, req.companyId);
      break;
    case 'expense':
      result = await expenseService.updateExpense(req.tenantId, txnId, parseEditBody(createExpenseSchema, body), req.userId, req.companyId);
      break;
    case 'transfer':
      result = await transferService.updateTransfer(req.tenantId, txnId, parseEditBody(createTransferSchema, body), req.userId, req.companyId);
      break;
    case 'deposit': {
      const deposit = await depositService.updateDepositWithWarnings(req.tenantId, txnId, parseEditBody(createDepositSchema, body), req.userId, req.companyId);
      res.json({ transaction: deposit.transaction, clearingWouldGoNegative: deposit.clearingWouldGoNegative });
      return;
    }
    case 'cash_sale':
    {
      const updated = await cashSaleService.updateCashSaleWithWarnings(req.tenantId, txnId, createCashSaleSchema.parse(body), req.userId, req.companyId);
      res.json({ transaction: updated.transaction, warnings: updated.warnings });
      return;
    }
    case 'customer_payment':
      // Customer payments keep their applications (U-132): edit them through PUT /payments/:id.
      res.status(400).json({ error: { message: 'Edit customer payments with PUT /api/v1/payments/:id', code: 'TXN_EDIT_UNSUPPORTED' } });
      return;
    default:
      res.status(400).json({ error: { message: `Editing ${txnType} transactions is not supported` } });
      return;
  }

  res.json({ transaction: result });
});

// U-342 (transaction-dimensions-v1): the permission of the stored type's own
// screen (an invoice needs invoices, a bill bills, a printed check checks...),
// never a type from the body; ahead of idempotent(), so a replay is checked too.
async function storedTypePermission(req: Request, _res: Response, next: NextFunction) {
  const id = req.params['id'] ?? '';
  if (z.string().uuid().safeParse(id).success) {
    const [row] = (await db.execute(sql`SELECT txn_type, print_status FROM transactions WHERE tenant_id = ${req.tenantId} AND id = ${id}`)).rows as Array<{ txn_type: string; print_status: string | null }>;
    if (row && !can(await resolvePermissionsForRequest(req), txnResource(row.txn_type, row.print_status), 'update')) {
      throw AppError.forbidden('You do not have permission for this feature', 'PERMISSION_DENIED');
    }
  }
  next();
}

// The stale stamp is required here (the edit runs on a document the caller read).
function requireStampField(req: Request, _res: Response, next: NextFunction) {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || typeof body['expectedUpdatedAt'] !== 'string') {
    throw AppError.badRequest('expectedUpdatedAt is required: the transaction\'s updatedAt as you read it', 'VALIDATION_ERROR', { path: 'expectedUpdatedAt' });
  }
  next();
}

transactionsRouter.patch('/:id/dimensions', storedTypePermission, keyedById, requireStampField, expectStamp('transactions'), validate(dimensionEditSchema), describe({
  summary: 'Change only the tags and custom line values of a transaction (transaction-dimensions-v1)',
  description: 'U-342. Body {expectedUpdatedAt (required), tagIds?, projectId?, lines: [{lineId, tagId?, customValues?, projectId?}], overrideConfirmed?}; '
    + 'closingPassword, as on every edit. Strict, so every other field is 400. Writes only the given lines in place (ids from GET stay valid): '
    + 'tagId (null clears), customValues (the line\'s whole map, null clears; checked as a full edit). Nothing that posts changes '
    + '(accounts, amounts, dates, contacts, lines, tax rows, applications, billable links, costing, reconciliation), so it works on '
    + 'paid, reconciled, deposited and inventory documents. Types: ' + DIMENSION_EDIT_TYPES.join(', ') + '; any other is 400 '
    + 'DIMENSION_EDIT_UNSUPPORTED, an AJE 400 TB_AJE_ROUTE; customValues on a deposit and tagIds on a type whose header tags come from '
    + 'its lines (all but invoices, sales receipts, credit memos and printed checks) are 400 DIMENSION_EDIT_UNSUPPORTED. Editable lines: '
    + 'the form lines GET shows (not A/R, A/P, Sales Tax Payable, a deposit\'s or sales document\'s head, a check\'s pay-from, derived '
    + 'costing lines or void reversals) and an invoice\'s billed-cost lines; any other line id is 400 VALIDATION_ERROR. A billed '
    + 'cost\'s markup line follows its cost line; derived costing lines take the tag of their movement\'s first item line. '
    + 'tagIds replaces the header-only tags. A void transaction is 400; deleted or another company\'s is 404; stale 409 STALE. '
    + 'The closing date applies to the transaction\'s date (closing-date password, audited override; AI connections 423). '
    + 'projects-v1: projectId (a sales document\'s project, null clears; written on every line) and lines[].projectId (other types; '
    + 'a line with no contact takes the project\'s customer, another contact is 400 PROJECT_CUSTOMER_MISMATCH; a newly chosen inactive '
    + 'project 400 PROJECT_INACTIVE; a billed cost whose project differs from its invoice\'s 400 PROJECT_MISMATCH, none stays allowed); '
    + 'derived costing lines follow their item line\'s project. '
    + 'Imported history (U-322): tags are written; customValues or a projectId is 409 IMPORT_HISTORICAL_LOCKED {changed}. Needs the stored type\'s '
    + 'own permission. Audited (via dimension_edit, each changed line before and after). Response 200 {transaction}.',
  body: dimensionEditSchema,
  params: z.object({ id: z.string().uuid() }),
  response: recordResponseDoc('transaction'),
}), async (req, res) => {
  const txn = await dimensionEdit.editDimensions(req.tenantId, req.params['id']!, req.body, req.userId, req.companyId);
  res.json({ transaction: txn });
});

transactionsRouter.get('/:id/pdf', async (req, res) => {
  const pdf = await pdfService.generateInvoicePdf(req.tenantId, req.params['id']!);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="receipt-${req.params['id']}.pdf"`);
  res.send(pdf);
});

const txnIdParam = z.string().uuid();

// Everything directly tied to this transaction: payments applied to a bill,
// bills a payment paid, and the invoice-side equivalents.
transactionsRouter.get('/:id/related', async (req, res) => {
  const parsed = txnIdParam.safeParse(req.params['id']);
  if (!parsed.success) throw AppError.badRequest('Invalid transaction id');
  res.json(await transactionReport.getRelatedTransactions(req.tenantId, parsed.data, req.companyId));
});

// Activity card: everything recorded about this transaction, oldest first
// (created / edited / voided, the bank-feed item it came from, review marks,
// attachments, review findings, client questions).
transactionsRouter.get('/:id/activity', async (req, res) => {
  const parsed = txnIdParam.safeParse(req.params['id']);
  if (!parsed.success) throw AppError.badRequest('Invalid transaction id');
  const events = await transactionActivity.getTransactionActivity(req.tenantId, parsed.data, req.companyId);
  res.json({ events });
});

// ?activity=1 adds each transaction's activity log under its block; ?tz=
// is the viewer's IANA zone for the activity times (invalid → UTC).
const singleReportQuery = z.object({
  activity: z.string().optional(),
  tz: z.string().max(64).optional(),
}).passthrough();

// Transaction Report: summary of this transaction and everything linked to
// it, followed by their attachments. Launches Chromium, hence the limiter.
transactionsRouter.get('/:id/report.pdf', expensiveOpLimiter, async (req, res) => {
  const parsed = txnIdParam.safeParse(req.params['id']);
  if (!parsed.success) throw AppError.badRequest('Invalid transaction id');
  // The report embeds the attachments themselves, so reading transactions
  // is not enough to get them: without attachment access it is summary-only.
  const perms = await resolvePermissionsForRequest(req);
  const q = singleReportQuery.parse(req.query);
  const report = await transactionReport.generateTransactionReportPdf(req.tenantId, parsed.data, {
    companyId: req.companyId,
    includeAttachments: can(perms, 'attachments', 'read'),
    userId: req.userId,
    includeActivity: q.activity === '1' || q.activity === 'true',
    timeZone: q.tz,
  });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${report.fileName}"`);
  res.setHeader('X-Report-Warnings', String(report.warnings.length));
  res.setHeader('Access-Control-Expose-Headers', 'X-Report-Warnings, Content-Disposition');
  res.send(report.buffer);
});

// U-301 (txn-reinstate-v1): which transactions can never be reinstated, and
// the refusals that depend on the transaction. Static path, before '/:id'.
transactionsRouter.get('/reinstate-support', describe({
  summary: 'What reinstate refuses (txn-reinstate-v1)',
  description: 'Response {unsupportedTypes: [{txnType, reason}], conditions: [{code, reason, text}]}: the transaction types POST '
    + '/transactions/{id}/reinstate always refuses (409 REINSTATE_UNSUPPORTED {reason: type}), and the refusals that depend on the '
    + 'transaction (code and details.reason). A type not listed can be reinstated unless a condition applies.',
}), (_req, res) => {
  res.json(reinstate.reinstateSupport());
});

transactionsRouter.get('/:id', describe({
  summary: 'Get a transaction (journal entry, deposit, check, expense, transfer and any other kind) with its lines',
  description: `Response {transaction}. ${SOURCE_NOTE}`,
  params: z.object({ id: z.string().uuid() }),
  response: recordResponseDoc('transaction'),
}), async (req, res) => {
  // An id that is not a uuid names no transaction: 404, not a database error.
  if (!z.string().uuid().safeParse(req.params['id']).success) throw AppError.notFound('Transaction not found');
  const txn = await transactionReport.getTransactionDetail(req.tenantId, req.params['id']!, req.companyId);
  res.json({ transaction: txn });
});

// The AJE rules of void run as middleware ahead of idempotent(), so a
// replay of a void is refused exactly like a first attempt (U-18).
async function voidAjeGuard(req: Request, _res: Response, next: NextFunction) {
  // AJE lifecycle is firm-only regardless of ledger permissions (TB3):
  // client-type users never touch it, staff can void here or via /tb.
  const voidType = await ledger.getTransactionType(req.tenantId, req.params['id']!);
  if (voidType === 'aje' && req.userType === 'client') {
    throw AppError.forbidden('Adjusting journal entries are managed by your accounting firm', 'TB_AJE_ROUTE');
  }
  // With TRIAL_BALANCE_V1 off the whole AJE lifecycle is absent (as on
  // /tb), so an AJE can't be voided through this route either.
  if (voidType === 'aje' && !(await featureFlags.isEnabled(req.tenantId, 'TRIAL_BALANCE_V1'))) {
    throw AppError.badRequest('Adjusting journal entries are managed in the Trial Balance module', 'TB_AJE_ROUTE');
  }
  next();
}

transactionsRouter.post('/:id/void', voidAjeGuard, apDocumentPermission('update'), keyedById, validate(voidTransactionSchema), describe({ summary: 'Void a transaction', description: INVENTORY_ROUTE_NOTE }), async (req, res) => {
  // A/P documents keep their sub-ledger right here too (ap-edit-v1, review
  // B1): a bill or vendor credit with anything applied is 409
  // BILL_HAS_PAYMENTS / CREDIT_APPLIED; a bill payment is voided with its
  // applications (the bills and credits it settled reopen). A transaction
  // of another company is 404 (review M3). An entry cleared in a completed
  // reconciliation is 409 RECONCILED_TRANSACTION {action: 'void',
  // reconciliationId, statementDate} (reconcile-qa-v1, U-195).
  await ledger.voidTransaction(req.tenantId, req.params['id']!, req.body.reason, req.userId, {
    expectedUpdatedAt: req.body.expectedUpdatedAt, companyId: req.companyId,
  });
  const txn = await ledger.getTransaction(req.tenantId, req.params['id']!, req.companyId);
  res.json({ transaction: txn });
});

// Reinstate (U-301, txn-reinstate-v1): a person puts a voided or deleted
// transaction back. The permissions of the void (a void transaction) or of
// the delete (a deleted one) run ahead of idempotent(), so a replay is
// checked too; AI connections never reach it (MCP_AGENT_REFUSED) and an API
// key is refused (SESSION_AUTH_REQUIRED).
async function reinstatePermission(req: Request, _res: Response, next: NextFunction) {
  const id = req.params['id'] ?? '';
  if (z.string().uuid().safeParse(id).success) {
    const [row] = (await db.execute(sql`SELECT txn_type, status FROM transactions WHERE tenant_id = ${req.tenantId} AND id = ${id}`)).rows as Array<{ txn_type: string; status: string }>;
    const resource = apDocumentResource(row?.txn_type);
    if (resource && !can(await resolvePermissionsForRequest(req), resource, row!.status === 'deleted' ? 'delete' : 'update')) {
      throw AppError.forbidden('You do not have permission for this feature', 'PERMISSION_DENIED');
    }
  }
  next();
}

const reinstateBodySchema = z.object({
  reason: z.string().max(500).optional().describe('why it is put back; kept in the audit row'),
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional()
    .describe('the transaction\'s updatedAt as last read (U-291); a mismatch is 409 STALE'),
});

transactionsRouter.post('/:id/reinstate', requireSessionAuth, voidAjeGuard, reinstatePermission, keyedById, expectStamp('transactions'),
  validate(reinstateBodySchema), describe({
    summary: 'Reinstate a voided or deleted transaction (txn-reinstate-v1)',
    description: 'Puts the transaction back exactly as it stood before its void or delete: status posted, its lines and balances, '
      + 'and what the void released (deposit links, bill payment applications, billable lines, a queued check, bank lines '
      + 'flagged Entry voided), or refuses with nothing changed: 409 REINSTATE_UNSUPPORTED {reason: type|inventory|'
      + 'finance_charge|sales_tax|deleted_void|no_record}, REINSTATE_LINKED {reason: applications|deposit|billed_costs|'
      + 'auto_reversal|drafts}, REINSTATE_TAX_PAID, REINSTATE_NUMBER_TAKEN {checkNumber|txnNumber, transactionId}, '
      + 'REINSTATE_CONFLICT {reason: changed|not_removed}. GET /transactions/reinstate-support lists the types always refused. '
      + 'Closing date as for void (423 TB_PERIOD_LOCKED, closingPassword). Session only. Response {transaction}.',
    body: reinstateBodySchema.extend({
      closingPassword: z.string().optional().describe('closing-date password (closing-password-v1); never stored or echoed'),
    }),
    params: z.object({ id: z.string().uuid() }),
  }), async (req, res) => {
    const parsed = z.string().uuid().safeParse(req.params['id']);
    if (!parsed.success) throw AppError.notFound('Transaction not found');
    await reinstate.reinstateTransaction(req.tenantId, parsed.data, {
      companyId: req.companyId, userId: req.userId, reason: req.body.reason, expectedUpdatedAt: req.body.expectedUpdatedAt,
    });
    res.json({ transaction: await ledger.getTransaction(req.tenantId, parsed.data, req.companyId) });
  });

// Soft delete (P12 R7, capability txn-delete-v1). Body optional:
// { reason?, closingPassword?, expectedUpdatedAt? } — the password is taken
// out of the body by lockContextMiddleware and opens a closed period exactly
// as for void. Bills and vendor credits with nothing applied are deletable
// (ap-edit-v1): 409 BILL_HAS_PAYMENTS / CREDIT_APPLIED otherwise.
// Same router permission as void (transactions: update). The transaction
// keeps its lines plus reversing lines and becomes status 'deleted', hidden
// from registers, reports, balances and lists. Errors: 404 not found,
// 409 TXN_ALREADY_DELETED / RECONCILED_TRANSACTION / TXN_DELETE_UNSUPPORTED
// / TXN_DELETE_LINKED, 400 TB_AJE_ROUTE, 423 TB_PERIOD_LOCKED,
// 403 CLOSING_PASSWORD_INVALID, 429 CLOSING_PASSWORD_RATE_LIMIT.
const deleteTransactionBodyDoc = deleteTransactionSchema.extend({
  closingPassword: z.string().optional().describe('closing-date password (closing-password-v1); never stored or echoed'),
});

transactionsRouter.delete('/:id', apDocumentPermission('delete'), keyedDelete, describe({ summary: 'Delete a transaction', description: INVENTORY_ROUTE_NOTE }), (req, _res, next) => {
  // A DELETE often has no body at all.
  if (!req.body || typeof req.body !== 'object') req.body = {};
  next();
}, validate(deleteTransactionSchema), describe({
  summary: 'Delete a transaction (soft delete with reversing lines; txn-delete-v1)',
  description: 'ap-edit-v1: bills and vendor credits are deletable while nothing is applied (409 BILL_HAS_PAYMENTS / CREDIT_APPLIED; a refunded credit 409 TXN_DELETE_LINKED; ' +
    'a bill entered from a bill capture 409 TXN_DELETE_LINKED with links ["bill_capture"]). expectedUpdatedAt: mismatch 409 STALE (details.updatedAt). ' +
    'Response {transaction, reopenedDrafts} (document-drafts-reopen-v1): the ids of the document drafts entered as or attached to the ' +
    'entry, now status ready again with their files moved back onto a draft key, in the same database transaction (audited). A replay ' +
    'without a stored body has reopenedDrafts [].',
  body: deleteTransactionBodyDoc,
  params: z.object({ id: z.string().uuid() }),
  response: z.object({ transaction: z.record(z.string(), z.unknown()), reopenedDrafts: z.array(z.string().uuid()) }),
}), async (req, res) => {
  const parsed = txnIdParam.safeParse(req.params['id']);
  if (!parsed.success) throw AppError.badRequest('Invalid transaction id');
  const r = await ledger.deleteTransaction(req.tenantId, parsed.data, {
    reason: req.body.reason, userId: req.userId, companyId: req.companyId,
    expectedUpdatedAt: req.body.expectedUpdatedAt,
  });
  const txn = await ledger.getTransaction(req.tenantId, parsed.data, req.companyId);
  res.json({ transaction: txn, reopenedDrafts: r.reopenedDrafts });
});

// Optional body: the copy's date (the caller's local day); default today (UTC).
const duplicateTxnBody = z.object({
  txnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD').optional(),
});

transactionsRouter.post('/:id/duplicate', apDocumentPermission('create'), async (req, res) => {
  // Parsed here, not by validate(): the request may have no body at all.
  const copyDate = duplicateTxnBody.parse(req.body ?? {}).txnDate;
  const original = await ledger.getTransaction(req.tenantId, req.params['id']!, req.companyId);
  // AJE duplication runs through /tb (numbering + firm gate, rule TB3).
  if (original.txnType === 'aje') {
    throw AppError.badRequest('Adjusting journal entries are managed in the Trial Balance module', 'TB_AJE_ROUTE');
  }
  // An A/P document posted as a bare copy would hit A/P with no bill status,
  // balance due or applications behind it (review Notes): enter a new bill
  // or credit instead.
  if (ledger.AP_DOCUMENT_TYPES.includes(original.txnType)) {
    throw AppError.badRequest('Bills, vendor credits and bill payments can’t be duplicated here. Enter a new one instead.', 'TXN_DUPLICATE_UNSUPPORTED', {
      txnType: original.txnType,
    });
  }
  // A bare copy of a customer payment would credit A/R with nothing applied
  // to any invoice: it is entered through Receive Payment instead.
  if (original.txnType === 'customer_payment') {
    throw AppError.badRequest('Customer payments can’t be duplicated. Use Receive Payment.', 'TXN_DUPLICATE_UNSUPPORTED', {
      txnType: original.txnType,
    });
  }
  // A bare copy of a credit memo has no credit memo number and no stored
  // subtotal, and still shows as an open credit of the client; a bare copy
  // of a refund debits A/R without the credit it refunds, its method,
  // reference or check number. Each is entered on its own screen.
  if (original.txnType === 'credit_memo') {
    throw AppError.badRequest('Credit memos can’t be duplicated. Enter a new credit memo instead.', 'TXN_DUPLICATE_UNSUPPORTED', {
      txnType: original.txnType,
    });
  }
  if (original.txnType === 'customer_refund') {
    throw AppError.badRequest('Customer refunds can’t be duplicated. Enter a new refund instead.', 'TXN_DUPLICATE_UNSUPPORTED', {
      txnType: original.txnType,
    });
  }
  // An invoice is copied as an invoice (number, terms and due date, draft
  // status, balance due), so it can be sent and paid like any other. Same
  // response shape as the generic copy.
  if (original.txnType === 'invoice') {
    const { duplicateInvoiceWithWarnings } = await import('../services/invoice.service.js');
    const { invoice, warnings } = await copyingStoredDocument(() => duplicateInvoiceWithWarnings(
      req.tenantId, original.id, req.userId, req.companyId, { txnDate: copyDate },
    ));
    res.status(201).json({ transaction: invoice, warnings });
    return;
  }
  const { groupFieldsOf } = await import('../services/invoice.service.js');
  const lines = original.lines.map((l) => ({
    accountId: l.accountId,
    debit: l.debit,
    credit: l.credit,
    description: l.description || undefined,
    // Line names (U-58) come along, so a JE's A/R / A/P line stays named.
    contactId: l.contactId ?? null,
    // The item, quantity and price come along (U-158): a copy of a document
    // with inventory parts reposts through the costing core. Derived costing
    // lines and returnOf are never in original.lines, so they don't.
    ...(l.itemId ? { itemId: l.itemId } : {}),
    ...(l.quantity ? { quantity: l.quantity } : {}),
    ...(l.unitPrice ? { unitPrice: l.unitPrice } : {}),
    ...(l.unitId ? { unitId: l.unitId } : {}),
    // The same line fields as the invoice duplicate (item-groups-v1, review B3):
    // tax fields, tag, service date, price source and discount percent, and
    // the group key, role, quantity and print snapshot. A billed cost's copy
    // is a plain line (U-128 S4).
    isTaxable: l.isTaxable ?? false,
    ...(l.taxRate ? { taxRate: l.taxRate } : {}),
    taxCodeId: l.taxCodeId ?? null,
    ...(l.taxAmount ? { taxAmount: l.taxAmount } : {}),
    tagId: l.tagId ?? null,
    ...(l.serviceDate ? { serviceDate: l.serviceDate } : {}),
    discountPercent: l.discountPercent ?? null,
    unitPriceSource: l.unitPriceSource === 'billable_cost' ? 'input' : l.unitPriceSource ?? null,
    ...groupFieldsOf(l),
    // projects-v1 (RS3): the line's project and custom values come along.
    projectId: l.projectId ?? null,
    customValues: l.customValues ?? null,
  }));

  const { billableCopyWarnings } = await import('../services/invoice.service.js');
  // A sales receipt (cash sale) is copied as a receipt: the next receipt
  // number, and the stored figures, sales tax, payment method and message.
  // Same response shape as the generic copy.
  if (original.txnType === 'cash_sale') {
    const copy = await copyingStoredDocument(() => cashSaleService.duplicateCashSale(req.tenantId, original, lines, {
      txnDate: copyDate ?? new Date().toISOString().split('T')[0]!, userId: req.userId, companyId: req.companyId,
    }));
    res.status(201).json({ transaction: copy, warnings: billableCopyWarnings(original.lines) });
    return;
  }

  // The copy keeps the original's amounts as stored (server mode: stored-subcent.ts).
  const result = await copyingStoredDocument(() => ledger.postTransaction(req.tenantId, {
    txnType: original.txnType as any,
    txnDate: copyDate ?? new Date().toISOString().split('T')[0]!,
    contactId: original.contactId || undefined,
    memo: original.memo || undefined,
    total: original.total || undefined,
    // A duplicated adjusting entry is still adjusting (U-60).
    isAdjusting: original.isAdjusting === true,
    // A sales document's project comes along (RS3); an inactive one posts with a warning (Q-P47af).
    projectId: original.projectId ?? null,
    lines,
  }, req.userId, req.companyId, undefined, { copy: true }));

  // A billed cost's lines are copied as plain lines (U-128 S4): warnings says so.
  res.status(201).json({ transaction: result, warnings: billableCopyWarnings(original.lines) });
});
