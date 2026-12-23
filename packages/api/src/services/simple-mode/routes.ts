// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { SimpleModeKind } from '@kis-books/shared';

/**
 * Simple Mode door table (U-344, simple-mode-policy-v1): every write the
 * engine serves (POST, PUT, PATCH, DELETE) is classified by the kind of
 * record it makes or changes. simple-mode.routes.test.ts walks every write
 * in the spec, so a route added later fails the test until it is listed
 * here on purpose.
 *
 * `op`: 'create' makes a record of the kind (always refused for a blocked
 * kind); 'edit' changes, voids, deletes, sends or applies an existing one
 * (refused only when the policy's edits is 'block').
 *
 * `kind` is a kind, or a resolver read at request time:
 * - `txn-body`: POST /transactions, the body's txnType.
 * - `txn-stored`: a /transactions/{id} route, the stored type.
 * - `txn-stored-body`: PUT /transactions/{id}, the stored and the body's type.
 * - `txn-bulk`: the stored types of the body's transaction ids.
 * - `feed-item`: a bank feed line posted as staged: a Bank Deposit when the
 *   line's account (body or stored) is Payments Clearing.
 * - `feed-bulk`: the same for the body's feed line ids.
 * - `template`: a memorized template's stored kind.
 * - `draft-convert`: POST /document-drafts/{id}/convert, by what the body's
 *   `kind` posts: `bill` is a bill; `check`, `card_charge` and `cash_expense`
 *   are judged like POST /transactions check / expense; anything else
 *   (missing, `statement`, unknown) is a bill (fail closed).
 * A deposit is a Bank Deposit (`bank_deposit`) when any line deposits a
 * source entry (sourceTransactionId) or posts to Payments Clearing.
 *
 * Patterns: `METHOD /path`; `{*}` is one segment, a trailing `**` any rest.
 */
export type SimpleModeResolver = 'txn-body' | 'txn-stored' | 'txn-stored-body' | 'txn-bulk' | 'feed-item' | 'feed-bulk' | 'template' | 'draft-convert';
export type SimpleModeOp = 'create' | 'edit';
export type SimpleModeDoor = readonly [pattern: string, op: SimpleModeOp, kind: SimpleModeKind | SimpleModeResolver];

const C = 'create' as const;
const E = 'edit' as const;

export const SIMPLE_MODE_DOORS: readonly SimpleModeDoor[] = [
  // Transactions (one route, many types).
  ['POST /api/v1/transactions', C, 'txn-body'],
  ['PUT /api/v1/transactions/{*}', E, 'txn-stored-body'],
  ['DELETE /api/v1/transactions/{*}', E, 'txn-stored'],
  ['PATCH /api/v1/transactions/{*}/dimensions', E, 'txn-stored'],
  ['POST /api/v1/transactions/{*}/void', E, 'txn-stored'],
  ['POST /api/v1/transactions/{*}/reinstate', E, 'txn-stored'],
  ['POST /api/v1/transactions/{*}/duplicate', C, 'txn-stored'],
  ['POST /api/v1/transactions/bulk-update', E, 'txn-bulk'],
  ['POST /api/v2/transactions', C, 'txn-body'],
  ['POST /api/v2/transactions/{*}/void', E, 'txn-stored'],
  ['POST /api/v2/transactions/{*}/tags', E, 'txn-stored'],
  // Invoices.
  ['POST /api/v1/invoices', C, 'invoice'],
  ['POST /api/v1/invoices/{*}/duplicate', C, 'invoice'],
  ['POST /api/v1/invoices/{*}/payment', C, 'customer_payment'],
  ['PUT /api/v1/invoices/{*}', E, 'invoice'],
  ['POST /api/v1/invoices/{*}/email', E, 'invoice'],
  ['POST /api/v1/invoices/{*}/email-later', E, 'invoice'],
  ['POST /api/v1/invoices/{*}/mark-sent', E, 'invoice'],
  ['POST /api/v1/invoices/{*}/remind', E, 'invoice'],
  ['POST /api/v1/invoices/{*}/send', E, 'invoice'],
  ['POST /api/v1/invoices/{*}/sent', E, 'invoice'],
  ['POST /api/v1/invoices/{*}/share-link', E, 'invoice'],
  ['DELETE /api/v1/invoices/{*}/share-link', E, 'invoice'],
  ['POST /api/v1/invoices/{*}/void', E, 'invoice'],
  ['POST /api/v2/invoices', C, 'invoice'],
  ['PUT /api/v2/invoices/{*}', E, 'invoice'],
  ['POST /api/v1/estimates', C, 'estimate'],
  ['POST /api/v1/estimates/{*}/convert', C, 'invoice'],
  // Customer payments and refunds, credit memos, statements, finance charges.
  ['POST /api/v1/payments/receive', C, 'customer_payment'],
  ['POST /api/v1/payments/write-off-recoveries', C, 'bad_debt_recovery'],
  ['POST /api/v1/payments/unapply', E, 'customer_payment'],
  ['PUT /api/v1/payments/{*}', E, 'customer_payment'],
  ['POST /api/v1/payments/{*}/apply', E, 'customer_payment'],
  ['POST /api/v1/payments/{*}/bounce', E, 'customer_payment'],
  ['POST /api/v1/payments/{*}/void', E, 'customer_payment'],
  ['POST /api/v2/payments/receive', C, 'customer_payment'],
  ['POST /api/v1/customer-refunds', C, 'customer_refund'],
  ['POST /api/v1/credit-memos', C, 'credit_memo'],
  ['PUT /api/v1/credit-memos/{*}', E, 'credit_memo'],
  ['POST /api/v1/credit-memos/{*}/apply', E, 'credit_memo'],
  ['POST /api/v1/credit-memos/{*}/unapply', E, 'credit_memo'],
  ['POST /api/v1/credit-memos/{*}/email', E, 'credit_memo'],
  ['POST /api/v1/credit-memos/{*}/email-later', E, 'credit_memo'],
  ['POST /api/v1/customer-statement-runs', C, 'customer_statement'],
  ['POST /api/v1/customer-statements/{*}/email', E, 'customer_statement'],
  ['POST /api/v1/customer-statements/{*}/email-later', E, 'customer_statement'],
  ['POST /api/v1/customer-statements/{*}/sent', E, 'customer_statement'],
  ['POST /api/v1/finance-charges/assess', C, 'finance_charge'],
  // Sales receipts (cash sales) and daily sales.
  ['POST /api/v1/sales-receipts', C, 'cash_sale'],
  ['PUT /api/v1/sales-receipts/{*}', E, 'cash_sale'],
  ['POST /api/v1/sales-receipts/{*}/email', E, 'cash_sale'],
  ['POST /api/v1/sales-receipts/{*}/email-later', E, 'cash_sale'],
  ['POST /api/v1/daily-sales/entries', C, 'daily_sales'],
  ['PUT /api/v1/daily-sales/entries/{*}', E, 'daily_sales'],
  ['DELETE /api/v1/daily-sales/entries/{*}', E, 'daily_sales'],
  ['POST /api/v1/daily-sales/entries/{*}/post', C, 'daily_sales'],
  ['POST /api/v1/daily-sales/entries/{*}/void', E, 'daily_sales'],
  ['POST /api/v1/daily-sales/templates', C, 'daily_sales'],
  ['PUT /api/v1/daily-sales/templates/{*}', E, 'daily_sales'],
  ['PUT /api/v1/daily-sales/templates/{*}/lines', E, 'daily_sales'],
  ['DELETE /api/v1/daily-sales/templates/{*}', E, 'daily_sales'],
  ['POST /api/v1/daily-sales/templates/{*}/duplicate', C, 'daily_sales'],
  // Items and inventory.
  ['POST /api/v1/items', C, 'item'],
  ['POST /api/v1/items/import', C, 'item'],
  ['PUT /api/v1/items/{*}', E, 'item'],
  ['DELETE /api/v1/items/{*}', E, 'item'],
  ['POST /api/v2/items', C, 'item'],
  ['POST /api/v1/inventory/adjustments', C, 'inventory_adjustment'],
  ['POST /api/v1/inventory/counts', C, 'inventory_adjustment'],
  ['PUT /api/v1/inventory/adjustments/{*}', E, 'inventory_adjustment'],
  ['DELETE /api/v1/inventory/adjustments/{*}', E, 'inventory_adjustment'],
  ['POST /api/v1/inventory/adjustments/{*}/void', E, 'inventory_adjustment'],
  // Bills, bill capture, document drafts, bill payments, vendor credits.
  ['POST /api/v1/bills', C, 'bill'],
  ['POST /api/v1/bills/extract-from-attachment/{*}', C, 'bill'],
  ['PUT /api/v1/bills/{*}', E, 'bill'],
  ['POST /api/v1/bills/{*}/attach-draft', E, 'bill'],
  ['POST /api/v1/bills/{*}/void', E, 'bill'],
  ['POST /api/v2/bills', C, 'bill'],
  ['PUT /api/v2/bills/{*}', E, 'bill'],
  ['POST /api/v2/bills/{*}/void', E, 'bill'],
  ['POST /api/v1/bill-captures', C, 'bill_capture'],
  ['POST /api/v1/bill-captures/{*}/enter', C, 'bill'],
  ['POST /api/v1/bill-captures/{*}/discard', E, 'bill_capture'],
  ['POST /api/v1/bill-captures/{*}/reprocess', E, 'bill_capture'],
  // The other draft doors stay bill_capture: a draft's target is not settled
  // until convert (kindHint defaults to unknown and PUT may change it), and
  // the inbox itself is the bill-capture screen. A host whose restricted users
  // keep the inbox (ClientLedger) leaves bill_capture unblocked.
  ['POST /api/v1/document-drafts', C, 'bill_capture'],
  ['PUT /api/v1/document-drafts/{*}', E, 'bill_capture'],
  ['POST /api/v1/document-drafts/{*}/attach', E, 'bill_capture'],
  ['POST /api/v1/document-drafts/{*}/convert', C, 'draft-convert'],
  ['POST /api/v1/document-drafts/{*}/discard', E, 'bill_capture'],
  ['POST /api/v1/bill-payments', C, 'bill_payment'],
  ['POST /api/v1/bill-payments/{*}/void', E, 'bill_payment'],
  ['POST /api/v2/bill-payments', C, 'bill_payment'],
  ['POST /api/v2/bill-payments/{*}/void', E, 'bill_payment'],
  ['POST /api/v1/vendor-credits', C, 'vendor_credit'],
  ['PUT /api/v1/vendor-credits/{*}', E, 'vendor_credit'],
  ['POST /api/v1/vendor-credits/{*}/void', E, 'vendor_credit'],
  ['POST /api/v2/vendor-credits', C, 'vendor_credit'],
  ['POST /api/v2/vendor-credits/{*}/void', E, 'vendor_credit'],
  // Sales tax payments (the setup lists are settings, not records Simple Mode hides).
  ['POST /api/v1/sales-tax/payments', C, 'sales_tax_payment'],
  ['POST /api/v1/sales-tax/payments/link', E, 'sales_tax_payment'],
  ['POST /api/v1/sales-tax/payments/{*}/unlink', E, 'sales_tax_payment'],
  ['POST /api/v1/sales-tax/payments/mark-paid-through', E, 'sales_tax_payment'],
  ['POST /api/v1/sales-tax/payments/mark-paid-through/{*}/undo', E, 'sales_tax_payment'],
  // Journal templates, memorized templates, recurring.
  ['POST /api/v1/je-templates', C, 'journal_template'],
  ['PUT /api/v1/je-templates/{*}', E, 'journal_template'],
  ['PUT /api/v1/je-templates/{*}/lines', E, 'journal_template'],
  ['DELETE /api/v1/je-templates/{*}', E, 'journal_template'],
  ['POST /api/v1/je-templates/{*}/duplicate', C, 'journal_template'],
  ['POST /api/v1/templates', C, 'recurring'],
  ['POST /api/v1/templates/from-transaction', C, 'recurring'],
  ['PUT /api/v1/templates/{*}', E, 'recurring'],
  ['DELETE /api/v1/templates/{*}', E, 'recurring'],
  ['POST /api/v1/templates/{*}/enter', C, 'template'],
  ['POST /api/v1/templates/{*}/occurrences/{*}/resolve', C, 'template'],
  ['POST /api/v1/templates/{*}/occurrences/{*}/skip', E, 'recurring'],
  ['POST /api/v1/templates/groups', C, 'recurring'],
  ['PUT /api/v1/templates/groups/{*}', E, 'recurring'],
  ['DELETE /api/v1/templates/groups/{*}', E, 'recurring'],
  ['POST /api/v1/recurring', C, 'recurring'],
  ['POST /api/v1/recurring/run-due', C, 'recurring'],
  ['PUT /api/v1/recurring/{*}', E, 'recurring'],
  ['DELETE /api/v1/recurring/{*}', E, 'recurring'],
  ['POST /api/v1/recurring/{*}/archive', E, 'recurring'],
  ['POST /api/v1/recurring/{*}/unarchive', E, 'recurring'],
  ['POST /api/v1/recurring/{*}/resume', E, 'recurring'],
  ['POST /api/v1/recurring/{*}/post-now', C, 'recurring'],
  ['POST /api/v2/recurring', C, 'recurring'],
  ['PUT /api/v2/recurring/{*}', E, 'recurring'],
  ['DELETE /api/v2/recurring/{*}', E, 'recurring'],
  ['POST /api/v2/recurring/{*}/post-now', C, 'recurring'],
  // Batch entry, bulk import, payroll import.
  ['POST /api/v1/batch/save', C, 'batch_entry'],
  ['POST /api/v1/batch/validate', C, 'batch_entry'],
  ['POST /api/v1/batch/parse-csv', C, 'batch_entry'],
  ['POST /api/v1/imports/**', C, 'bulk_import'],
  ['PUT /api/v1/imports/**', C, 'bulk_import'],
  ['DELETE /api/v1/imports/**', C, 'bulk_import'],
  ['POST /api/v1/payroll-import/**', C, 'payroll_import'],
  ['PUT /api/v1/payroll-import/**', C, 'payroll_import'],
  ['DELETE /api/v1/payroll-import/**', C, 'payroll_import'],
  // Budgets.
  ['POST /api/v1/budgets', C, 'budget'],
  ['PUT /api/v1/budgets/{*}', E, 'budget'],
  ['PUT /api/v1/budgets/{*}/lines', E, 'budget'],
  ['DELETE /api/v1/budgets/{*}', E, 'budget'],
  ['POST /api/v1/budgets/{*}/adjust-by-percent', E, 'budget'],
  ['POST /api/v1/budgets/{*}/copy-from/{*}', E, 'budget'],
  ['POST /api/v1/budgets/{*}/fill-from-actuals', E, 'budget'],
  // Bank feed: matching (D12), Payments Clearing deposits, posting a staged line.
  ['PUT /api/v1/banking/feed/{*}/match', C, 'bank_match'],
  ['PUT /api/v2/banking/feed/{*}/match', C, 'bank_match'],
  ['POST /api/v1/banking/feed/{*}/deposit', C, 'bank_deposit'],
  ['POST /api/v1/banking/feed/accept', C, 'feed-item'],
  ['POST /api/v1/banking/feed/{*}/approve', C, 'feed-item'],
  ['PUT /api/v1/banking/feed/{*}/categorize', C, 'feed-item'],
  ['PUT /api/v2/banking/feed/{*}/categorize', C, 'feed-item'],
  ['POST /api/v1/banking/feed/bulk-approve', C, 'feed-bulk'],
  ['POST /api/v1/banking/feed/bulk-categorize', C, 'feed-bulk'],
  ['POST /api/v2/banking/feed/bulk-approve', C, 'feed-bulk'],
  // Practice classification: applying a match to an open invoice or bill (D12),
  // and approving classified feed lines (they post matches and deposits too).
  ['POST /api/v1/practice/classification/{*}/apply', C, 'bank_match'],
  ['POST /api/v1/practice/classification/approve', C, 'bank_match'],
  ['POST /api/v1/practice/classification/approve-all', C, 'bank_match'],
  ['POST /api/v1/practice/classification/feed-review/recategorize', E, 'bank_match'],
  ['POST /api/v1/practice/classification/rule-exceptions/{*}/accept', E, 'bank_match'],
  // Accrual schedules post journal entries.
  ['POST /api/v1/practice/accruals/schedules', C, 'journal_entry'],
  ['PUT /api/v1/practice/accruals/schedules/{*}', E, 'journal_entry'],
  ['DELETE /api/v1/practice/accruals/schedules/{*}', E, 'journal_entry'],
  ['POST /api/v1/practice/accruals/schedules/{*}/cancel', E, 'journal_entry'],
  ['POST /api/v1/practice/accruals/entries/{*}/post', C, 'journal_entry'],
  ['POST /api/v1/practice/accruals/entries/{*}/unpost', E, 'journal_entry'],
  ['POST /api/v1/practice/accruals/post-all', C, 'journal_entry'],
  ['POST /api/v1/practice/accruals/import', C, 'journal_entry'],
  // Trial balance adjusting entries are journal entries.
  ['POST /api/v1/tb/ajes', C, 'journal_entry'],
  ['PUT /api/v1/tb/ajes/{*}', E, 'journal_entry'],
  ['POST /api/v1/tb/ajes/{*}/void', E, 'journal_entry'],
  ['POST /api/v1/tb/ajes/{*}/reverse', C, 'journal_entry'],
  ['POST /api/v1/tb/ajes/{*}/duplicate', C, 'journal_entry'],
  // Duplicate review merges entries of any type (a screen Simple Mode hides).
  ['POST /api/v1/duplicates/merge', E, 'journal_entry'],
];

/**
 * Write prefixes that never make or change a record Simple Mode hides
 * (settings, lists, banking that stays, reconciliation, firm and admin
 * tools, sign-in). Any write not matched by a door must match one of these.
 */
export const SIMPLE_MODE_NEUTRAL: readonly string[] = [
  // Outside the books, sign-in, setup, portal (the client portal is unchanged, D16).
  '/api/bank-connect/**', '/api/peer/**', '/api/portal/**', '/api/setup/**', '/api/sms/**', '/api/w9/**',
  '/mcp', '/oauth/**',
  // Routers with no record Simple Mode hides.
  '/api/v1/accounts/**', '/api/v1/admin/**', '/api/v1/ai/**', '/api/v1/api-keys/**', '/api/v1/attachments/**',
  '/api/v1/auth/**', '/api/v1/backup/**', '/api/v1/chat/**',
  '/api/v1/check-signatures/**', '/api/v1/checks/**', '/api/v1/company/**', '/api/v1/contacts/**', '/api/v1/csp-report',
  '/api/v1/custom-fields/**', '/api/v1/dashboard/**', '/api/v1/desktop/**', '/api/v1/document-numbers/**',
  '/api/v1/document-reading/**', '/api/v1/downloads/**', '/api/v1/export/**', '/api/v1/extractions/**',
  '/api/v1/firm-invites/**', '/api/v1/firms/**', '/api/v1/forms/**', '/api/v1/help/**', '/api/v1/integrity/**', '/api/v1/knowledge/**', '/api/v1/mcp-actions/**', '/api/v1/mcp-connections/**',
  '/api/v1/mcp-settings/**', '/api/v1/plaid/**', '/api/v1/price-levels/**', '/api/v1/project-types/**', '/api/v1/projects/**',
  '/api/v1/public/**', '/api/v1/remote-backup/**', '/api/v1/settings/**', '/api/v1/share/**',
  '/api/v1/stripe/**', '/api/v1/tags/**', '/api/v1/tax-estimator/**', '/api/v1/tb/**', '/api/v1/tenant-archives/**',
  '/api/v1/tenant-export/**', '/api/v1/tenant-settings/**', '/api/v1/tenants/**', '/api/v1/unit-sets/**', '/api/v1/users/**',
  '/api/v1/vendor-layout-templates/**',
  '/api/v2/accounts/**', '/api/v2/checks/**', '/api/v2/contacts/**', '/api/v2/tags/**', '/api/v2/tenants/**',
  // Report runs, packs and saved reports (reports are limited on read, D10; packs are firm-driven).
  '/api/v1/reports/**', '/api/v1/report-builder/**',
  // Firm practice tools; postings (classification approvals and matches, accruals) are doors above.
  '/api/v1/practice/**',
  // Previews (nothing saved) on routers whose other writes are doors.
  '/api/v1/invoices/preview', '/api/v1/payments/preview', '/api/v1/credit-memos/preview', '/api/v1/sales-receipts/preview',
  '/api/v1/finance-charges/preview', '/api/v1/daily-sales/entries/preview', '/api/v1/sales-tax/payments/preview',
  // Sales tax setup lists (settings).
  '/api/v1/sales-tax/agencies/**', '/api/v1/sales-tax/codes/**', '/api/v1/sales-tax/exemptions/**', '/api/v1/sales-tax/items/**',
  // Duplicate review: a scan and a dismissal change no entry.
  '/api/v1/duplicates/scan', '/api/v1/duplicates/{*}/dismiss/{*}',
  // Banking that stays (connections, statements, reconciliation) and the feed writes that post nothing hidden.
  '/api/v1/banking/connections/**', '/api/v1/banking/reconciliations/**', '/api/v1/banking/statement-lines/**',
  '/api/v1/banking/statements/**', '/api/v1/banking/check-payees/**',
  '/api/v1/banking/feed/backfill-check-payees', '/api/v1/banking/feed/bulk-assign', '/api/v1/banking/feed/bulk-exclude',
  '/api/v1/banking/feed/bulk-post-to-suspense', '/api/v1/banking/feed/bulk-recleanse', '/api/v1/banking/feed/bulk-reprocess-rules',
  '/api/v1/banking/feed/bulk-set-contact', '/api/v1/banking/feed/bulk-set-name', '/api/v1/banking/feed/bulk-set-tag',
  '/api/v1/banking/feed/fill-payees', '/api/v1/banking/feed/clean-names',
  '/api/v1/banking/feed/bulk-unexclude', '/api/v1/banking/feed/import', '/api/v1/banking/feed/import-batch',
  '/api/v1/banking/feed/import-batches/{*}', '/api/v1/banking/feed/undo', '/api/v1/banking/feed/{*}',
  '/api/v1/banking/feed/{*}/assign', '/api/v1/banking/feed/{*}/duplicate', '/api/v1/banking/feed/{*}/exclude',
  '/api/v1/banking/feed/{*}/unexclude', '/api/v1/banking/feed/{*}/review-again', '/api/v1/banking/feed/{*}/transfer',
  '/api/v2/banking/reconciliations', '/api/v2/banking/feed/{*}/exclude',
];

function segs(p: string): string[] {
  return p.split('/').filter((s) => s.length > 0);
}

/** Whether a door pattern's path matches a path (`{x}` template segments match one segment each). */
function pathMatches(pattern: string[], path: string[]): boolean {
  for (let i = 0; i < pattern.length; i += 1) {
    const p = pattern[i]!;
    if (p === '**') return path.length >= i;
    if (i >= path.length) return false;
    if (p === '{*}') continue;
    const s = path[i]!;
    if (p !== s.toLowerCase()) return false;
  }
  return pattern.length === path.length;
}

const COMPILED = SIMPLE_MODE_DOORS.map((d) => {
  const sp = d[0].indexOf(' ');
  return { door: d, method: d[0].slice(0, sp), path: segs(d[0].slice(sp + 1)) };
});

/**
 * The doors matching a write, most specific first (literal segments win
 * over `{*}`, so `POST /transactions/bulk-update` beats `{*}`). `path` is
 * a request path or an OpenAPI template.
 */
export function simpleModeDoorsFor(method: string, path: string): SimpleModeDoor[] {
  const m = method.toUpperCase();
  const xs = segs(path.split('?')[0]!).map((s) => (/^\{.+\}$/.test(s) ? s : s.toLowerCase()));
  const hits = COMPILED.filter((c) => c.method === m && pathMatches(c.path, xs));
  const literal = (c: typeof COMPILED[number]) => c.path.filter((s) => s !== '{*}' && s !== '**').length;
  return hits.sort((a, b) => literal(b) - literal(a) || b.path.length - a.path.length).map((c) => c.door);
}

/** The door of a write, or null when none applies. */
export function simpleModeDoorFor(method: string, path: string): SimpleModeDoor | null {
  return simpleModeDoorsFor(method, path)[0] ?? null;
}

export function isNeutralWrite(path: string): boolean {
  const xs = segs(path.split('?')[0]!);
  return SIMPLE_MODE_NEUTRAL.some((p) => pathMatches(segs(p), xs));
}
