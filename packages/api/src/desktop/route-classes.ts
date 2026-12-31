// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Route classes (U-288, capability `route-classes-v1`).
 *
 * Two classifications, kept in this one table so the OpenAPI export and the
 * request-time code read the same rules:
 *
 * - `x-lan` (every operation): who may call the route when the desktop engine
 *   serves a LAN (CL_LAN=1).
 *     - `workstation`: a request carrying the workstation token may call it.
 *     - `host`: only the host app (the launch token) may call it.
 *   Default deny: an operation that matches no workstation rule is `host`, and
 *   a host rule always wins over a workstation rule. So a new route is
 *   host-only until someone lists it here on purpose.
 *
 * - `x-stale` (every mutating operation): how a client proves it saw the
 *   current record before changing it.
 *     - `stale(updatedAt)`: the body (or query, for DELETE) carries
 *       `expectedUpdatedAt`; a mismatch is 409 STALE.
 *     - `stale(version)`: carries `version`; a mismatch is 409 STALE_VERSION.
 *     - `stale(schedule)`: recurring schedules; `expectedUpdatedAt`, a mismatch
 *       is 409 STALE_SCHEDULE.
 *     - `create`: makes a new record; nothing to be stale against.
 *     - `state-guarded`: the service locks and checks the record's state (open
 *       balance, deposited, voided, number in use) and refuses with its own 409.
 *     - `bulk`: changes many records; in LAN mode each item carries its stamp.
 *     - `n-a`: no stored record to be stale against (sign-in, previews, AI,
 *       reports), or a host-only route (one writer, so no lost update).
 *   The classes are the target contract: they bind once the engine also
 *   reports `stale-all-v1` (U-291) and `stale-required-v1` (U-292). Before
 *   that, the stamp stays optional, as it always was.
 *
 * Patterns: `METHOD /path`, where METHOD is an HTTP method, `*` (any) or
 * `WRITE` (anything but GET/HEAD/OPTIONS). In the path, `*` matches one
 * segment, `bulk-*` one segment starting with `bulk-`, and a trailing `/**`
 * the rest of the path, including nothing. A segment written `{x}` in an OpenAPI path counts as a concrete
 * value, so the same rules classify `/api/v1/accounts/{id}` and
 * `/api/v1/accounts/0b6c...`.
 *
 * Nothing here runs on the server appliance: the OpenAPI export reads the
 * table, and LAN mode (U-289, U-292) reads it at request time.
 */

export type LanClass = 'workstation' | 'host';

export type StaleClass =
  | 'stale(updatedAt)'
  | 'stale(version)'
  | 'stale(schedule)'
  | 'create'
  | 'state-guarded'
  | 'bulk'
  | 'n-a';

export const STALE_CLASSES: readonly StaleClass[] = [
  'stale(updatedAt)', 'stale(version)', 'stale(schedule)', 'create', 'state-guarded', 'bulk', 'n-a',
];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isMutating(method: string): boolean {
  return !READ_METHODS.has(method.toUpperCase());
}

// ── x-lan ────────────────────────────────────────────────────────────

/**
 * Host-only, whatever a workstation rule says (Q-P33y, B1, B2). Each line is
 * a route a workstation must never reach in LAN mode.
 */
export const LAN_HOST_RULES: readonly string[] = [
  // Desktop first run, password recovery with the recovery key, session
  // secrets (AI keys, SMTP password). Every /desktop read other than the two
  // workstation rules below is host-only by default.
  'WRITE /api/v1/desktop/**',
  // Archives: export (returns a host path), import and restore (B2: backup
  // first, on the host), download of a host file, job state (carries the path).
  '* /api/v1/tenant-archives/**',
  // New company; company delete (archives first), backup export, transfer totals.
  'POST /api/v1/tenants',
  '* /api/v1/tenants/*/*/**',
  // QuickBooks Desktop and spreadsheet import, commit and undo (Q-P33y).
  'WRITE /api/v1/imports/**',
  // Payroll import: upload, mapping, post, reverse (Q-P33y).
  'WRITE /api/v1/payroll-import/**',
  // New companies and new tenants; company delete.
  'POST /api/v1/auth/create-tenant',
  'POST /api/v1/auth/create-client',
  'POST /api/v1/company/create',
  'DELETE /api/v1/company/*',
  // Recovery key rotation, open registration, emailed password resets.
  '* /api/v1/auth/recovery-key/**',
  // Turning the reset through the firm's page on or off, and its state (portal-reset-v1).
  '* /api/v1/auth/portal-reset/**',
  // The main Admins and taking the right away (main-admin-list-v1).
  '* /api/v1/auth/main-admins/**',
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/forgot-password',
  'POST /api/v1/auth/reset-password',
  // Verify Data fixes (U-12): on the host, under a maintenance hold.
  'POST /api/v1/integrity/fixes',
  // Settings only the host sets (Q-P33l): AI configuration, SMTP, Stripe.
  'WRITE /api/v1/ai/admin/**',
  'WRITE /api/v1/chat/admin/**',
  'WRITE /api/v1/company/smtp/**',
  '* /api/v1/company/stripe/**',
  // The MCP switch belongs to the server's /mcp; desktop mode answers 404 (notInDesktop).
  '* /api/v1/company/mcp-access',
  // API keys reach the engine without a session.
  '* /api/v1/api-keys/**',
  // AI connections (U-297): minted, listed and removed on the host only.
  '* /api/v1/mcp-connections/**',
  // AI connection switches (U-300) and the agent's side of Activity: the agent's /cl-mcp endpoint is served in-process
  // on the host (never proxied), so propose / apply / fail / interrupt never come from a workstation; nor does
  // after-restore (the host's restore flow). People on a workstation use Activity (U-302): see the workstation rules.
  '* /api/v1/mcp-settings/**',
  'POST /api/v1/mcp-actions',
  'POST /api/v1/mcp-actions/after-restore',
  'POST /api/v1/mcp-actions/*/apply',
  'POST /api/v1/mcp-actions/*/fail',
  'POST /api/v1/mcp-actions/*/interrupt',
  // Public API v2 writes (API-key callers; they send no record stamps).
  'WRITE /api/v2/**',
  // Report packs: the desktop makes packs itself (ClientLedger P44), so pack CRUD is a workstation route
  // (report-packs-memorized-v1); the engine's runs, worker health and templates are firm tools.
  '* /api/v1/reports/packs/runs/**',
  '* /api/v1/reports/packs/*/runs',
  '* /api/v1/reports/packs/*/save-as-template',
  'GET /api/v1/reports/packs/worker-health',
  '* /api/v1/reports/pack-templates/**',
];

/** Routes a workstation may call (still subject to the user's permissions). */
export const LAN_WORKSTATION_RULES: readonly string[] = [
  // Probes.
  'GET /health', 'GET /ping', 'GET /api/health', 'GET /api/ping', 'GET /api/v1/health', 'GET /api/v1/ping',
  // Desktop: engine info and capabilities (S12), secret presence (never values).
  'GET /api/v1/desktop/info',
  'GET /api/v1/desktop/session-secrets',
  // Sign-in and the signed-in user.
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/logout',
  'GET /api/v1/auth/me',
  'PUT /api/v1/auth/me/preferences',
  'GET /api/v1/auth/methods',
  'POST /api/v1/auth/change-password',
  'POST /api/v1/auth/switch-tenant',
  '* /api/v1/auth/tfa/**',
  '* /api/v1/auth/passkeys/**',
  'GET /api/v1/auth/accessible-tenants/**',
  'GET /api/v1/auth/create-tenant/eligibility',
  '* /api/v1/users/me/**',
  // Companies the user can open; rename.
  'GET /api/v1/tenants',
  'PATCH /api/v1/tenants/*',
  // Company settings and users.
  '* /api/v1/company/**',
  'GET /api/v1/coa-templates/options',
  // One template's accounts (coa-template-read-v1); signed-in, no company data.
  'GET /api/v1/coa-templates/*',
  'GET /api/v1/fs-fonts/*',
  'GET /api/v1/feature-flags/**',
  'GET /api/v1/knowledge/**',
  // The books.
  ...[
    'accounts', 'contacts', 'transactions', 'journal-entries', 'invoices', 'bills', 'bill-captures',
    'document-drafts', 'vendor-layout-templates', 'document-reading', 'vendor-credits', 'bill-payments',
    'payment-terms', 'estimates', 'tags', 'reports', 'report-builder', 'banking', 'dashboard', 'ledger-version',
    'attachments', 'recurring', 'templates', 'batch', 'daily-sales', 'je-templates', 'items', 'inventory',
    'unit-sets', 'price-levels', 'custom-fields', 'projects', 'project-types', 'billable-costs', 'payments', 'customer-refunds', 'credit-memos',
    'customer-statement-runs', 'customer-statements', 'finance-charges', 'sales-tax', 'sales-receipts', 'checks',
    'duplicates', 'budgets', 'document-numbers', 'forms', 'downloads', 'export', 'sensitive-doors',
  ].map((f) => `* /api/v1/${f}/**`),
  'GET /api/v1/audit-log/**',
  // The desktop change feed (U-294).
  'GET /api/v1/changes',
  // Verify Data (U-12): checks, runs and the summary; fixes are host-only above.
  '* /api/v1/integrity/**',
  // Import and payroll history can be read; the writes are host-only above.
  'GET /api/v1/imports/**',
  'GET /api/v1/payroll-import/**',
  // Practice tools the desktop app uses.
  '* /api/v1/practice/1099/**',
  '* /api/v1/practice/conditional-rules/**',
  // AI with the host's keys (Q-P33l); the admin writes are host-only above.
  '* /api/v1/ai/**',
  '* /api/v1/chat/**',
  // Public API v2 reads.
  'GET /api/v2/**',
  // AI connection Activity for people (U-300, U-302): list, open in a form, decide, undo. The agent routes are host-only above.
  'GET /api/v1/mcp-actions',
  'GET /api/v1/mcp-actions/*',
  'POST /api/v1/mcp-actions/*/claim',
  'POST /api/v1/mcp-actions/*/release',
  'POST /api/v1/mcp-actions/*/accept',
  'POST /api/v1/mcp-actions/*/reject',
  'POST /api/v1/mcp-actions/*/stop',
  'POST /api/v1/mcp-actions/*/undo/start',
  'POST /api/v1/mcp-actions/*/undo/finish',
];

// ── x-stale ──────────────────────────────────────────────────────────

const U: StaleClass = 'stale(updatedAt)';
const V: StaleClass = 'stale(version)';
const S: StaleClass = 'stale(schedule)';
const C: StaleClass = 'create';
const G: StaleClass = 'state-guarded';
const B: StaleClass = 'bulk';
const N: StaleClass = 'n-a';

/**
 * Ordered, first match wins; only mutating methods are looked up. Every
 * workstation write must match one rule (route-classes.test.ts), so a new
 * write route has to be classified before it ships. A host-only write that
 * matches no rule is `n-a` (one writer).
 */
export const STALE_RULES: ReadonlyArray<readonly [string, StaleClass]> = [
  // Accounts.
  ['POST /api/v1/accounts', C], ['PUT /api/v1/accounts/bulk', B], ['POST /api/v1/accounts/import', C],
  ['POST /api/v1/accounts/merge', B], ['PUT /api/v1/accounts/*', U], ['DELETE /api/v1/accounts/*', U],
  ['PUT /api/v1/accounts/*/sensitive', U],
  // AI: suggestions, consent and the caller's own statement-reading jobs.
  ['POST /api/v1/ai/categorize/accept', G], ['POST /api/v1/ai/parse/statement/import', C], ['WRITE /api/v1/ai/**', N],
  // Attachments are immutable files; linking bumps the parent record (U-291).
  ['POST /api/v1/attachments', C], ['WRITE /api/v1/attachments/**', N],
  // Sign-in and the signed-in user's own settings.
  ['WRITE /api/v1/auth/**', N], ['WRITE /api/v1/users/me/**', N],
  // Banking.
  ['POST /api/v1/banking/connections', C], ['WRITE /api/v1/banking/connections/**', N],
  // Feed actions act on pending feed items: each item is locked and its status checked.
  ['POST /api/v1/banking/feed/accept', G], ['POST /api/v1/banking/feed/bulk-*', G],
  ['POST /api/v1/banking/feed/import', C], ['POST /api/v1/banking/feed/import-batch', C],
  ['DELETE /api/v1/banking/feed/import-batches/*', G], ['POST /api/v1/banking/feed/undo', G],
  ['POST /api/v1/banking/feed/backfill-check-payees', N], ['POST /api/v1/banking/check-payees/backfill', N],
  ['WRITE /api/v1/banking/feed/*', G], ['WRITE /api/v1/banking/feed/*/*', G],
  ['POST /api/v1/banking/reconciliations', C], ['WRITE /api/v1/banking/reconciliations/**', G],
  ['WRITE /api/v1/banking/statement-lines/**', G],
  ['POST /api/v1/banking/statements/import-ofx', C], ['WRITE /api/v1/banking/statements/**', N],
  // Batch entry.
  ['POST /api/v1/batch/save', C], ['WRITE /api/v1/batch/**', N],
  // Bills and bill capture.
  ['POST /api/v1/bill-captures', C], ['WRITE /api/v1/bill-captures/*/*', G],
  ['POST /api/v1/bill-payments', C], ['POST /api/v1/bill-payments/*/void', U],
  ['POST /api/v1/bills', C], ['POST /api/v1/bills/extract-from-attachment/*', N], ['PUT /api/v1/bills/*', U],
  ['POST /api/v1/bills/*/attach-draft', G], ['POST /api/v1/bills/*/void', U],
  // Budgets carry a version (budgets-exact-v1).
  ['POST /api/v1/budgets', C], ['WRITE /api/v1/budgets/**', V],
  // Assistant chat: the caller's own conversations.
  ['WRITE /api/v1/chat/**', N],
  // Checks.
  ['POST /api/v1/checks', C], ['POST /api/v1/checks/print', G], ['POST /api/v1/checks/reprint/*', G],
  ['POST /api/v1/checks/requeue', G], ['PUT /api/v1/checks/settings', U],
  ['POST /api/v1/checks/envelopes', N], ['POST /api/v1/checks/render', N], ['POST /api/v1/checks/test-print', N],
  ['PUT /api/v1/checks/*', U], ['PATCH /api/v1/checks/*/memo', U],
  // Company settings and users.
  // 1099 thresholds: the body states the whole set for the year.
  ['PUT /api/v1/company', U], ['PUT /api/v1/company/settings', U], ['PUT /api/v1/company/1099-thresholds', N],
  ['PUT /api/v1/company/closing-password', U], ['POST /api/v1/company/closing-password/reset', N],
  // The default invoice layout: edited as a layout through PUT /company/invoice-layouts/:id (stamped).
  ['PUT /api/v1/company/intake-settings', U], ['PUT /api/v1/company/invoice-template', N],
  ['POST /api/v1/company/invite-user', C], ['POST /api/v1/company/logo', N], ['POST /api/v1/company/setup-complete', N],
  ['POST /api/v1/company/invoice-layouts', C], ['POST /api/v1/company/invoice-layouts/*/default', N],
  ['WRITE /api/v1/company/invoice-layouts/*', U],
  ['POST /api/v1/company/permission-templates', C], ['WRITE /api/v1/company/permission-templates/*', U],
  // Team settings: an owner or admin edits them; the body states the whole value.
  ['PATCH /api/v1/company/users/*', N], ['PUT /api/v1/company/users/*/permissions', N],
  ['POST /api/v1/company/users/*/*', G],
  // Contacts.
  ['POST /api/v1/contacts', C], ['POST /api/v1/contacts/bulk-type', B], ['POST /api/v1/contacts/import', C],
  ['POST /api/v1/contacts/merge', B], ['PUT /api/v1/contacts/*', U], ['DELETE /api/v1/contacts/*', U],
  // Credit memos, refunds, statements.
  ['POST /api/v1/credit-memos', C], ['POST /api/v1/credit-memos/preview', N], ['PUT /api/v1/credit-memos/*', U],
  ['POST /api/v1/credit-memos/*/apply', G], ['POST /api/v1/credit-memos/*/unapply', G],
  ['POST /api/v1/credit-memos/*/email', N], ['POST /api/v1/credit-memos/*/email-later', N],
  ['POST /api/v1/customer-refunds', C], ['POST /api/v1/customer-statement-runs', C],
  ['POST /api/v1/customer-statements/*/*', N],
  // Daily sales.
  ['POST /api/v1/daily-sales/entries', C], ['POST /api/v1/daily-sales/entries/preview', N],
  ['PUT /api/v1/daily-sales/entries/*', U], ['DELETE /api/v1/daily-sales/entries/*', U],
  ['POST /api/v1/daily-sales/entries/*/post', G], ['POST /api/v1/daily-sales/entries/*/void', G],
  ['POST /api/v1/daily-sales/templates', C], ['POST /api/v1/daily-sales/templates/*/duplicate', C],
  ['WRITE /api/v1/daily-sales/templates/*', U], ['PUT /api/v1/daily-sales/templates/*/lines', U],
  ['POST /api/v1/dashboard/**', N],
  // Document drafts and numbers.
  ['POST /api/v1/document-drafts', C], ['PUT /api/v1/document-drafts/*', U], ['POST /api/v1/document-drafts/*/*', G],
  ['POST /api/v1/document-numbers/claim', G], ['PUT /api/v1/document-numbers/*', N],
  ['POST /api/v1/document-reading/**', N], ['POST /api/v1/downloads/**', N],
  ['POST /api/v1/duplicates/merge', B], ['POST /api/v1/duplicates/**', N],
  ['POST /api/v1/estimates', C], ['POST /api/v1/estimates/*/convert', G],
  ['POST /api/v1/export/opening-balances', C],
  ['POST /api/v1/finance-charges/assess', C], ['POST /api/v1/finance-charges/preview', N],
  ['DELETE /api/v1/forms/email-queue/*', G], ['POST /api/v1/forms/mark-printed', N],
  // AI connection Activity (U-300, U-302): every transition is a compare-and-set on the row's state.
  ['POST /api/v1/mcp-actions/*/claim', G], ['POST /api/v1/mcp-actions/*/release', G],
  ['POST /api/v1/mcp-actions/*/accept', G], ['POST /api/v1/mcp-actions/*/reject', G], ['POST /api/v1/mcp-actions/*/stop', G],
  ['POST /api/v1/mcp-actions/*/undo/start', G], ['POST /api/v1/mcp-actions/*/undo/finish', G],
  // Inventory.
  ['POST /api/v1/inventory/adjustments', C], ['WRITE /api/v1/inventory/adjustments/*', U],
  ['POST /api/v1/inventory/adjustments/*/void', U], ['POST /api/v1/inventory/counts', C],
  // Invoices.
  ['POST /api/v1/invoices', C], ['POST /api/v1/invoices/preview', N], ['PUT /api/v1/invoices/*', U],
  ['POST /api/v1/invoices/*/duplicate', C], ['POST /api/v1/invoices/*/void', U],
  ['POST /api/v1/invoices/*/mark-sent', G], ['POST /api/v1/invoices/*/sent', G], ['POST /api/v1/invoices/*/payment', G],
  ['WRITE /api/v1/invoices/*/share-link', G],
  ['POST /api/v1/invoices/*/email', N], ['POST /api/v1/invoices/*/email-later', N], ['POST /api/v1/invoices/*/remind', N],
  ['POST /api/v1/invoices/*/send', N],
  // Items, units, price levels, JE templates, transaction templates.
  ['POST /api/v1/items', C], ['POST /api/v1/items/import', C], ['WRITE /api/v1/items/*', U],
  ['POST /api/v1/unit-sets', C], ['WRITE /api/v1/unit-sets/*', U],
  ['POST /api/v1/price-levels', C], ['WRITE /api/v1/price-levels/*', U],
  // Custom fields (custom-fields-v1): definitions are company setup (Company Settings right, Q-P47u).
  ['POST /api/v1/custom-fields', C], ['WRITE /api/v1/custom-fields/*', U],
  // Projects (projects-v1): lists with stale checks, like contacts (Q-P47u).
  ['POST /api/v1/projects', C], ['WRITE /api/v1/projects/*', U],
  ['POST /api/v1/project-types', C], ['WRITE /api/v1/project-types/*', U],
  ['POST /api/v1/je-templates', C], ['POST /api/v1/je-templates/*/duplicate', C],
  ['WRITE /api/v1/je-templates/*', U], ['PUT /api/v1/je-templates/*/lines', U],
  ['POST /api/v1/templates', C], ['POST /api/v1/templates/from-transaction', C], ['POST /api/v1/templates/groups', C],
  // Transaction templates carry a version (templates-v1: 409 STALE details.version); a group is a name.
  ['WRITE /api/v1/templates/groups/*', N], ['WRITE /api/v1/templates/*', V], ['POST /api/v1/templates/*/enter', C],
  ['POST /api/v1/templates/*/occurrences/*/*', G],
  // Payments.
  ['POST /api/v1/payments/preview', N], ['POST /api/v1/payments/receive', C], ['POST /api/v1/payments/unapply', G],
  ['POST /api/v1/payments/write-off-recoveries', C], ['PUT /api/v1/payments/*', U],
  ['POST /api/v1/payments/*/apply', G], ['POST /api/v1/payments/*/bounce', G], ['POST /api/v1/payments/*/void', U],
  // 1099 preparation.
  ['WRITE /api/v1/practice/1099/account-mappings/*', N], ['POST /api/v1/practice/1099/corrections', C],
  ['POST /api/v1/practice/1099/tin-match/import', C], ['POST /api/v1/practice/1099/w9-requests', C],
  ['WRITE /api/v1/practice/1099/vendors/**', N], ['POST /api/v1/practice/1099/**', N],
  // Conditional (bank) rules.
  ['POST /api/v1/practice/conditional-rules', C], ['POST /api/v1/practice/conditional-rules/import', C],
  ['POST /api/v1/practice/conditional-rules/reorder', N], ['POST /api/v1/practice/conditional-rules/evaluate', N],
  ['WRITE /api/v1/practice/conditional-rules/*', U],
  ['POST /api/v1/practice/conditional-rules/*/fork-to-tenant', C],
  ['POST /api/v1/practice/conditional-rules/*/demote', G], ['POST /api/v1/practice/conditional-rules/*/promote', G],
  ['POST /api/v1/practice/conditional-rules/**', N],
  // Recurring schedules (recurring-guard-v1: STALE_SCHEDULE).
  ['POST /api/v1/recurring', C], ['POST /api/v1/recurring/run-due', N], ['POST /api/v1/recurring/*/post-now', G],
  ['WRITE /api/v1/recurring/*', S], ['POST /api/v1/recurring/*/archive', G], ['POST /api/v1/recurring/*/unarchive', G],
  // Resume locks the schedule and checks its state (archived, already active, ended); its stamp is optional.
  ['POST /api/v1/recurring/*/resume', G],
  // Saved reports carry a version (report-definitions).
  ['POST /api/v1/report-builder/definition-groups', C], ['WRITE /api/v1/report-builder/definition-groups/*', V],
  ['POST /api/v1/report-builder/definitions', C], ['POST /api/v1/report-builder/definitions/export', N],
  ['WRITE /api/v1/report-builder/definitions/*', V],
  // Report packs (report-packs-memorized-v1): PUT and DELETE carry expectedUpdatedAt (409 STALE).
  ['POST /api/v1/reports/packs', C], ['POST /api/v1/reports/packs/*/duplicate', C],
  ['PUT /api/v1/reports/packs/*', U], ['DELETE /api/v1/reports/packs/*', U],
  ['POST /api/v1/report-builder/**', N], ['POST /api/v1/reports/**', N],
  // Sales receipts and sales tax.
  ['POST /api/v1/sales-receipts', C], ['POST /api/v1/sales-receipts/preview', N], ['PUT /api/v1/sales-receipts/*', U],
  ['POST /api/v1/sales-receipts/*/*', N],
  ['POST /api/v1/sales-tax/payments', C], ['POST /api/v1/sales-tax/payments/preview', N],
  ['POST /api/v1/sales-tax/payments/mark-paid-through', C], ['POST /api/v1/sales-tax/payments/**', G],
  ['POST /api/v1/sales-tax/*', C], ['PUT /api/v1/sales-tax/*/*', U], ['POST /api/v1/sales-tax/*/*/*', G],
  // Tags.
  ['POST /api/v1/tags', C], ['POST /api/v1/tags/bulk-tag', B], ['POST /api/v1/tags/bulk-untag', B],
  ['POST /api/v1/tags/merge', B], ['POST /api/v1/tags/groups', C], ['PUT /api/v1/tags/groups/reorder', N],
  ['WRITE /api/v1/tags/groups/*', U], ['POST /api/v1/tags/saved-filters', C],
  ['DELETE /api/v1/tags/saved-filters/*', N], ['PUT /api/v1/tags/transactions/*', U], ['POST /api/v1/tags/*/deactivate', U], ['POST /api/v1/tags/*/reactivate', U],
  ['POST /api/v1/tags/transactions/*/*', N], ['WRITE /api/v1/tags/*', U],
  // Verify Data (U-12): a check stores a run but changes no record.
  ['POST /api/v1/integrity/checks', N],
  // Companies (tenants): rename.
  ['PATCH /api/v1/tenants/*', U],
  // Transactions (journal entries, expenses, transfers, deposits, cash sales).
  ['POST /api/v1/transactions', C], ['POST /api/v1/transactions/bulk-update', B],
  ['WRITE /api/v1/transactions/*', U], ['POST /api/v1/transactions/*/duplicate', C],
  ['POST /api/v1/transactions/*/void', U], ['POST /api/v1/transactions/*/reinstate', U],
  // U-342 (transaction-dimensions-v1): the dimension-only edit, stale-checked like the edit.
  ['PATCH /api/v1/transactions/*/dimensions', U],
  // Vendor credits and learned vendor layouts.
  ['POST /api/v1/vendor-credits', C], ['PUT /api/v1/vendor-credits/*', U], ['POST /api/v1/vendor-credits/*/void', U],
  ['WRITE /api/v1/vendor-layout-templates/**', U],
];

/**
 * Workstation PUT/PATCH/DELETE routes on a record path that are `n-a` or
 * `create` anyway, with the reason (route-classes.test.ts fails on any other).
 */
export const STALE_EXEMPT_RECORD_WRITES: Readonly<Record<string, string>> = {
  'DELETE /api/v1/ai/parse/statement/jobs/{jobId}': "the caller's own statement-reading job",
  'PATCH /api/v1/ai/parse/statement/jobs/{jobId}/transactions': "the caller's own statement-reading job",
  'PATCH /api/v1/ai/consent/{companyId}/tasks': 'AI consent switches; each call states the whole value',
  'DELETE /api/v1/attachments/{id}': 'attachments are immutable files; nothing to overwrite',
  'DELETE /api/v1/auth/passkeys/me/{id}': "the caller's own passkey",
  'PUT /api/v1/auth/passkeys/me/{id}': "the caller's own passkey",
  'DELETE /api/v1/banking/connections/{id}': 'a bank link; removing it twice is harmless',
  'DELETE /api/v1/chat/conversations/{id}': "the caller's own conversation",
  'DELETE /api/v1/practice/1099/account-mappings/{accountId}': 'one mapping per account; the call states the whole value',
  'PUT /api/v1/practice/1099/account-mappings/{formBox}': 'one mapping per box; the body states the whole value',
  'DELETE /api/v1/practice/1099/vendors/{contactId}/exclude': 'an exclusion switch; the call states the whole value',
  'PUT /api/v1/practice/1099/vendors/{contactId}/profile': 'the 1099 profile; the body states the whole value',
  'DELETE /api/v1/tags/saved-filters/{id}': "the caller's own saved filter",
  'DELETE /api/v1/users/me/tfa/devices/{id}': "the caller's own trusted device",
  'PUT /api/v1/templates/groups/{id}': 'a template group is a name; the body states the whole value',
  'DELETE /api/v1/templates/groups/{id}': 'a template group is a name; its templates stay',
  'PUT /api/v1/document-numbers/{type}': 'the next number of a kind; the body states the whole value (claims are state-guarded)',
  'PATCH /api/v1/company/users/{userId}': 'team settings an owner or admin edits; the body states the whole value',
  'PUT /api/v1/company/users/{userId}/permissions': 'team permissions an owner or admin edits; the body states the whole value',
};

/**
 * Stale-checked writes that can also create (U-292b). The body must carry
 * `expectedUpdatedAt` (the key is required by the schema); `null` is a stamp
 * that says "I read it and nothing was stored", the service creates only then
 * and answers 409 STALE when a record exists. So in LAN mode an explicit
 * `null` body stamp counts as carried here (an absent key is still 428). On
 * every other route `null` is no stamp. Each line has its reason; the test
 * checks the list against the spec both ways.
 */
export const NULL_STAMP_CREATES: Readonly<Record<string, string>> = {
  'PUT /api/v1/vendor-layout-templates': 'create or replace by (vendor, fingerprint); null creates only',
  'PUT /api/v1/company/intake-settings': 'the intake folders; null before the first save',
};

/**
 * Stale-checked writes on a path with no record id: settings rows that always
 * exist (one per company), so no call ever creates one. Any other stale write
 * without a path parameter must be on NULL_STAMP_CREATES (route-classes.test.ts).
 */
export const STALE_SINGLETON_WRITES: Readonly<Record<string, string>> = {
  'PUT /api/v1/company': 'the company row; exists from company creation',
  'PUT /api/v1/company/settings': 'settings on the company row',
  'PUT /api/v1/company/closing-password': 'the closing password on the company row',
  'PUT /api/v1/checks/settings': 'check settings on the company row',
};

// ── Matching ─────────────────────────────────────────────────────────

interface CompiledRule {
  method: string; // upper case, '*' or 'WRITE'
  segments: string[]; // without a trailing '**'
  rest: boolean; // trailing '/**'
}

function compile(rule: string): CompiledRule {
  const space = rule.indexOf(' ');
  if (space < 0) throw new Error(`route-classes: bad rule "${rule}"`);
  const method = rule.slice(0, space).toUpperCase();
  let path = rule.slice(space + 1);
  let rest = false;
  if (path.endsWith('/**')) {
    rest = true;
    path = path.slice(0, -3);
  }
  return { method, segments: splitPath(path), rest };
}

// Lower case: Express routes ignore case, so `/API/V1/Desktop/...` must
// classify as `/api/v1/desktop/...`. Empty segments (`//`, a trailing `/`)
// are dropped, as Express's non-strict routing ignores a trailing slash.
function splitPath(path: string): string[] {
  return path.split('?')[0]!.toLowerCase().split('/').filter((s) => s.length > 0);
}

function methodMatches(ruleMethod: string, method: string): boolean {
  if (ruleMethod === '*') return true;
  if (ruleMethod === 'WRITE') return isMutating(method);
  return ruleMethod === method;
}

function matches(rule: CompiledRule, method: string, segs: string[]): boolean {
  if (!methodMatches(rule.method, method)) return false;
  if (rule.rest ? segs.length < rule.segments.length : segs.length !== rule.segments.length) return false;
  return rule.segments.every((r, i) => {
    if (r === '*') return true;
    // `bulk-*`: a literal prefix within one segment.
    if (r.length > 1 && r.endsWith('*')) return segs[i]!.startsWith(r.slice(0, -1)) && !segs[i]!.startsWith('{');
    return r === segs[i];
  });
}

const HOST = LAN_HOST_RULES.map(compile);
const WORKSTATION = LAN_WORKSTATION_RULES.map(compile);
const STALE = STALE_RULES.map(([r, c]) => [compile(r), c] as const);

/**
 * The LAN class of a request or an OpenAPI operation. `path` may be a
 * concrete request path or an OpenAPI template; a query string is ignored.
 */
export function lanClassOf(method: string, path: string): LanClass {
  const m = method.toUpperCase();
  const segs = splitPath(path);
  if (HOST.some((r) => matches(r, m, segs))) return 'host';
  if (WORKSTATION.some((r) => matches(r, m, segs))) return 'workstation';
  return 'host';
}

/**
 * A matcher for a list of rules in the pattern language above (first used
 * by the maintenance drain, U-293). `path` may be a request path or a template.
 */
export function routeMatcher(rules: readonly string[]): (method: string, path: string) => boolean {
  const compiled = rules.map(compile);
  return (method, path) => {
    const m = method.toUpperCase();
    const segs = splitPath(path);
    return compiled.some((r) => matches(r, m, segs));
  };
}

/** The stale class of a mutating operation; null for reads and for unclassified workstation writes. */
export function staleClassOf(method: string, path: string): StaleClass | null {
  const m = method.toUpperCase();
  if (!isMutating(m)) return null;
  const segs = splitPath(path);
  for (const [rule, cls] of STALE) if (matches(rule, m, segs)) return cls;
  // A host-only write has one writer, so nothing is overwritten unseen.
  return lanClassOf(m, path) === 'host' ? 'n-a' : null;
}

/** OpenAPI extensions for one operation (the export adds them to every operation). */
export function routeClassExtensions(method: string, path: string): Record<`x-${string}`, string> {
  const ext: Record<`x-${string}`, string> = { 'x-lan': lanClassOf(method, path) };
  const stale = staleClassOf(method, path);
  if (stale) ext['x-stale'] = stale;
  // U-299 (agent-allow-list-v1): the MCP action class and step kind of an
  // operation an agent may call; absent means refused for agents.
  const agent = mcpAgentRuleOf(method, path, { template: true });
  if (agent) {
    ext['x-mcp'] = agent.cls;
    ext['x-mcp-step'] = agent.stepKind;
    // mcp-classes-v2: body fields that, when present and not null, make the request Create instead (comma-separated).
    const createIf = MCP_CREATE_IF_BODY[agent.pattern];
    if (createIf) ext['x-mcp-create-if'] = createIf.join(',');
  }
  return ext;
}

const NULL_STAMP = Object.keys(NULL_STAMP_CREATES).map(compile);

/** True when an explicit null `expectedUpdatedAt` is a stamp on (method, path) (NULL_STAMP_CREATES). */
export function acceptsNullStamp(method: string, path: string): boolean {
  const m = method.toUpperCase();
  const segs = splitPath(path);
  return NULL_STAMP.some((r) => matches(r, m, segs));
}

/** Test hook: the rule strings that never matched any of the given operations. */
export function unusedRules(ops: ReadonlyArray<{ method: string; path: string }>): string[] {
  const used = new Set<string>();
  const all: Array<[string, CompiledRule]> = [
    ...LAN_HOST_RULES.map((r, i) => [`lan-host:${r}`, HOST[i]!] as [string, CompiledRule]),
    ...LAN_WORKSTATION_RULES.map((r, i) => [`lan-ws:${r}`, WORKSTATION[i]!] as [string, CompiledRule]),
    ...STALE_RULES.map(([r], i) => [`stale:${r}`, STALE[i]![0]] as [string, CompiledRule]),
  ];
  for (const op of ops) {
    const m = op.method.toUpperCase();
    const segs = splitPath(op.path);
    for (const [key, rule] of all) if (matches(rule, m, segs)) used.add(key);
  }
  return all.map(([k]) => k).filter((k) => !used.has(k));
}

// ── MCP agent allow-list (U-299, agent-allow-list-v1) ────────────────

/**
 * What an agent principal (an AI connection, agent-principal-v1) may call.
 * Default refuse: an agent request whose route matches no rule here, of any
 * method including GET, is 403 MCP_OFF_LIMITS (services/agent-gate.ts, run
 * from apiKeyAuth). The action class of a request is read from its rule,
 * never from the caller; only a rule in MCP_CREATE_IF_BODY becomes `create`
 * when its body has one of the listed fields (mcp-classes-v2).
 *
 * - `read`: a GET, or a POST that changes nothing (`n-a`: previews, report runs).
 * - `create`: makes new records (a posting, a list entry, an accepted feed line).
 * - `edit`: changes one existing record; only on stale-stamped routes (S11),
 *   apart from MCP_EDIT_UNSTAMPED.
 * - `deleteVoid`: void, delete or inactivate one record.
 * - `sendPrint`: queue a form to email or print later (PR-A3: never send now).
 *
 * `stepKind` (U-300's step ledger): `ledger` writes record the entity they
 * made or changed (a resend must find it); `setIdem` writes state a set
 * (ticks, inactive) and are safe to repeat; `none` for reads and email.
 *
 * Patterns: `METHOD /path`. In the path, `{id}` is one segment that must be a
 * UUID in a request (so `PUT /accounts/{id}` never takes `PUT /accounts/bulk`)
 * and `{*}` is any one segment; both stand only for a route parameter when an
 * OpenAPI template is classified. There are no wildcards across segments, so
 * a route added later is refused until it is listed here on purpose
 * (route-classes.test.ts walks every mounted route).
 */
export type McpActionClass = 'read' | 'create' | 'edit' | 'deleteVoid' | 'sendPrint';
export type McpStepKind = 'ledger' | 'setIdem' | 'none';
export const MCP_ACTION_CLASSES: readonly McpActionClass[] = ['read', 'create', 'edit', 'deleteVoid', 'sendPrint'];

const RD = 'read' as const;
const CR = 'create' as const;
const ED = 'edit' as const;
const DV = 'deleteVoid' as const;
const SP = 'sendPrint' as const;

export const MCP_AGENT_RULES: ReadonlyArray<readonly [string, McpActionClass, McpStepKind]> = [
  // Accounts (a list), registers. DELETE on accounts, contacts and items makes the record inactive (never a hard delete).
  ['GET /api/v1/accounts', RD, 'none'], ['GET /api/v1/accounts/{id}', RD, 'none'],
  ['GET /api/v1/accounts/{id}/ledger', RD, 'none'], ['GET /api/v1/accounts/{id}/register', RD, 'none'],
  ['GET /api/v1/accounts/{id}/register/summary', RD, 'none'],
  ['POST /api/v1/accounts', CR, 'ledger'], ['PUT /api/v1/accounts/{id}', ED, 'ledger'], ['DELETE /api/v1/accounts/{id}', DV, 'setIdem'],
  // Contacts (customers, vendors).
  ['GET /api/v1/contacts', RD, 'none'], ['GET /api/v1/contacts/{id}', RD, 'none'],
  ['GET /api/v1/contacts/{id}/transactions', RD, 'none'], ['GET /api/v1/contacts/{id}/suggest-account', RD, 'none'],
  ['POST /api/v1/contacts', CR, 'ledger'], ['PUT /api/v1/contacts/{id}', ED, 'ledger'], ['DELETE /api/v1/contacts/{id}', DV, 'setIdem'],
  // Items, price levels, units of measure, payment terms.
  ['GET /api/v1/items', RD, 'none'], ['GET /api/v1/items/{id}', RD, 'none'], ['GET /api/v1/items/reorder-alerts', RD, 'none'],
  ['POST /api/v1/items', CR, 'ledger'], ['PUT /api/v1/items/{id}', ED, 'ledger'], ['DELETE /api/v1/items/{id}', DV, 'setIdem'],
  ['GET /api/v1/price-levels', RD, 'none'], ['GET /api/v1/price-levels/{id}', RD, 'none'],
  ['POST /api/v1/price-levels', CR, 'ledger'], ['PUT /api/v1/price-levels/{id}', ED, 'ledger'],
  ['GET /api/v1/unit-sets', RD, 'none'], ['GET /api/v1/unit-sets/{id}', RD, 'none'],
  ['POST /api/v1/unit-sets', CR, 'ledger'], ['PUT /api/v1/unit-sets/{id}', ED, 'ledger'],
  // Custom field definitions: read only (adding or changing them is company setup); values ride on contacts, items and lines.
  ['GET /api/v1/custom-fields', RD, 'none'], ['GET /api/v1/custom-fields/{id}', RD, 'none'],
  // Projects (projects-v1, contacts right): read only.
  ['GET /api/v1/projects', RD, 'none'], ['GET /api/v1/projects/{id}', RD, 'none'],
  ['GET /api/v1/project-types', RD, 'none'], ['GET /api/v1/project-types/{id}', RD, 'none'],
  ['GET /api/v1/payment-terms', RD, 'none'],
  // Tags.
  ['GET /api/v1/tags', RD, 'none'], ['GET /api/v1/tags/{id}', RD, 'none'], ['GET /api/v1/tags/{id}/usage', RD, 'none'],
  ['GET /api/v1/tags/groups/list', RD, 'none'], ['GET /api/v1/tags/usage-summary', RD, 'none'],
  ['POST /api/v1/tags', CR, 'ledger'], ['PUT /api/v1/tags/{id}', ED, 'ledger'],
  ['PUT /api/v1/tags/transactions/{id}', ED, 'ledger'],
  // U-302: tag inactivate as accounts / contacts / items (the edit refuses isActive from an agent).
  ['POST /api/v1/tags/{id}/deactivate', DV, 'setIdem'],
  // Transactions: journal entries, transfers, deposits, expenses, card charges, owner money, loan payments.
  ['GET /api/v1/transactions', RD, 'none'], ['GET /api/v1/transactions/{id}', RD, 'none'],
  ['GET /api/v1/transactions/{id}/activity', RD, 'none'], ['GET /api/v1/transactions/{id}/related', RD, 'none'],
  ['GET /api/v1/journal-entries/next-number', RD, 'none'],
  // U-302: which types a Delete/Void can be put back (the engine also refuses the others at propose).
  ['GET /api/v1/transactions/reinstate-support', RD, 'none'],
  ['POST /api/v1/transactions', CR, 'ledger'], ['PUT /api/v1/transactions/{id}', ED, 'ledger'],
  ['POST /api/v1/transactions/{id}/void', DV, 'ledger'], ['DELETE /api/v1/transactions/{id}', DV, 'ledger'],
  // U-342: tags and custom line values only; a closed period is 423 for AI connections (U-298).
  ['PATCH /api/v1/transactions/{id}/dimensions', ED, 'ledger'],
  // Checks.
  ['GET /api/v1/checks', RD, 'none'], ['GET /api/v1/checks/print-queue', RD, 'none'], ['GET /api/v1/checks/spoiled', RD, 'none'],
  ['POST /api/v1/checks', CR, 'ledger'], ['PUT /api/v1/checks/{id}', ED, 'ledger'], ['PATCH /api/v1/checks/{id}/memo', ED, 'ledger'],
  // Bills, bill payments (pay bills), vendor credits.
  ['GET /api/v1/bills', RD, 'none'], ['GET /api/v1/bills/{id}', RD, 'none'], ['GET /api/v1/bills/payable', RD, 'none'],
  ['GET /api/v1/bills/terms-dates', RD, 'none'], ['GET /api/v1/bills/vendor-summary', RD, 'none'],
  ['POST /api/v1/bills', CR, 'ledger'], ['PUT /api/v1/bills/{id}', ED, 'ledger'], ['POST /api/v1/bills/{id}/void', DV, 'ledger'],
  ['GET /api/v1/bill-payments', RD, 'none'], ['GET /api/v1/bill-payments/{id}', RD, 'none'],
  ['GET /api/v1/bill-payments/posting-defaults', RD, 'none'],
  ['POST /api/v1/bill-payments', CR, 'ledger'], ['POST /api/v1/bill-payments/{id}/void', DV, 'ledger'],
  ['GET /api/v1/vendor-credits', RD, 'none'], ['GET /api/v1/vendor-credits/{id}', RD, 'none'],
  ['GET /api/v1/vendor-credits/available/{id}', RD, 'none'],
  ['POST /api/v1/vendor-credits', CR, 'ledger'], ['PUT /api/v1/vendor-credits/{id}', ED, 'ledger'],
  ['POST /api/v1/vendor-credits/{id}/void', DV, 'ledger'],
  // Invoices.
  ['GET /api/v1/invoices', RD, 'none'], ['GET /api/v1/invoices/{id}', RD, 'none'], ['POST /api/v1/invoices/preview', RD, 'none'],
  ['POST /api/v1/invoices', CR, 'ledger'], ['PUT /api/v1/invoices/{id}', ED, 'ledger'], ['POST /api/v1/invoices/{id}/void', DV, 'ledger'],
  // PR-A3 (SF-1): an agent queues email in the Outbox (email-later) only; sending now is a person's (MCP_AGENT_REFUSED).
  ['POST /api/v1/invoices/{id}/email-later', SP, 'none'],
  // Receive payment, bad-debt recovery.
  ['GET /api/v1/payments', RD, 'none'], ['GET /api/v1/payments/{id}', RD, 'none'], ['GET /api/v1/payments/credits', RD, 'none'],
  ['GET /api/v1/payments/deposits-on-hand', RD, 'none'], ['GET /api/v1/payments/pending-deposits', RD, 'none'],
  ['GET /api/v1/payments/for-invoice/{id}', RD, 'none'], ['GET /api/v1/payments/open-invoices/{id}', RD, 'none'],
  ['GET /api/v1/payments/write-offs', RD, 'none'], ['GET /api/v1/payments/write-off-recoveries/{id}', RD, 'none'],
  ['POST /api/v1/payments/preview', RD, 'none'],
  ['POST /api/v1/payments/receive', CR, 'ledger'], ['PUT /api/v1/payments/{id}', ED, 'ledger'],
  ['POST /api/v1/payments/{id}/void', DV, 'ledger'], ['POST /api/v1/payments/write-off-recoveries', CR, 'ledger'],
  // Credit memos, refunds, sales receipts.
  ['GET /api/v1/credit-memos/{id}', RD, 'none'], ['POST /api/v1/credit-memos/preview', RD, 'none'],
  ['POST /api/v1/credit-memos', CR, 'ledger'], ['PUT /api/v1/credit-memos/{id}', ED, 'ledger'],
  ['POST /api/v1/credit-memos/{id}/email-later', SP, 'none'],
  ['GET /api/v1/customer-refunds/{id}', RD, 'none'], ['POST /api/v1/customer-refunds', CR, 'ledger'],
  ['GET /api/v1/sales-receipts/{id}', RD, 'none'], ['POST /api/v1/sales-receipts/preview', RD, 'none'],
  ['POST /api/v1/sales-receipts', CR, 'ledger'], ['PUT /api/v1/sales-receipts/{id}', ED, 'ledger'],
  ['POST /api/v1/sales-receipts/{id}/email-later', SP, 'none'],
  // Sales tax: the lists, what is owed, pay sales tax.
  ...['agencies', 'codes', 'exemptions', 'items'].flatMap((l) => [
    [`GET /api/v1/sales-tax/${l}`, RD, 'none'], [`GET /api/v1/sales-tax/${l}/{id}`, RD, 'none'],
    [`POST /api/v1/sales-tax/${l}`, CR, 'ledger'], [`PUT /api/v1/sales-tax/${l}/{id}`, ED, 'ledger'],
    [`POST /api/v1/sales-tax/${l}/{id}/deactivate`, DV, 'setIdem'],
  ] as Array<readonly [string, McpActionClass, McpStepKind]>),
  ['GET /api/v1/sales-tax/owed', RD, 'none'], ['GET /api/v1/sales-tax/payments', RD, 'none'],
  ['GET /api/v1/sales-tax/payments/{id}', RD, 'none'], ['POST /api/v1/sales-tax/payments/preview', RD, 'none'],
  ['POST /api/v1/sales-tax/payments', CR, 'ledger'],
  // Inventory adjust and count.
  ['GET /api/v1/inventory/adjustments/{id}', RD, 'none'], ['GET /api/v1/inventory/count-sheet', RD, 'none'],
  ['POST /api/v1/inventory/adjustments', CR, 'ledger'], ['PUT /api/v1/inventory/adjustments/{id}', ED, 'ledger'],
  ['POST /api/v1/inventory/adjustments/{id}/void', DV, 'ledger'], ['DELETE /api/v1/inventory/adjustments/{id}', DV, 'ledger'],
  ['POST /api/v1/inventory/counts', CR, 'ledger'],
  // Finance charges.
  ['GET /api/v1/finance-charges', RD, 'none'], ['POST /api/v1/finance-charges/preview', RD, 'none'],
  ['POST /api/v1/finance-charges/assess', CR, 'ledger'],
  // Daily sales: create, then post.
  ['GET /api/v1/daily-sales/entries', RD, 'none'], ['GET /api/v1/daily-sales/entries/{id}', RD, 'none'],
  ['GET /api/v1/daily-sales/templates', RD, 'none'], ['GET /api/v1/daily-sales/templates/{id}', RD, 'none'],
  ['POST /api/v1/daily-sales/entries/preview', RD, 'none'],
  ['POST /api/v1/daily-sales/entries', CR, 'ledger'], ['POST /api/v1/daily-sales/entries/{id}/post', CR, 'ledger'],
  ['PUT /api/v1/daily-sales/entries/{id}', ED, 'ledger'],
  ['POST /api/v1/daily-sales/entries/{id}/void', DV, 'ledger'],
  // Bank feed: lines, accept (and split), bank rules.
  ['GET /api/v1/banking/feed', RD, 'none'], ['GET /api/v1/banking/feed/counts', RD, 'none'],
  ['GET /api/v1/banking/feed/suggest-account', RD, 'none'], ['GET /api/v1/banking/feed/accept-groups/{id}', RD, 'none'],
  ['GET /api/v1/banking/feed/{id}/match-candidates', RD, 'none'], ['GET /api/v1/banking/feed/{id}/transfer-candidates', RD, 'none'],
  ['GET /api/v1/banking/feed/{id}/deposit-groupings', RD, 'none'],
  ['POST /api/v1/banking/feed/accept', CR, 'ledger'],
  ['GET /api/v1/practice/conditional-rules', RD, 'none'], ['GET /api/v1/practice/conditional-rules/{id}', RD, 'none'],
  ['GET /api/v1/practice/conditional-rules/bank-source-accounts', RD, 'none'],
  ['POST /api/v1/practice/conditional-rules', CR, 'ledger'], ['PUT /api/v1/practice/conditional-rules/{id}', ED, 'ledger'],
  // Reconciliation: status, start (with charges), ticks, finish; statements.
  ['GET /api/v1/banking/reconciliations', RD, 'none'], ['GET /api/v1/banking/reconciliations/{id}', RD, 'none'],
  ['GET /api/v1/banking/reconciliations/{id}/proof', RD, 'none'],
  ['GET /api/v1/banking/reconciliations/{id}/statement-matches', RD, 'none'],
  ['GET /api/v1/banking/statements', RD, 'none'], ['GET /api/v1/banking/reconciliations/preview', RD, 'none'],
  // mcp-classes-v2 (Q-334): starting is Edit; a start that enters a service charge or interest is Create (MCP_CREATE_IF_BODY).
  ['POST /api/v1/banking/reconciliations', ED, 'ledger'],
  ['PUT /api/v1/banking/reconciliations/{id}/lines', ED, 'setIdem'],
  ['POST /api/v1/banking/reconciliations/{id}/complete', ED, 'ledger'],
  // Documents: drafts, bill capture, attachments.
  ['GET /api/v1/document-drafts', RD, 'none'], ['GET /api/v1/document-drafts/{id}', RD, 'none'],
  ['GET /api/v1/document-drafts/{id}/duplicates', RD, 'none'],
  ['POST /api/v1/document-drafts', CR, 'ledger'], ['PUT /api/v1/document-drafts/{id}', ED, 'ledger'],
  ['POST /api/v1/document-drafts/{id}/convert', CR, 'ledger'],
  ['GET /api/v1/bill-captures', RD, 'none'], ['GET /api/v1/bill-captures/{id}', RD, 'none'],
  ['POST /api/v1/bill-captures/{id}/enter', CR, 'ledger'],
  ['GET /api/v1/attachments', RD, 'none'], ['GET /api/v1/attachments/{id}', RD, 'none'],
  ['GET /api/v1/attachments/library', RD, 'none'],
  ['GET /api/v1/attachments/unlinked', RD, 'none'],
  // mcp-classes-v2 (Q-333): attaching a document in the app to a record is Edit; adding a new file is Create.
  ['POST /api/v1/attachments', CR, 'ledger'], ['POST /api/v1/attachments/{id}/link', ED, 'ledger'],
  // U-302: detach (the file stays in the library) is Delete/Void; statement match is a tick (Edit, set semantics).
  ['POST /api/v1/attachments/{id}/unlink', DV, 'ledger'],
  ['POST /api/v1/banking/statement-lines/{id}/confirm', ED, 'setIdem'],
  // Customer statements: preview and email.
  ['GET /api/v1/customer-statements', RD, 'none'], ['GET /api/v1/customer-statements/{id}', RD, 'none'],
  ['POST /api/v1/customer-statement-runs', CR, 'ledger'],
  ['POST /api/v1/customer-statements/{id}/email-later', SP, 'none'],
  // Print and email queues.
  ['GET /api/v1/forms/print-queue', RD, 'none'], ['GET /api/v1/forms/email-queue', RD, 'none'],
  // Reports (the owner's reports; report packs and TB working papers are firm tools).
  ...[
    'account-activity-summary', 'account-report', 'ap-1099-prep', 'ap-aging-detail', 'ap-aging-summary', 'ar-aging-detail',
    'ar-aging-summary', 'assets-by-account', 'balance-sheet', 'bank-balances', 'bank-reconciliation-summary',
    'bill-payment-history', 'cash-flow', 'catalog', 'check-register', 'closing-date-exceptions', 'customer-balance-detail',
    'customer-balance-summary', 'customer-statement', 'customer-statements', 'deposit-detail', 'equity-by-account',
    'exemptions-expiring', 'expense-by-category', 'expense-by-vendor', 'general-ledger', 'inventory-stock-status',
    'inventory-valuation', 'inventory-valuation-detail', 'invoice-list', 'journal-entry-report', 'liabilities-by-account',
    'profit-loss', 'project-profitability', 'reconciliation-detail', 'reconciliation-discrepancy', 'reorder', 'revenue-by-category',
    'sales-by-customer', 'sales-by-item', 'sales-tax-liability', 'sales-tax-payments', 'taxable-sales-summary',
    'transaction-list', 'transaction-list-by-vendor', 'trial-balance', 'unbilled-costs', 'unpaid-bills', 'vendor-1099-summary',
    'vendor-balance-detail', 'vendor-balance-summary', 'vendor-statement',
  ].map((r) => [`GET /api/v1/reports/${r}`, RD, 'none'] as const),
  ['POST /api/v1/reports/general-ledger', RD, 'none'], ['POST /api/v1/reports/transaction-list', RD, 'none'],
  ['GET /api/v1/report-builder/definitions', RD, 'none'], ['GET /api/v1/report-builder/definitions/{id}', RD, 'none'],
  ['GET /api/v1/report-builder/definition-groups', RD, 'none'], ['GET /api/v1/report-builder/fields', RD, 'none'],
  ['GET /api/v1/report-builder/starters', RD, 'none'],
  ['POST /api/v1/report-builder/run', RD, 'none'], ['POST /api/v1/report-builder/run/detail', RD, 'none'],
  // The audit trail; the next form numbers.
  ['GET /api/v1/audit-log', RD, 'none'],
  ['GET /api/v1/document-numbers', RD, 'none'], ['GET /api/v1/document-numbers/next', RD, 'none'],
  // The agent's own Activity rows (U-300): propose, read, start applying, report a failure. They touch no books, so
  // they are 'read' (x-stale n-a) and need only MCP on; the gate checks the write's own class at each step.
  ['GET /api/v1/mcp-actions', RD, 'none'], ['GET /api/v1/mcp-actions/{id}', RD, 'none'], ['POST /api/v1/mcp-actions', RD, 'none'],
  ['POST /api/v1/mcp-actions/{id}/apply', RD, 'none'], ['POST /api/v1/mcp-actions/{id}/fail', RD, 'none'],
  ['POST /api/v1/mcp-actions/{id}/interrupt', RD, 'none'],
  // U-302: an agent's compensation calls (reversing its own committed step) are not rules here: the gate binds them
  // first (services/mcp-undo.ts REVERSAL_ROUTES), so they are never proposable and never reachable otherwise.
];

/**
 * `edit` rules on routes that take no stale stamp yet, with the reason
 * (route-classes.test.ts allows no other). Each must gain its stamp in U-300.
 */
export const MCP_EDIT_UNSTAMPED: Readonly<Record<string, string>> = {
  'PUT /api/v1/banking/reconciliations/{id}/lines': 'ticks are set-semantics under the worksheet lock; U-300 sends the stamps GET /reconciliations/preview reports',
  'POST /api/v1/banking/statement-lines/{id}/confirm': 'statement match ticks the worksheet line under the worksheet lock (as the ticks); undone by unticking it (U-302)',
  'POST /api/v1/banking/reconciliations/{id}/complete': 'finish is state-guarded (in progress, difference exactly 0); the worksheet ticks carry the stamps',
  // mcp-classes-v2 (Q-334, Q-333).
  'POST /api/v1/banking/reconciliations': 'start makes the worksheet; one in progress per account (409 RECONCILIATION_IN_PROGRESS), so nothing is overwritten',
  'POST /api/v1/attachments/{id}/link': 'links a document that is on no record (one on another record is refused), so nothing is overwritten; undone by detach',
};

/**
 * mcp-classes-v2: an `edit` rule whose request is `create` when its JSON
 * body has any of these fields present and not null (Q-334: entering a
 * service charge or interest at the start of a reconciliation). The
 * export writes them as `x-mcp-create-if`.
 */
export const MCP_CREATE_IF_BODY: Readonly<Record<string, readonly string[]>> = {
  'POST /api/v1/banking/reconciliations': ['serviceCharge', 'interest'],
};

/** The class of one agent request (or proposed step) on `rule`, given its parsed JSON body (MCP_CREATE_IF_BODY). */
export function mcpClassForBody(rule: { pattern: string; cls: McpActionClass }, body: unknown): McpActionClass {
  const fields = MCP_CREATE_IF_BODY[rule.pattern];
  if (!fields || !body || typeof body !== 'object' || Array.isArray(body)) return rule.cls;
  const b = body as Record<string, unknown>;
  return fields.some((f) => b[f] !== undefined && b[f] !== null) ? 'create' : rule.cls;
}

/**
 * Routes an agent may never call, with the reason; matched with the x-lan
 * pattern language (`*`, `bulk-*`, a trailing `/**`, `WRITE`). Checked before
 * MCP_AGENT_RULES, and route-classes.test.ts requires that no mounted route
 * is on both lists and that every mounted route is on one of them. Q-332
 * (users, roles, MCP settings and connections, the closing date and its
 * password, backup, restore, company delete) plus Q-A11f (bank file import,
 * imports, payroll import, bulk entry, templates, company information and
 * settings, export and transfer, verify data, LAN, sign-in).
 */
export const MCP_AGENT_REFUSED: Readonly<Record<string, string>> = {
  // Q-332: users, roles, MCP connections and keys; company settings, the closing date and its password; company delete.
  '* /api/v1/users/**': 'users and the signed-in user (Q-332, Q-A11f my sign-in)',
  '* /api/v1/company/**': 'company information, settings, users, roles, closing date and password, company delete (Q-332, Q-A11f)',
  '* /api/v1/mcp-connections/**': 'MCP connections (Q-332)',
  '* /api/v1/mcp-settings/**': 'MCP settings (Q-332)',
  'POST /api/v1/mcp-actions/*/claim': 'a person opens a change in a form (Q-A11d)', 'POST /api/v1/mcp-actions/*/release': 'a person closes the form (Q-A11d)',
  'POST /api/v1/mcp-actions/*/accept': 'only a person accepts (Q-A11d)', 'POST /api/v1/mcp-actions/*/reject': 'only a person rejects (Q-A11d)',
  'POST /api/v1/mcp-actions/*/stop': 'only a person stops a change stuck applying (A11 review)',
  'POST /api/v1/mcp-actions/after-restore': 'restore (Q-332, Q-A11k)',
  'POST /api/v1/mcp-actions/*/undo/*': 'only a person undoes a change (Q-331, U-302)',
  '* /api/v1/api-keys/**': 'API keys (Q-332)',
  '* /api/v1/tenant-settings/**': 'company settings (Q-A11f)',
  '* /api/v1/settings/**': 'settings (Q-A11f)',
  '* /api/v1/tb/**': 'trial balance: the closing date and firm working papers (Q-332)',
  '* /api/v1/auth/**': 'sign-in (Q-A11f)',
  '* /api/v1/desktop/**': 'desktop host: first run, recovery, secrets, LAN (Q-A11f)',
  '* /api/v1/admin/**': 'install administration (Q-332)',
  '* /api/v1/firms/**': 'firm administration (Q-332)',
  '* /api/v1/firm-invites/**': 'firm administration (Q-332)',
  // Q-332: backup, restore, company files; Q-A11f export and transfer.
  '* /api/v1/backup/**': 'backup and restore (Q-332)',
  '* /api/v1/remote-backup/**': 'backup (Q-332)',
  '* /api/v1/tenant-export/**': 'export and transfer (Q-332, Q-A11f)',
  '* /api/v1/tenant-archives/**': 'archives, restore (Q-332)',
  '* /api/v1/tenants/**': 'company files, archives, delete (Q-332)',
  '* /api/v1/export/**': 'export (Q-A11f)',
  '* /api/v1/integrity/**': 'Verify Data (Q-A11f)',
  // Q-A11f: imports, bulk entry, templates.
  '* /api/v1/imports/**': 'imports (Q-A11f)',
  '* /api/v1/payroll-import/**': 'payroll import (Q-A11f)',
  '* /api/v1/batch/**': 'bulk entry (Q-A11f)',
  '* /api/v1/templates/**': 'transaction templates (Q-A11f)',
  '* /api/v1/je-templates/**': 'journal entry templates (Q-A11f)',
  '* /api/v1/recurring/**': 'recurring schedules post without a person (templates, Q-A11f)',
  '* /api/v1/duplicates/**': 'duplicate merge is a bulk change',
  '* /api/v1/budgets/**': 'not an MCP tool',
  '* /api/v1/check-signatures/**': 'check signatures',
  '* /api/v1/sensitive-doors/**': 'who sees which accounts (Q-332)',
  '* /api/v1/vendor-layout-templates/**': 'learned document layouts (templates, Q-A11f)',
  '* /api/v1/extractions/**': 'statement reading jobs (bank file import, Q-A11f)',
  '* /api/v1/document-reading/**': 'document reading runs on the desktop host',
  '* /api/v1/downloads/**': 'download tokens are session-only',
  '* /api/v1/ai/**': 'the engine AI features',
  '* /api/v1/chat/**': 'the engine assistant chat',
  '* /api/v1/knowledge/**': 'the engine assistant knowledge',
  '* /api/v1/plaid/**': 'bank connections',
  '* /api/v1/stripe/**': 'payments setup',
  '* /api/v1/share/**': 'share links',
  '* /api/v1/help/**': 'Live Help screen sharing',
  '* /api/v1/tax-estimator/**': 'firm tool',
  '* /api/v1/coa-templates/**': 'company setup',
  '* /api/v1/fs-fonts/**': 'firm statements',
  '* /api/v1/csp-report': 'browser report',
  '* /api/v1/public/**': 'public pages (no API key)',
  // Practice: firm tools; only the bank rules are listed above.
  '* /api/v1/practice/1099/**': 'firm tool',
  '* /api/v1/practice/accruals/**': 'firm tool',
  '* /api/v1/practice/bank-connections/**': 'firm tool',
  '* /api/v1/practice/checks/**': 'firm tool',
  '* /api/v1/practice/classification/**': 'firm tool',
  '* /api/v1/practice/client-rules-overview/**': 'firm tool',
  '* /api/v1/practice/contacts/**': 'firm tool',
  '* /api/v1/practice/document-requests/**': 'firm tool',
  '* /api/v1/practice/portal-receipts/**': 'firm tool',
  '* /api/v1/practice/portal/**': 'firm tool',
  '* /api/v1/practice/receipts/**': 'firm tool',
  '* /api/v1/practice/recurring-doc-requests/**': 'firm tool',
  '* /api/v1/practice/reports/**': 'firm tool',
  '* /api/v1/practice/settings/**': 'firm tool',
  '* /api/v1/practice/uncategorized/**': 'firm tool',
  'WRITE /api/v1/practice/conditional-rules/import': 'rules import (imports, Q-A11f)',
  '* /api/v1/practice/conditional-rules/export.csv': 'export (Q-A11f)',
  '* /api/v1/practice/conditional-rules/export.json': 'export (Q-A11f)',
  '* /api/v1/practice/conditional-rules/reorder': 'reorders every rule (bulk)',
  '* /api/v1/practice/conditional-rules/evaluate': 'firm rule tester',
  '* /api/v1/practice/conditional-rules/sandbox/**': 'firm rule tester',
  '* /api/v1/practice/conditional-rules/suggestions/**': 'rule suggestions',
  'WRITE /api/v1/practice/conditional-rules/*/*': 'promote, demote, fork: firm rule library',
  'POST /api/v1/practice/conditional-rules/*/global-match/preview': 'firm rule library: accounts and vendors at other clients',
  'GET /api/v1/practice/conditional-rules/*/audit': 'firm rule library',
  'GET /api/v1/practice/conditional-rules/*/tenant-overrides': 'firm rule library',
  // Bulk, import and export routes inside the book families (Q-A11f).
  'PUT /api/v1/accounts/bulk': 'bulk change', 'POST /api/v1/accounts/import': 'import (Q-A11f)',
  'POST /api/v1/accounts/merge': 'bulk change', 'GET /api/v1/accounts/export': 'export (Q-A11f)',
  'PUT /api/v1/accounts/*/sensitive': 'who sees which accounts (Q-332)',
  'POST /api/v1/contacts/bulk-type': 'bulk change', 'POST /api/v1/contacts/import': 'import (Q-A11f)',
  'POST /api/v1/contacts/merge': 'bulk change', 'GET /api/v1/contacts/export': 'export (Q-A11f)',
  'GET /api/v1/contacts/*/envelope': 'printing runs on the desktop',
  'POST /api/v1/items/import': 'import (Q-A11f)', 'GET /api/v1/items/export': 'export (Q-A11f)',
  'POST /api/v1/tags/bulk-*': 'bulk change', 'POST /api/v1/tags/*/reactivate': 'a person reactivates (undo, U-302)', 'POST /api/v1/tags/merge': 'bulk change',
  '* /api/v1/tags/groups': 'tag groups are company setup', 'WRITE /api/v1/tags/groups/*': 'tag groups are company setup',
  '* /api/v1/tags/saved-filters/**': "a person's saved filters", 'POST /api/v1/tags/transactions/*/*': 'use PUT /tags/transactions/{id} (stamped)',
  'POST /api/v1/transactions/bulk-update': 'bulk change', 'GET /api/v1/transactions/export': 'export (Q-A11f)',
  'GET /api/v1/transactions/report-plan': 'printing runs on the desktop', 'GET /api/v1/transactions/report.pdf': 'printing runs on the desktop',
  'GET /api/v1/transactions/*/pdf': 'printing runs on the desktop', 'GET /api/v1/transactions/*/report.pdf': 'printing runs on the desktop',
  'POST /api/v1/transactions/*/duplicate': 'not an MCP tool',
  'POST /api/v1/transactions/*/reinstate': 'a person reinstates (U-301, Q-331)',
  'POST /api/v1/checks/envelopes': 'printing runs on the desktop', 'POST /api/v1/checks/render': 'printing runs on the desktop',
  'POST /api/v1/checks/test-print': 'printing runs on the desktop', 'POST /api/v1/checks/print': 'printing runs on the desktop',
  'POST /api/v1/checks/reprint/*': 'printing runs on the desktop', 'POST /api/v1/checks/requeue': 'printing runs on the desktop',
  '* /api/v1/checks/settings': 'check settings (company settings, Q-A11f)',
  'POST /api/v1/bills/extract-from-attachment/*': 'document reading runs on the desktop host',
  'POST /api/v1/bills/*/attach-draft': 'use the document draft tools',
  'GET /api/v1/bills/duplicate-check': 'a warning of the Enter Bill form; not an MCP tool',
  'GET /api/v1/vendor-credits/duplicate-check': 'a warning of the Enter Vendor Credit form; not an MCP tool',
  'GET /api/v1/invoices/*/pdf': 'printing runs on the desktop', 'POST /api/v1/invoices/*/duplicate': 'not an MCP tool',
  'POST /api/v1/invoices/*/mark-sent': 'not an MCP tool', 'POST /api/v1/invoices/*/sent': 'not an MCP tool',
  'POST /api/v1/invoices/*/payment': 'use receive payment', 'POST /api/v1/invoices/*/remind': 'not an MCP tool',
  'POST /api/v1/invoices/*/send': 'use the email tool', '* /api/v1/invoices/*/share-link': 'share links',
  'POST /api/v1/payments/unapply': 'not an MCP tool', 'POST /api/v1/payments/*/apply': 'not an MCP tool',
  'POST /api/v1/payments/*/bounce': 'not an MCP tool',
  'POST /api/v1/credit-memos/*/apply': 'not an MCP tool', 'POST /api/v1/credit-memos/*/unapply': 'not an MCP tool',
  'POST /api/v1/sales-tax/*/*/reactivate': 'not an MCP tool', 'GET /api/v1/sales-tax/diagnostics/**': 'firm diagnostics',
  'POST /api/v1/sales-tax/payments/link': 'not an MCP tool', 'POST /api/v1/sales-tax/payments/*/unlink': 'not an MCP tool',
  '* /api/v1/sales-tax/payments/mark-paid-through': 'marks many periods paid (bulk)',
  'POST /api/v1/sales-tax/payments/mark-paid-through/*/undo': 'bulk undo',
  'WRITE /api/v1/daily-sales/templates/**': 'daily sales templates (templates, Q-A11f)',
  '* /api/v1/banking/connections/**': 'bank connections',
  'POST /api/v1/banking/feed/import': 'bank file import (Q-A11f)', 'POST /api/v1/banking/feed/import-batch': 'bank file import (Q-A11f)',
  '* /api/v1/banking/feed/import-batches': 'bank file import (Q-A11f)', '* /api/v1/banking/feed/import-batches/*': 'bank file import (Q-A11f)',
  'POST /api/v1/banking/feed/bulk-*': 'bulk change', 'POST /api/v1/banking/feed/undo': 'not an MCP tool',
  'POST /api/v1/banking/feed/fill-payees': 'bulk change', 'POST /api/v1/banking/feed/clean-names': 'bulk change',
  'POST /api/v1/banking/feed/backfill-check-payees': 'maintenance', 'POST /api/v1/banking/check-payees/backfill': 'maintenance',
  'PUT /api/v1/banking/feed/*': 'use POST /banking/feed/accept', 'WRITE /api/v1/banking/feed/*/*': 'use POST /banking/feed/accept',
  'GET /api/v1/banking/feed/*/payroll-overlap': 'payroll import (Q-A11f)',
  'PATCH /api/v1/banking/reconciliations/*': 'not an MCP tool (U-300 adds a preview)',
  'POST /api/v1/banking/reconciliations/*/cancel': 'a person discards a worksheet',
  'POST /api/v1/banking/reconciliations/*/refresh': 'not an MCP tool (U-300 adds a preview)',
  'POST /api/v1/banking/reconciliations/*/undo': 'reconciliation undo is a person (Q-334)',
  'POST /api/v1/banking/reconciliations/*/auto-clear-statement': 'bank file import (Q-A11f)',
  'POST /api/v1/banking/reconciliations/*/match-statement': 'bank file import (Q-A11f)',
  '* /api/v1/banking/reconciliations/*/signoffs': 'sign-offs are a person', '* /api/v1/banking/reconciliations/*/signoffs/*': 'sign-offs are a person',
  // U-302: statement match (confirm) is an agent rule; the other statement-line writes stay refused.
  'POST /api/v1/banking/statement-lines/*/create-transaction': 'bank file import (Q-A11f)',
  'POST /api/v1/banking/statement-lines/*/reject': 'bank file import (Q-A11f)',
  'POST /api/v1/banking/statement-lines/*/exclude': 'bank file import (Q-A11f)',
  'POST /api/v1/banking/statement-lines/*/unexclude': 'bank file import (Q-A11f)',
  'PATCH /api/v1/banking/statement-lines/*/*': 'bank file import corrections (Q-A11f)',
  'WRITE /api/v1/banking/statements/**': 'bank file import (Q-A11f)', 'GET /api/v1/banking/statements/suggest-account': 'bank file import (Q-A11f)',
  'POST /api/v1/document-drafts/*/attach': 'use POST /attachments/{id}/link', 'POST /api/v1/document-drafts/*/discard': 'not an MCP tool',
  'POST /api/v1/bill-captures': 'bill capture uploads run on the desktop host', 'POST /api/v1/bill-captures/*/discard': 'not an MCP tool',
  'POST /api/v1/bill-captures/*/reprocess': 'document reading runs on the desktop host',
  'POST /api/v1/attachments/bulk-download': 'export (Q-A11f)', 'DELETE /api/v1/attachments/*': 'not an MCP tool',
  'POST /api/v1/attachments/*/ocr': 'document reading runs on the desktop host',
  // A11 security review 2 (M1): file bodies skip the JSON redaction; an agent reads data only.
  'GET /api/v1/attachments/*/download': 'sends the file itself, not JSON (security review 2 M1)',
  'GET /api/v1/bill-captures/*/file': 'sends the file itself, not JSON (security review 2 M1)',
  'POST /api/v1/customer-statements/*/sent': 'not an MCP tool',
  // PR-A3 (SF-1): an AI connection never sends email itself; it queues it (email-later) and a person sends it.
  'POST /api/v1/invoices/*/email': 'a person sends from the Outbox (PR-A3 SF-1)',
  'POST /api/v1/credit-memos/*/email': 'a person sends from the Outbox (PR-A3 SF-1)',
  'POST /api/v1/sales-receipts/*/email': 'a person sends from the Outbox (PR-A3 SF-1)',
  'POST /api/v1/customer-statements/*/email': 'a person sends from the Outbox (PR-A3 SF-1)',
  'DELETE /api/v1/forms/email-queue/*': 'not an MCP tool', 'POST /api/v1/forms/mark-printed': 'printing runs on the desktop',
  'GET /api/v1/audit-log/export': 'export (Q-A11f)',
  '* /api/v1/reports/packs/**': 'report packs (firm tool)',
  '* /api/v1/reports/pack-templates/**': 'report packs (firm tool)',
  'GET /api/v1/reports/tb-*': 'trial balance working papers (firm tool)', 'GET /api/v1/reports/letters': 'firm letters',
  'GET /api/v1/reports/tax-estimate': 'firm tool', 'GET /api/v1/reports/tax-estimate/taxpayers': 'firm tool',
  'POST /api/v1/reports/ask': 'the engine AI', 'POST /api/v1/reports/email': 'emails a report (not an MCP tool)',
  'WRITE /api/v1/report-builder/definitions/**': 'saved reports are company setup',
  'WRITE /api/v1/report-builder/definition-groups': 'saved reports are company setup',
  'WRITE /api/v1/report-builder/definition-groups/*': 'saved reports are company setup',
  'POST /api/v1/report-builder/draft': 'the engine AI',
  'PUT /api/v1/document-numbers/*': 'numbering settings (company settings, Q-A11f)',
  'POST /api/v1/document-numbers/claim': 'a claim records no entity for the U-300 step ledger; revisit with U-300',
  'DELETE /api/v1/tags/*': 'deletes the tag (Lists: inactivate only)', 'DELETE /api/v1/price-levels/*': 'deletes the level (Lists: inactivate only)',
  'DELETE /api/v1/unit-sets/*': 'deletes the set (Lists: inactivate only)',
  // projects-v1: read only for agents in this release (like custom fields); the desktop forms set line projects.
  'WRITE /api/v1/projects': 'projects are read only for agents', 'WRITE /api/v1/projects/*': 'projects are read only for agents',
  'WRITE /api/v1/project-types': 'project types are read only for agents', 'WRITE /api/v1/project-types/*': 'project types are read only for agents',
  'WRITE /api/v1/custom-fields': 'custom fields are company setup', 'WRITE /api/v1/custom-fields/*': 'custom fields are company setup', 'DELETE /api/v1/daily-sales/entries/*': 'daily sales: void only',
  'DELETE /api/v1/practice/conditional-rules/*': 'bank rules: no delete in the tool matrix',
  '* /api/v1/dashboard/**': 'not an MCP tool (reports are)', 'GET /api/v1/changes': 'the whole-file change feed (desktop host)',
  'GET /api/v1/ledger-version': 'desktop host cache probe', 'GET /api/v1/feature-flags': 'desktop host',
  '* /api/v1/estimates/**': 'estimates are not an MCP tool', 'GET /api/v1/billable-costs': 'not an MCP tool',
  // Probes and routes that never take an API key.
  '* /health': 'probe', '* /ping': 'probe', '* /api/health': 'probe', '* /api/ping': 'probe',
  '* /api/v1/health': 'probe', '* /api/v1/ping': 'probe',
  '* /api/v2/**': 'the public API v2 (its own key scopes)',
  '* /mcp': "the engine's own MCP server (refuses agent keys)", '* /oauth/**': 'OAuth', '* /.well-known/**': 'OAuth discovery',
  '* /api/portal/**': 'client portal', '* /api/setup/**': 'install setup', '* /api/peer/**': 'peer screen share',
  '* /api/bank-connect/**': 'bank connect links', '* /api/sms/**': 'SMS webhooks', '* /api/reports/public/**': 'public reports',
  '* /api/w9/**': 'W-9 forms',
};

/** Matches `{id}` (a UUID in a request) and `{*}` (any one segment) as well as literals. */
interface AgentRule { method: string; segments: string[]; cls: McpActionClass; stepKind: McpStepKind; pattern: string }

const UUID_SEG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function compileAgentRule([pattern, cls, stepKind]: readonly [string, McpActionClass, McpStepKind]): AgentRule {
  const space = pattern.indexOf(' ');
  const method = pattern.slice(0, space).toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error(`route-classes: bad agent rule "${pattern}"`);
  const path = pattern.slice(space + 1);
  if (path.includes('*') && !path.split('/').every((s) => !s.includes('*') || s === '{*}')) {
    throw new Error(`route-classes: agent rule "${pattern}" may not use wildcards`);
  }
  // Template segments are kept as written ({id}, {*}); literals compare in lower case.
  const segments = path.split('?')[0]!.split('/').filter((s) => s.length > 0).map((s) => (s.startsWith('{') ? s : s.toLowerCase()));
  return { method, segments, cls, stepKind, pattern };
}

const AGENT = MCP_AGENT_RULES.map(compileAgentRule);
const AGENT_REFUSED = Object.keys(MCP_AGENT_REFUSED).map(compile);

/**
 * `template`: `path` is an OpenAPI/Express template, where `{x}` is a route
 * parameter; a rule's `{id}` / `{*}` then match only a parameter. Otherwise
 * `path` is a request path: `{id}` needs a UUID, `{*}` any segment.
 */
function agentRuleMatches(rule: AgentRule, method: string, segs: string[], template: boolean): boolean {
  // HEAD is answered by the GET route.
  const m = method === 'HEAD' ? 'GET' : method;
  if (rule.method !== m || rule.segments.length !== segs.length) return false;
  return rule.segments.every((r, i) => {
    const s = segs[i]!;
    if (r === '{id}') return template ? s.startsWith('{') : UUID_SEG.test(s);
    if (r === '{*}') return template ? s.startsWith('{') : s.length > 0;
    return r === s;
  });
}

/** Request-path segments, keeping `{param}` case for templates (Express params are written :x in recorders). */
function agentSegments(path: string): string[] {
  return path.split('?')[0]!.split('/').filter((s) => s.length > 0)
    .map((s) => (s.startsWith(':') ? `{${s.slice(1)}}` : s.startsWith('{') ? s : s.toLowerCase()));
}

export interface McpAgentRoute { pattern: string; cls: McpActionClass; stepKind: McpStepKind }

/**
 * The agent rule for a request (or, with `template`, an OpenAPI path): null
 * when the route is refused (MCP_AGENT_REFUSED wins) or unlisted.
 */
export function mcpAgentRuleOf(method: string, path: string, opts: { template?: boolean } = {}): McpAgentRoute | null {
  const m = method.toUpperCase();
  const segs = agentSegments(path);
  const lower = splitPath(path);
  if (AGENT_REFUSED.some((r) => matches(r, m === 'HEAD' ? 'GET' : m, lower))) return null;
  const rule = AGENT.find((r) => agentRuleMatches(r, m, segs, opts.template === true));
  return rule ? { pattern: rule.pattern, cls: rule.cls, stepKind: rule.stepKind } : null;
}

/** Test hooks: which allow / refused rules match a route template. */
export function mcpAgentClassification(method: string, path: string): { allow: string[]; refused: string[] } {
  const m = method.toUpperCase();
  const segs = agentSegments(path);
  const lower = splitPath(path);
  const keys = Object.keys(MCP_AGENT_REFUSED);
  return {
    allow: AGENT.filter((r) => agentRuleMatches(r, m, segs, true)).map((r) => r.pattern),
    refused: AGENT_REFUSED.map((r, i) => (matches(r, m, lower) ? keys[i]! : null)).filter((k): k is string => k !== null),
  };
}
