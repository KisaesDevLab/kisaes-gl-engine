// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { PORTAL_RESET_KEYS } from './portal-reset-keys.js';

/**
 * Capabilities the engine advertises on GET /api/v1/desktop/info. A client
 * gates a feature on the presence of its name; a missing array means none.
 * Names are append-only: a changed contract gets a new `-v2` name.
 */
export const DESKTOP_CAPABILITIES: readonly string[] = [
  /** GET /api/v1/tenants (U-05, E5a). */
  'tenants-list-v1',
  /** Archive export job, download, import and rename (U-05, E5a). */
  'tenant-archive-v1',
  /** PUT/GET/DELETE /api/v1/desktop/session-secrets (U-09, U-13, E6). */
  'session-secrets-v1',
  /** Per-session AI credentials, provider allowlist, usage summary (U-09, U-11, E6). */
  'ai-desktop-v1',
  /** SMTP password from the session store (U-13, E6). */
  'smtp-session-v1',
  /** Integer monthly token cap, applied to every AI call in desktop mode (U-29, E6). */
  'ai-token-cap-v1',
  /** `?exact=1` on GET /accounts/:id/register and /register/summary: money as decimal strings (P12 R2). */
  'register-exact-v1',
  /** Closing-date password: companies.closing_password_hash, closingPassword on postings and lockDate changes (U-15). */
  'closing-password-v1',
  /** DELETE /transactions/:id: soft delete with reversing lines, status 'deleted' hidden everywhere (P12 R7). */
  'txn-delete-v1',
  /** PUT /checks/:id with the create body; exact line sum on create and edit (U-48). */
  'check-edit-v1',
  /** contactId + isBillable per line on checks and expenses; journal_lines.is_billable / billed_status (U-49, U-50). */
  'line-billable-v1',
  /** POST /practice/conditional-rules/evaluate: read-only rule match for one entry (U-51). */
  'rules-evaluate-v1',
  /** Deposit lines take sourceTransactionId (Payments Clearing item, exact amount, once); GET /payments/pending-deposits?exact=1 (U-52). */
  'deposit-grouping-v1',
  /** Deposit cashBack {accountId, amount, memo?}; negative line amounts post as debits; total > 0 (U-53). */
  'deposit-cashback-v1',
  /** A deposit line with sourceTransactionId = a vendor credit refunds it (A/P, ≤ open balance) (U-54). */
  'vendor-refund-v1',
  /** Equity role system tags seeded by entity type; GET /company/equity-roles (U-55). */
  'equity-roles-v1',
  /** GET /banking/feed/:id/deposit-groupings: exact-sum Payments Clearing sets (U-56). */
  'feed-deposit-groupings-v1',
  /** Daily-sales post/void honour the closing date and closingPassword; company-scoped; string amounts only (U-57). */
  'daily-sales-lock-v1',
  /** Journal entry lines take contactId; an A/R or A/P line needs one, one such line per entry (U-58). */
  'je-names-v1',
  /** Journal entry txnNumber (≤ 20 characters); GET /journal-entries/next-number (U-59). */
  'je-number-v1',
  /** isAdjusting on journal entries; adjusting=include|exclude|only on reports and the transaction list (U-60). */
  'je-adjusting-v1',
  /** Journal entry reverseOn: automatic reversing entry, voided / deleted / re-created with the original (U-61). */
  'je-reversing-v1',
  /** Debits must equal credits exactly at 4 places; no tolerance (U-65). */
  'balance-exact-v1',
  /** Recurring copies line names and billable marks; PUT /recurring/:id takes expectedUpdatedAt (409 STALE_SCHEDULE) (U-64, U-66). */
  'recurring-guard-v1',
  /** /templates CRUD, groups, from-transaction, GET /templates/:id/draft, enter, skip, resolve; templates post nothing until entered (U-62). */
  'templates-v1',
  /** POST /recurring/run-due (exactly once per template and date, closed periods skipped) and GET /recurring/attention (U-63). */
  'recurring-run-due-v1',
  /** POST /batch/save (grouped shape) posts every row in ONE database transaction; any failing row rolls back all, with its rowNumber (U-67). */
  'batch-atomic-v1',
  /** Batch check rows: refNo is the check number (unique per bank account, counter advanced), printLater per row (U-70). */
  'batch-check-v1',
  /** POST /batch/validate and /batch/save take groups: [{txn_type, context_account_id, rows}] in one request (U-69). */
  'batch-mixed-v1',
  /** Grouped batch amounts are exact decimal strings; journal entries balance exactly; parse-csv returns string amounts (U-71, U-73). */
  'batch-exact-v1',
  /** Idempotency-Key on POST /batch/save: same key and body replays, a different body is 409 IDEMPOTENCY_KEY_REUSED (U-72). */
  'batch-idempotent-v1',
  /** Batch rows dated on or before the closing date need closingPassword; 423 / 403 list the row numbers (U-68). */
  'batch-closing-v1',
  /**
   * Idempotency-Key header (16-64 of [A-Za-z0-9_-]) on exactly these routes
   * (U-18); each carries `x-idempotency: true` in openapi.json:
   *   POST /transactions, PUT /transactions/:id, POST /transactions/:id/void,
   *   DELETE /transactions/:id, POST /checks, PUT /checks/:id, POST /invoices,
   *   POST /bills, POST /daily-sales/entries, POST /daily-sales/entries/:id/post,
   *   POST /daily-sales/entries/:id/void, POST /templates,
   *   POST /templates/from-transaction, POST /templates/:id/enter,
   *   POST /templates/:id/occurrences/:date/skip,
   *   POST /templates/:id/occurrences/:date/resolve, POST /accounts,
   *   POST /contacts, POST /items, POST /tags.
   * Same user, key and request: the stored result replays (header
   * Idempotent-Replayed: true); another request: 422 IDEMPOTENCY_KEY_REUSED
   * with details {entityType, entityId}; still running: 409
   * IDEMPOTENCY_IN_PROGRESS with Retry-After: 1. Kept 24 hours. The set is
   * fixed: more routes get a new name. /batch/save keeps batch-idempotent-v1.
   */
  'idempotency-v1',
  /**
   * PUT /transactions/:id refuses a deposit edit that drops its links (409 DEPOSIT_LINKS_DROPPED) and a printed
   * check's face change as an expense (409 CHECK_PRINTED); checks keep header tags (U-80). Void reversal lines keep
   * the line contact; the check print routes (memo, print, requeue, reprint) honour the closing date (U-81).
   */
  'ledger-guards-v1',
  /** tags.tag_number: optional, unique per tenant when set (409 TAG_NUMBER_EXISTS); list sorts by it and search matches it (U-75). */
  'tag-number-v1',
  /** /dashboard/*: exact=1 money as decimal strings, asOf = today, one overdue-invoice rule, cash-position accountNumber, payables dueWithinDays (U-76). */
  'dashboard-exact-v1',
  /** POST /contacts/merge and /tags/merge honour the closing date and closingPassword; audit row in the same transaction lists the transaction ids (U-47). */
  'merge-closing-date-v1',
  /** POST /recurring/run-due takes templateIds (only these) and excludeTemplateIds (all but these); others stay due, untouched (U-82). */
  'run-due-filter-v1',
  /**
   * POST /bills/extract-from-attachment/:id: fieldConfidence and lineItems[].confidence as 'high'|'medium'|'low',
   * amounts as decimal strings or null. No OCR or AI on upload in desktop mode (?autoOcr=0, attachments.autoOcr);
   * POST /attachments/:id/ocr honours the AI on / consent gates in desktop mode (U-89).
   */
  'bill-ocr-v2',
  /**
   * Bills, vendor credits, bill payments and bill-capture enter take closingPassword / overrideConfirmed for a date on or
   * before the closing date (423 TB_PERIOD_LOCKED, 403 CLOSING_PASSWORD_INVALID) (U-83).
   */
  'ap-closing-v1',
  /**
   * PUT /vendor-credits/:id (409 CREDIT_APPLIED); bills and vendor credits deletable via DELETE /transactions/:id while
   * unapplied (409 BILL_HAS_PAYMENTS / CREDIT_APPLIED); expectedUpdatedAt on bill / credit PUT and void and on transaction
   * void / delete (409 STALE, details.updatedAt); A/P checks under the row lock; bill-payment voids keep applications right;
   * vendor-summary counts posted documents only; exact paid status (U-84).
   */
  'ap-edit-v1',
  /** Bill and vendor-credit lines: itemId, quantity, unitPrice (400 LINE_AMOUNT_MISMATCH / LINE_QTY_RATE_INCOMPLETE), contactId, isBillable (bills), tagId; draftAttachmentId on create (U-85). */
  'bill-lines-v1',
  /** PAYMENT_TERMS with discount terms; bills store discountPercent/Days/Date and override flags; GET /bills/terms-dates, GET /payment-terms; calendar-day due dates (U-86). */
  'bill-terms-v1',
  /** billReceived on bills (default true); false is left out of /bills/payable and refused by Pay Bills (409 BILL_NOT_RECEIVED) (U-87). */
  'bill-received-v1',
  /**
   * Idempotency-Key, with idempotency-v1's contract, on exactly these A/P
   * routes added after it (each `x-idempotency: true` in openapi.json):
   *   PUT /bills/:id, POST /bills/:id/void, POST /vendor-credits,
   *   PUT /vendor-credits/:id, POST /vendor-credits/:id/void,
   *   POST /bill-payments/:id/void.
   * Refusals (409 STALE, BILL_HAS_PAYMENTS, CREDIT_APPLIED, TXN_DEPOSITED,
   * 423, 403, 400) are never stored. POST /bill-payments (Pay Bills) is keyed by its own
   * idempotency-pay-bills-v1 (U-102). The set is fixed: more routes get a new name.
   */
  'idempotency-ap-v1',
  /**
   * Attachments are scoped by company (U-90): POST /attachments stamps the request's company; list, library, unlinked,
   * GET/download/delete/OCR/link, bulk-download, API v2 and the AI attachment routes see only that company's files and
   * those with no company that are not filed on another company's transaction; others are 404 or left out.
   */
  'attachments-company-v1',
  /**
   * GET/PUT /api/v1/company/intake-settings: the company's intake folders (companies.intake_settings, migration 0232),
   * a full replace guarded by expectedUpdatedAt (409 STALE, details.updatedAt); paths never in audit rows or the company
   * row; omitIntakeSettings on the tenant archive export (manifest `omitted`) (U-93).
   */
  'intake-settings-v1',
  /**
   * /api/v1/document-drafts (claim an uploaded draft file by its SHA-256, list, get, duplicates, PUT a reading with
   * expectedUpdatedAt, discard, convert into a bill / card charge / cash expense / check in one database transaction) and
   * /api/v1/vendor-layout-templates (GET, PUT upsert, DELETE); accounts.card_last4 on PUT /accounts/:id; DELETE
   * /attachments/:id is 409 ATTACHMENT_IN_USE while a live draft reads the file; omitDocumentDrafts on the tenant archive
   * export and resetDocumentDrafts on import (migration 0233; U-92, U-92b).
   */
  'document-drafts-v1',
  /**
   * Idempotency-Key, with idempotency-v1's contract, on exactly POST /document-drafts and
   * POST /document-drafts/:id/convert (each `x-idempotency: true` in openapi.json). Refusals (409
   * DOCUMENT_ALREADY_CLAIMED, DOCUMENT_DRAFT_CLOSED, STALE, POSSIBLE_DUPLICATE, 423, 403, 400) are never stored. The
   * set is fixed: more routes get a new name (U-92a).
   */
  'idempotency-docs-v1',
  /**
   * POST /api/v1/document-reading/assist: field suggestions (bill-ocr-v2 shape, amounts as decimal strings or null,
   * line unitPrice) from the page text and up to 3 PNG page images (2 MiB together) a client read itself; nothing stored
   * or posted. Company AI task switches document_text_cloud and document_images_cloud (off for every company, never
   * implied by receipt_ocr or by accepting the disclosure; migration 0234) gate a cloud provider: 403 CONSENT_REQUIRED.
   * A self-hosted provider needs neither, only the company's AI opt-in (U-92d).
   */
  'document-assist-v1',
  /**
   * POST /api/v1/document-drafts/:id/attach {transactionId, expectedUpdatedAt}: file a live draft's document on a posted
   * transaction in one database transaction (draft -> transaction -> file locks; the draft marked converted onto it,
   * audited `attached: true`), keyed with idempotency-docs-v1's contract. Live-draft file guard: the plain draft-key
   * relinks (draftAttachmentId on bills, checks, transactions, vendor credits, daily sales, AJEs, tax entries and
   * POST /bills/:id/attach-draft) leave a file a live draft reads on its key, and POST /attachments/:id/link of such a
   * file is 409 ATTACHMENT_IN_USE. GET /transactions?amount= filters by exact total (numeric). No migration (U-95).
   */
  'document-drafts-attach-v1',
  /**
   * Document drafts take kind `statement` (kindHint on create, kind on PUT, the list's `kind` filter): a vendor
   * statement (accounts payable) a client filed for the owner, a label only. Permission: bills. Convert and attach of a statement
   * draft are 400 INVALID_KIND, whatever kind the body names; change its kind first. Intake folders
   * (intake-settings-v1) take defaultKind `statements`. Migration 0235 widens document_drafts_kind_ck (U-94).
   */
  'document-drafts-statement-v1',
  /**
   * Early-payment discounts on POST /bill-payments: bills[].discountAmount (on top of amount, which stays the coverage
   * including credits; amount + discount <= balance due; amount 0 allowed with a discount) and discountAccountId, default
   * the company setting billDiscountAccountId (GET/PUT /company/settings); 400 DISCOUNT_ACCOUNT_REQUIRED /
   * DISCOUNT_ACCOUNT_INVALID. Posts DR A/P / CR bank / CR discount account; application rows carry discount_amount;
   * void reverses. GET /bills/payable?paymentDate= adds discountAvailable (engine-rounded) and updatedAt to each bill.
   * Migration 0238 (U-101).
   */
  'bill-discounts-v1',
  /**
   * Idempotency-Key, with idempotency-v1's contract, on POST /bill-payments (Pay Bills; `x-idempotency: true` in
   * openapi.json). A replay returns the same {payments}. The set is fixed: more routes get a new name (U-102).
   */
  'idempotency-pay-bills-v1',
  /**
   * checkNumber on POST /bill-payments (method check, printLater false): consecutive numbers, one per vendor payment that
   * pays cash in response order, the bank account's counter moved past the last; 409 CHECK_NUMBER_IN_USE (U-103).
   */
  'bill-payment-check-number-v1',
  /**
   * Check printing (U-106..U-109). POST /checks/requeue and /checks/reprint/:batchId clear each check's number, record
   * it as spoiled on the check's bank account (GET /checks/spoiled?bank_account_id=; also PUT /checks/:id sending a
   * numbered check back to the queue) and write one audit row per check with the before state; they return
   * {message, checks: [{id, spoiledCheckNumber, bankAccountId}]} and never void the payment. A spoiled number is
   * listed only; it may be used again. Company scope on requeue (404), reprint (404), print (404; 400
   * CHECK_NOT_ON_BANK_ACCOUNT for a check drawn on another account) and the print counter; a taken number in the print
   * range is 409 CHECK_NUMBER_IN_USE. GET /checks/print-queue rows add txnType, bankAccountId and payeeAddress
   * (string[] mailing rows). GET /bill-payments/:id applications add `bill` / `credit` {txnNumber,
   * vendorInvoiceNumber, txnDate, total}. checkSettings.layouts[bankAccountId] = {format (voucher | check_middle |
   * z_fold | standard), printCompanyBlock (default false)}; GET /checks/settings?bank_account_id= adds `layout`
   * {format, printCompanyBlock, source 'bank_account' | 'company'}. Migration 0239.
   */
  'check-reprint-audit-v1',
  /** GET /api/v1/company/logo: the company's uploaded logo bytes with its image Content-Type; 404 when none (U-110). */
  'company-logo-v1',
  /**
   * Document numbering per company (U-111): GET /document-numbers ({numbers: [{type, prefix, nextNumber, next}]}),
   * GET /document-numbers/next?type= (peek), POST /document-numbers/claim {type} ({type, number, txnNumber}),
   * PUT /document-numbers/:type {prefix?, nextNumber?} for invoice, cash_sale, credit_memo, statement. Invoices, cash
   * sales and credit memos take the next number when created without txnNumber; a typed duplicate of the same type in
   * the company is 409 DOCUMENT_NUMBER_IN_USE (details {txnNumber, transactionId}), or with warnOnly: true it posts
   * and the response carries warnings: [{code, txnNumber, transactionId, message}]. The invoice counter moves only the
   * request's company. GET/PUT /company/invoice-template is company-scoped, takes footerOverrides per form type and
   * returns resolvedFooters. Migration 0240.
   */
  'document-numbers-v1',
  /**
   * printLater on invoices, cash sales and credit memos (create default false, edit absent keeps);
   * GET /forms/print-queue?type= ({data: [{id, type, txnNumber, txnDate, contactName, total}]}) and
   * POST /forms/mark-printed {ids} ({marked, alreadyPrinted}; one audit row per form; 404 for an id not a form of the
   * company). Migration 0240 (U-113).
   */
  'forms-print-queue-v1',
  /**
   * Idempotency-Key, with idempotency-v1's contract, on POST /checks/print (`x-idempotency: true` in openapi.json): a
   * replay returns the original {batchId, checksPrinted, checkNumberRange}. The set is fixed: more routes get a new name
   * (U-116). With it (U-115, U-117): a void check leaves the print queue and print refuses it (400 CHECK_VOID);
   * requeue / reprint skip void and deleted checks and return them in skipped: [{id, reason: 'void' | 'deleted'}].
   */
  'idempotency-check-print-v1',
  /**
   * Sales forms to the cent (U-122): invoice and sales receipt lines are round2(qty x unitPrice) half away from zero; tax is
   * round2(taxable base x rate) once per document and rate, allocated to the taxable lines by largest remainder (floor, earlier
   * line first on ties) so line taxes sum exactly; a taxable line without taxRate takes the request company's default rate;
   * credit memo lines round to the cent. Golden cases: packages/shared/fixtures/invoice-golden.json. History is not restated.
   */
  'sales-cents-v1',
  /**
   * Invoices (U-124): POST, PUT and void take closingPassword / overrideConfirmed for a date on or before the closing date
   * (423 / 403 / 429); PUT and void take expectedUpdatedAt (409 STALE, details.updatedAt); void with a live payment or credit
   * applied is 409 INVOICE_HAS_PAYMENTS (also through POST /transactions/:id/void); every /invoices route is company-scoped
   * (another company's invoice 404; customer, item, tag and default tax rate from the request's company).
   */
  'invoice-edit-v1',
  /**
   * Idempotency-Key, with idempotency-v1's contract, on exactly PUT /invoices/:id, POST /invoices/:id/void and
   * POST /invoices/:id/sent (each `x-idempotency: true` in openapi.json). Refusals (409 STALE, INVOICE_HAS_PAYMENTS, 423, 403,
   * 400) are never stored. The set is fixed: more routes get a new name (U-124).
   */
  'idempotency-invoice-v1',
  /**
   * Invoice terms (U-125): paymentTerms is a PAYMENT_TERMS code (GET /payment-terms; custom takes termsDays), omitted the
   * client's default, else the company's; discount terms store discountPercent / discountDays / discountDate; dueDate sent wins
   * (dueDateOverridden); PUT keeps the terms when omitted and recomputes the due date when the date or the terms change.
   */
  'invoice-terms-v1',
  /**
   * Invoice fields (U-123): line itemId (an item of the company; supplies the income account and the taxable flag when omitted)
   * and serviceDate; header poNumber, customerMessage (printed; memo internal), tagIds, hideZeroLines; GET /invoices/:id returns
   * them. The invoice PDF prints the message (else the memo), the PO number (template showPoNumber) and negative lines, and
   * leaves $0 lines off with hideZeroLines. Migration 0242.
   */
  'invoice-fields-v1',
  /**
   * Send history (U-126): POST /invoices/:id/sent {method: printed|email|pdf, recipients?, sentAt?}; POST /forms/mark-printed
   * records "printed" for each form it takes out of the queue; GET /invoices/:id returns sendHistory (kept across edits);
   * GET /invoices?sent=false lists invoices never sent, whatever their payment status. Recipients are never logged or audited.
   * Migration 0242 (document_send_events).
   */
  'invoice-sent-history-v1',
  /**
   * Contact open balances (U-38): GET /contacts and GET /contacts/:id add openBalance / oldestOpenDate (A/R) and
   * payableBalance / oldestOpenBillDate (A/P), 4-place decimal strings, for the request's company.
   */
  'contact-balance-v1',
  /**
   * Sales item kinds (U-39a): items.itemType service | non_inventory | other_charge | discount | subtotal (existing items read as
   * service; GET /items?itemType=); a discount item has discountPercent (0 < p <= 100) or unitPrice (the amount off), not both,
   * and is taxable unless set otherwise; a subtotal item has neither. Migration 0243. (Purchase side and units: U-39b, item-types-v1.)
   */
  'item-kinds-sales-v1',
  /**
   * Price levels (U-40, Q-P20l): GET/POST /price-levels, GET/PUT/DELETE /price-levels/:id ({priceLevel: {id, name, percent, isActive,
   * itemPrices: [{itemId, unitPrice}]}}); percent signed (-7.5 = 7.5 % down); fixed item prices stored rounded to the cent; 409
   * PRICE_LEVEL_NAME_IN_USE / PRICE_LEVEL_IN_USE. contacts.priceLevelId (one level per client; active, of the company). Migration 0243.
   */
  'price-levels-v1',
  /**
   * Invoice pricing (U-129): POST /invoices/preview computes what POST / PUT /invoices posts (same code, nothing written): lines
   * {unitPrice, unitPriceSource, discountPercent, amount, taxAmount, ...}, subtotal, taxableBase, taxRate, taxTotal, total, dueDate,
   * priceLevel, contactBalanceAfter. Invoice lines: quantity omitted is 1; unitPrice omitted takes the client's level, else the item's
   * price; discount lines (% or amount of the lines since the last subtotal; a taxable discount reduces the taxable base) and shown-only
   * subtotal lines; lines read back with discountPercent and unitPriceSource. Golden: invoice-golden.json pricingCases.
   */
  'invoice-pricing-v1',
  /**
   * PUT /invoices/:id pricingLinesComplete: true (U-129 review): the lines sent are every line the invoice keeps, so a discount or
   * subtotal left out was removed on purpose. Without it, a PUT that sends no itemId on an invoice with discount or subtotal lines is
   * 409 INVOICE_LINES_MISSING and nothing changes.
   */
  'invoice-pricing-lines-v1',
  /**
   * Invoice email and the Outbox (U-127): POST /invoices/:id/email {to[], cc[], bcc[], subject, body, pdfFileName, pdfBase64
   * (application/pdf, <= 10 MB decoded), outboxId?} sends through the company SMTP (desktop: the session password,
   * smtp-session-v1) and, only on success, records an "email" send event (to + cc + bcc) in the same commit; 200 {invoice}.
   * 400 SMTP_NOT_CONFIGURED / SMTP_SEND_FAILED (details.reason auth|send), ATTACHMENT_TOO_LARGE, INVOICE_VOID; 503 OFFLINE_UNAVAILABLE.
   * POST /invoices/:id/email-later stores the message (no PDF; made at send time, Q-P20q) in the Outbox: 201 {item};
   * GET /forms/email-queue {data} oldest first; DELETE /forms/email-queue/:id 204 (404 OUTBOX_ITEM_NOT_FOUND). Company scope;
   * recipients never logged or audited. Idempotency-Key (idempotency-v1's contract) on POST /invoices/:id/email and
   * /email-later; this set is fixed. Migration 0244 (form_email_queue).
   */
  'invoice-email-v1',
  /**
   * Billable costs (U-128): GET /billable-costs?contactId=&limit=&offset= lists the unbilled costs of the company (items
   * {sourceLineId, sourceTransactionId, sourceTxnType, sourceNumber, sourceDate, vendorName, description, expenseAccountId, itemId,
   * quantity, unitCost, sourceAmount, costAmount, suggestedIncomeAccountId}, totalCount, totalAmount over all pages,
   * defaultMarkupPercent). An invoice line {billableSourceLineId, accountId (required), markupPercent? (a percent, 0-1000)} bills a cost
   * whole, once, to its own customer: cost = round2(source), markup = round2(cost x pct / 100) (none on a negative cost), one visible
   * line (rate = amount / quantity), journal cost line (lineRole billable_cost) + markup line (billable_markup, company
   * billableMarkupAccountId, kept on edit). PUT re-sends or releases (releaseBillableSourceLineIds) every billed cost, else 409
   * BILLABLE_LINES_MISSING; void / delete of the invoice through any route releases them. GET /invoices/:id billableCosts; source
   * reads add billedInvoiceId / billedInvoiceNumber; contacts.defaultMarkupPercent. 409 BILLABLE_ALREADY_BILLED / COST_UNAVAILABLE /
   * INVOICE_TOTAL_BELOW_PAID / RETRY; 400 BILLABLE_CONTACT_MISMATCH / DUPLICATE_LINE / FIELDS_READONLY / INCOME_ACCOUNT_REQUIRED,
   * MARKUP_ACCOUNT_REQUIRED / INVALID. Golden: invoice-golden.json billableCases. Migration 0245.
   */
  'billable-costs-v1',
  /**
   * Invoice print layouts (U-130, Q-P20ac): GET /company/invoice-layouts[?includeArchived=true], POST /company/invoice-layouts,
   * GET/PUT /company/invoice-layouts/:id, POST /company/invoice-layouts/:id/default. A layout {id, name, isDefault, isArchived,
   * accentColor, logoUrl, showShipTo, showPoNumber, showTerms, footerText, footerOverrides, columns {item, description, serviceDate,
   * quantity, rate}, resolvedFooters, invoiceCount, createdAt, updatedAt}; exactly one default per company (the first is "Standard");
   * names unique per company (409 INVOICE_LAYOUT_NAME_IN_USE); PUT expectedUpdatedAt (409 STALE) and isArchived. Layouts are archived,
   * never deleted (DELETE 405 INVOICE_LAYOUT_DELETE_NOT_ALLOWED); the default can't be archived (409 INVOICE_LAYOUT_IS_DEFAULT) and an
   * archived layout can't become the default (409 INVOICE_LAYOUT_ARCHIVED). GET/PUT /company/invoice-template read and write the
   * default layout. Invoices: layoutId (null = the company default; edit: absent keeps) on POST / PUT / preview / GET; a new invoice
   * without layoutId starts on the client's contacts.defaultInvoiceLayoutId (unless archived). 400 INVOICE_LAYOUT_NOT_FOUND /
   * INVOICE_LAYOUT_ARCHIVED for a new choice; an invoice or client keeps an archived layout it already has. GET /invoices/:id/pdf
   * prints with it. Migration 0246.
   */
  'invoice-layouts-v1',
  /**
   * Receive Payment (U-132, Q-P21g / Q-P21t): POST /payments/preview (posts nothing; the engine computes allocation oldest first or
   * explicit rows with fill, totals, shortfalls, contact balance before/after, pendingDeposits, averageDaysToPay, problems[]);
   * POST /payments/receive in one database transaction returning {payment: PaymentRecord}; GET /payments, GET /payments/:id,
   * PUT /payments/:id (old applications set aside, closing date on both dates, deposited -> memo/refNo only), POST /payments/:id/void,
   * POST /payments/unapply (validated, audited, closing date). Exact whole cents, no tolerance: an invoice takes at most its cent
   * balance round2(balance_due); balanceDueExact echoed as applications[].expectedBalanceDue (409 INVOICE_BALANCE_CHANGED). Application
   * rows are never deleted (voidedAt / reversedByTxnId); every void path reopens invoices; reopen status from the cent balance (paid /
   * partial / viewed / sent / draft). Company-scoped (404). POST /invoices/:id/payment, bank-feed match, Stripe and MCP go through the
   * same path (Stripe and the feed never refuse: the rest stays an A/R credit). Migration 0247.
   */
  'receive-payment-v1',
  /**
   * Idempotency-Key, with idempotency-v1's contract, on POST /payments/receive, PUT /payments/:id, POST /payments/:id/void,
   * POST /payments/unapply and POST /payments/:id/bounce (`x-idempotency: true` in openapi.json) (U-132).
   */
  'idempotency-receive-payment-v1',
  /**
   * Bounced payments (U-132, Q-P21i/k/u): POST /payments/:id/bounce posts one dated returned_payment ('Bounced payment'): Cr the
   * account holding the money (deposit bank, bank, or Payments Clearing), Dr A/R; reopens the invoices (applications reversedByTxnId);
   * optional bank fee expense (source_txn_id = the bounce); response {returnId, feeId?, heldIn, reopened}. Only the bounce date meets
   * the closing date. Afterwards the payment has no credit, leaves pending deposits, can't be deposited (409 PAYMENT_BOUNCED) and its
   * deposit can't be voided, edited or deleted (409 PAYMENT_BOUNCED). Voiding the returned_payment re-applies (409 INVOICE_VOIDED /
   * INVOICE_BALANCE_CHANGED). Company settings nsfBankFeeAccountId, nsfFeeIncomeAccountId, nsfCustomerFee (GET/PUT /company/settings,
   * 400 NSF_ACCOUNT_INVALID). Cash basis reverses revenue at the bounce date. transactions.source_txn_id. Migration 0247.
   */
  'payment-bounce-v1',
  /**
   * Under- and overpayment (U-133): applications[].writeOffAmount with writeOffAccountId (default company writeOffAccountId; 400
   * WRITE_OFF_ACCOUNT_REQUIRED / INVALID); amount 0.00 with a write-off; applications may be empty (credit); creditApplications on
   * receive / PUT / preview (409 CREDIT_NOT_AVAILABLE, PAYMENT_BOUNCED); POST /payments/:id/apply; POST /customer-refunds (and
   * POST /transactions customer_refund) with sourcePaymentId within the remaining credit; void / bounce of a payment with a live refund
   * 409 PAYMENT_REFUNDED; PUT leaving less than the credit in use 409 CREDIT_IN_USE; void bounce 409 CREDIT_SOURCE_CHANGED. Preview
   * credits[], overpayment, totals.writeOffs, shortfalls[].withinWriteOffLimit (company writeOffThreshold, 1.00 by default). Company
   * settings writeOffAccountId, writeOffThreshold. Cash basis: c + discount + write-off; credits applied later recognised on their date.
   * Migration 0248.
   */
  'payment-settle-v1',
  /**
   * Early-payment discounts (U-134, Q-P21c): open invoices and preview rows carry discountPercent, discountDate, discountAvailable
   * (round2(total x percent / 100) half away from zero, capped at the cent balance, on or before the discount date, once per invoice)
   * and suggestDiscount; applications[].discountAmount with discountAccountId (default company salesDiscountAccountId; 400
   * DISCOUNT_ACCOUNT_REQUIRED / INVALID). A bounce or void reverses discounts and write-offs exactly. Migration 0248.
   */
  'payment-discounts-v1',
  /**
   * Customer deposits (U-135, Q-P21e/f): receive / PUT / preview holdAsDeposit (Dr depositTo, Cr the lazy customer_deposits liability;
   * 400 DEPOSIT_WITH_APPLICATIONS); POST /payments/:id/apply on a hold posts a draw (customer_payment, fromDepositId, Dr Customer
   * Deposits / Cr A/R) with drawId; a hold as a creditApplications source draws inside the receipt (source_txn_id, voided with it);
   * 409 DEPOSIT_NOT_AVAILABLE; GET /payments/deposits-on-hand?customerId=; preview depositsOnHand[] and holdAsDepositOffered; refund of a
   * hold debits Customer Deposits; void of a hold with draws 409 DEPOSIT_APPLIED; bounce of a hold: Cr the bank, Dr A/R the draws, Dr
   * Customer Deposits the rest, draws' applications reversed, no draw voided; a draw of a bounced deposit 409 PAYMENT_BOUNCED. Holds and
   * draws never appear in credits[] or pending deposits. PaymentRecord holdsDeposit, depositRemaining, fromDepositId. Migration 0249.
   */
  'customer-deposits-v1',
  /**
   * Bank feed and customer payments (U-136): match candidates include customer payments deposited straight to the feed's bank
   * (money in; not in a deposit, not bounced) and bounced-payment entries (money out); amounts compared exactly (no parseFloat, no
   * 0.01 tolerance), also in the list's matchCandidateCount. POST /payments/receive bankFeedItemId matches the line in the payment's
   * transaction (400 FEED_ITEM_MISMATCH, 409 FEED_ITEM_NOT_PENDING). No migration.
   */
  'feed-customer-payments-v1',
  /**
   * Credit memos as A/R credit sources (U-137): a memo's remaining = total - live applications - live refunds drawn on it.
   * GET /payments/credits?customerId= ({data: [{sourceId, kind: payment | credit_memo, date, number, total, remaining,
   * intendedInvoiceId?}], total}); POST /credit-memos/:id/apply ({date, applications: [{invoiceId, amount?, expectedBalanceDue}],
   * expectedUpdatedAt?} -> {applied, remaining}); POST /credit-memos/:id/unapply ({invoiceId, expectedUpdatedAt} -> {remaining});
   * creditApplications[].sourcePaymentId (alias sourceId) accepts a memo on receive / PUT / preview; preview credits[] gain kind and
   * number. Dates (B1b): an application is dated on or after its source (400 APPLY_DATE_BEFORE_SOURCE); a payment PUT may not move
   * its date after its credit was used or refunded (400 SOURCE_DATE_AFTER_USE). POST /payments/unapply refuses a row with a
   * discount or write-off (409 APPLICATION_HAS_ADJUSTMENTS {invoiceId}). Voiding a memo (every void path) unapplies it and reopens
   * its invoices; 409 CREDIT_REFUNDED {refundIds} while a refund is live; closing date on the memo date and every applied date;
   * the memo is locked with the receipts it was applied inside. Legacy appliedToInvoiceId on memos is an open credit (Q-P22f):
   * invoice void, related transactions and averageDaysToPay ignore it; POST /transactions credit_memo with appliedToInvoiceId writes
   * a real application. Cash basis: memo applications are not cash; a refund of a memo's credit books the memo's lines at the
   * refund date (rule 3b). No migration.
   */
  'credit-memo-apply-v1',
  /** Idempotency-Key on POST /credit-memos/:id/apply and /unapply (`x-idempotency: true` in openapi.json) (U-137). */
  'idempotency-credit-memo-v1',
  /**
   * A/R open items as of any date (U-142, U-121 A/R half): items from each posted transaction's own A/R lines per client
   * (Σ = the client's A/R balance), moved by the applications in effect on the date; later payments, unapplies and bounces
   * dated after the date don't count. Customer statements and finance charges read the same helper. No migration.
   */
  'ar-open-items-asof-v1',
  /**
   * Exact A/R aging (U-142, Q-P22o): GET /reports/ar-aging-summary keeps its numeric fields and adds bucketsExact {current,
   * days1to30, days31to60, days61to90, over90}, totalExact, difference, customers [{contactId | null, name, buckets, total}] (a
   * "(no client)" row for A/R lines without a client) and details[].openExact / kind (invoice | credit | charge | other). Open
   * credits are aged by their own date; the total equals the A/R account balance as of the date.
   */
  'ar-aging-exact-v1',
  /**
   * Customer statements (U-112, Q-175, Q-177, Q-P22h): GET /reports/customer-statement?contactId=&asOf=&format=open_item|balance_forward|
   * transaction&start= -> {statement: CustomerStatement} (aging = the client's A/R aging row; amountDue = the client's A/R balance as of
   * asOf; difference); GET /reports/customer-statements?asOf=&minDaysOverdue=&openOnly=&limit=&offset= (the batch picker). Built on the
   * open-items helper. No GL effect.
   */
  'customer-statement-v1',
  /**
   * Statement runs and sending (U-140, Q-P22c, Q-P22n): POST /customer-statement-runs {asOf, format, start?, contactIds (1..500)} ->
   * numbered snapshots (statement counter; display data only, no ids); GET /customer-statements(?contactId=), GET /customer-statements/:id
   * (snapshot + sendHistory); POST /customer-statements/:id/sent, /email (client-made PDF, U-127 errors), /email-later (Outbox). GET
   * /forms/email-queue rows gain kind (transaction | customer_statement) and customerStatementId (transactionId null for statements);
   * DELETE /forms/email-queue/:id removes either kind. Migration 0250.
   */
  'customer-statement-send-v1',
  /** Idempotency-Key on POST /customer-statement-runs and the /customer-statements/:id send routes (U-140). */
  'idempotency-customer-statements-v1',
  /**
   * Finance charges (U-141, Q-P22a, Q-P22g, Q-P22p, Q-P22s): company settings financeChargeAnnualRate (null = off), financeChargeMinimum,
   * financeChargeGraceDays, financeChargeOnFinanceCharges, financeChargeIncomeAccountId, financeChargePrintLater on GET/PUT
   * /company/settings; POST /finance-charges/preview, POST /finance-charges/assess (all or nothing; expectedCharge; 409
   * FINANCE_CHARGE_ASSESSED / FINANCE_CHARGE_CHANGED; 400 FINANCE_CHARGE_NOT_SET_UP; closing date), GET /finance-charges?period=.
   * Charged-through dates never go backwards; voiding the finance-charge invoice frees its month and days. transactions.is_finance_charge;
   * A/R open items mark finance-charge invoices. Migration 0251. A finance-charge invoice keeps its client (U-145, Q-P22v): an
   * edit (PUT /invoices/:id or PUT /transactions/:id) that changes its contactId is 409 FINANCE_CHARGE_CLIENT_CHANGE ("Void it and
   * assess again for the right client"); amount and date edits are allowed.
   */
  'finance-charges-v1',
  /** Idempotency-Key on POST /finance-charges/assess; the run is the stored entity, a replay rebuilds the response (U-141). */
  'idempotency-finance-charges-v1',
  /**
   * Refunds of credit-memo credit (U-139): POST /customer-refunds sourcePaymentId (alias sourceId) accepts a credit memo of the client,
   * locked; within its remaining (409 CREDIT_NOT_AVAILABLE {remaining}); dated on or after the source (400 REFUND_DATE_BEFORE_SOURCE);
   * refundFromAccountId a bank-type account of the company (400 REFUND_ACCOUNT_INVALID). GET /customer-refunds/:id -> {refund:
   * RefundRecord}. Voiding a memo with a live refund is 409 CREDIT_REFUNDED. Cash basis books the memo's lines at the refund date.
   */
  'refund-credit-memo-v1',
  /**
   * Refunds by check (U-139, Q-P22d): printLater (default for paymentMethod check without checkNumber) puts the refund in the check
   * print queue with the client's billing address (GET /checks/print-queue, POST /checks/print assigns numbers); a typed checkNumber
   * is checked on the bank account (409 CHECK_NUMBER_IN_USE); GET /checks lists refund checks; voiding a queued refund leaves the
   * queue (U-115). No migration.
   */
  'refund-checks-v1',
  /**
   * Credit memos on the invoice line model (U-138): POST /credit-memos/preview (posts nothing; lines, subtotal, taxableBase, taxRate,
   * taxTotal, total, contactBalanceAfter, openInvoices, suggestedApplications oldest first, remainingCredit, problems[]); POST
   * /credit-memos (lines with items, quantities, rates, discount percents, taxable flags; customerMessage, tagIds, hideZeroLines,
   * layoutId; applications at save in the same transaction, applied_date NULL; total <= 0.00 400 CREDIT_MEMO_TOTAL_NOT_POSITIVE;
   * stores subtotal and tax_amount); GET and PUT /credit-memos/:id (409 STALE, CREDIT_IN_USE; 400 SOURCE_DATE_AFTER_USE; closing date
   * on old, new and live refund dates). Posting Dr income, Dr Sales Tax Payable, Cr A/R. The sales tax liability report counts
   * credit memos negated. Idempotency-Key on POST and PUT. No migration.
   */
  'credit-memo-edit-v1',
  /**
   * Sales receipts on the invoice line model (U-143): POST /sales-receipts/preview, POST /sales-receipts, GET and PUT
   * /sales-receipts/:id; depositToAccountId optional (Payments Clearing), paymentMethod, refNo; a total below 0.00 needs a bank
   * account (400 NEGATIVE_RECEIPT_NEEDS_BANK); a deposited receipt can't change its account or amount (409 TXN_DEPOSITED).
   * Idempotency-Key on POST and PUT. No migration.
   */
  'sales-receipt-lines-v1',
  /**
   * Emailing credit memos and sales receipts (U-144, Q-P22u): POST /credit-memos/:id/email and /sales-receipts/:id/email (the
   * POST /invoices/:id/email body and errors, U-127: client-made PDF, company mail server, outboxId; response {creditMemo} /
   * {salesReceipt} with sendHistory), POST /credit-memos/:id/email-later and /sales-receipts/:id/email-later (201 {item}). A void
   * document is 400 DOCUMENT_VOID; an unknown id, another type or another company 404. GET /credit-memos/:id and
   * GET /sales-receipts/:id gain sendHistory. GET /forms/email-queue rows gain kind credit_memo and sales_receipt (txnType
   * credit_memo / cash_sale; invoices stay kind transaction). Permissions as each document's routes (invoices / transactions).
   * Idempotency-Key on the four routes (x-idempotency). Email templates stay with the client. No migration.
   */
  'sales-doc-email-v1',
  /**
   * An invoice keeps its client while anything points at it (U-146 B1): PUT /invoices/:id or PUT /transactions/:id that changes
   * contactId is 409 FINANCE_CHARGE_CLIENT_CHANGE on a finance-charge invoice (whatever is applied), else 409 INVOICE_HAS_PAYMENTS
   * {payments, credits} while a live payment or credit (memo) application or a legacy payment pointer is on it. Same-client edits
   * are unchanged. An edit down to exactly the amount paid makes the invoice paid (N2).
   */
  'invoice-client-guard-v1',
  /**
   * A deadlock on the receivables routers (/payments, /credit-memos, /customer-refunds, /finance-charges) is 409 RETRY: nothing
   * was saved, resend with the same Idempotency-Key (U-146 S1). Lock order payments -> invoices -> counter -> accounts; account
   * balances are updated in account-id order.
   */
  'receivables-retry-v1',
  /**
   * Sales tax rates to 6 places (U-148, migration 0252): journal_lines.tax_rate and companies.default_sales_tax_rate keep up to 6
   * places (8.875 % = "0.088750"); document responses and /company/settings defaultSalesTaxRate send 6-place strings. Document routes
   * accept a line taxRate as a JSON number or a long decimal and round it half up to 6 places (0.011000000000000001 -> "0.011000",
   * review B3); setup rates are strict (a string, at most 6 places, 0 <= r < 1).
   */
  'sales-tax-rate6-v1',
  /**
   * Company sales tax flags (U-25 sales-tax half, U-147): GET/PUT /company/settings salesTaxEnabled (boolean; stored NULL = on),
   * salesTaxBasis ('accrual' default | 'cash', Q-P23a), defaultSalesTaxId (an active sales tax item or group of the company, or null;
   * 400 VALIDATION_ERROR), salesTaxSsuta (boolean, default false: Q-SPF6; ClientLedger sets it true for new companies). A PUT of
   * defaultSalesTaxRate alone (MyBooks Online) moves defaultSalesTaxId to the legacy item for that rate (null for 0); a PUT of
   * defaultSalesTaxId alone sets defaultSalesTaxRate to its combined rate.
   */
  'company-sales-tax-flags-v1',
  /**
   * Idempotency-Key on the /sales-tax setup writes (U-147): POST /sales-tax/agencies, /items, /codes; PUT /:id of each; POST
   * /:id/deactivate and /:id/reactivate of each. A replay rebuilds the record.
   */
  'idempotency-sales-tax-v1',
  /**
   * Sales tax setup and documents (U-147, Q-P23d, Q-P23k, Q-P23i): /sales-tax/agencies, /items (items and groups), /codes; invoices,
   * credit memos and sales receipts (create, PUT, preview, GET) take salesTaxId (null = none; omitted: the edited document's, else the
   * client's default, else the company's), useCurrentRates and line taxCodeId, and answer salesTax {id, name, kind, rate, members [{id,
   * name, rate, tax}]} (a credit memo's member tax negative) and line taxCode {id, code, taxable, source on previews: request | client | item | is_taxable | default (a subtotal line)}. One sales tax per
   * document, tax rounded once and allocated to lines and members by largest remainder. A line taxRate selects the legacy path (rows on a
   * legacy item per rate); with salesTaxId it is 400 TAX_RATE_WITH_SALES_TAX; 400 SALES_TAX_OFF; 400 TAX_ITEM_INACTIVE (new to the
   * document); an edit keeps its saved member rates (preview problem RATE_CHANGED) unless useCurrentRates. Contacts take
   * defaultSalesTaxId and taxCodeId, items taxCodeId. Every posted sales document writes transaction_tax_lines (sum = STP lines).
   */
  'sales-tax-setup-v1',
  /**
   * Sales tax liability v2 (U-149): GET /reports/sales-tax-liability adds basis (start_date, end_date, basis accrual|cash, default the
   * company's; agency_id) and agencies [{agencyId, name, items [{taxItemId, name, rate, taxableSales, nonTaxable [{codeId, code, amount}],
   * collected, discounts, badDebts, recoveries, adjustments, paid, owedAtEnd}], totals}], totals, total, unassigned, openingPaid,
   * otherEntries, glMovement, roundingDifference (6 places) and balanceCheck, all decimal strings (totalSales / totalTax stay numbers).
   * GET /sales-tax/owed?asOf&basis&agencyId: owed per agency and item (S1: every live payment and adjustment counts whatever its date).
   * GET /reports/sales-tax-payments lists payments and linked payments. Cash collected is the running-total share per settlement (Q-P23e).
   */
  'sales-tax-liability-v2',
  /**
   * Pure-cash receipts on every cash-basis report (U-152, Q-SPF1, Q-SPF3, Q-SPF7): money received and not applied to an invoice
   * (unapplied payment remainders, held deposits, their refunds and bounces) is income in the system account "Unapplied receipts"
   * (system_tag unapplied_receipts) until applied, then moves to the invoice's income and tax at the apply date; no A/R or Customer
   * Deposits from payments on the cash Balance Sheet. Write-offs never appear on cash; invoices are recognised by cash + discount. Bill
   * payments clear A/P by cash + discount. GET /sales-tax/diagnostics/cash-basis counts what moves in closed periods (Q-P23z).
   */
  'cash-basis-spf-v1',
  /**
   * Daily sales tax (U-149, Q-P23g): daily sales template lines take salesTaxId (one active tax line, credit side, forced to Sales Tax
   * Payable) and taxCodeId (a sales line's code; none = taxable). POST /daily-sales/entries/preview adds salesTaxId, expectedTax
   * (round2(taxable sales x the rate)) and problems [TAX_DIFFERS] (a warning); posting writes tax rows for the typed tax by item.
   */
  'daily-sales-tax-v1',
  /**
   * Pay Sales Tax (U-150): POST /sales-tax/payments/preview and /payments (method check | electronic, lines, signed adjustments with a
   * reason, expectedOwed checked under the agency lock: 409 SALES_TAX_OWED_CHANGED), transaction type sales_tax_payment in /checks and the
   * print queue, GET /sales-tax/payments and /:id (stubLines), POST /payments/link and /:id/unlink (match a payment made outside),
   * POST /payments/mark-paid-through (opening lines, no GL; closing password on throughDate; 201 {runId, ...}) with GET /payments/mark-paid-through
   * and POST /payments/mark-paid-through/:runId/undo. lines[].amount null or absent = owed + adjustments (computed by the engine). An edit of a
   * linked check or journal entry that moves its date or Sales Tax Payable debit is 409 SALES_TAX_LINKED. Void with POST
   * /transactions/:id/void; no edit.
   */
  'sales-tax-pay-v1',
  /** Idempotency-Key on POST /sales-tax/payments, /payments/link, /payments/:id/unlink, /payments/mark-paid-through and its /:runId/undo (U-150). */
  'idempotency-sales-tax-pay-v1',
  /**
   * Exemption certificates (U-151): GET/POST /sales-tax/exemptions (?contactId), GET/PUT /:id, POST /:id/deactivate|reactivate (keyed
   * like the other setup writes, idempotency-sales-tax-v1); GET /reports/exemptions-expiring?asOf&within=60 (status expired | expiring).
   * Invoice and sales receipt previews add warnings [{code: EXEMPTION_MISSING | EXEMPTION_EXPIRED | EXEMPTION_EXPIRING (30 days)}] for a
   * client whose tax code is not taxable.
   */
  'tax-exemptions-v1',
  /**
   * SSUTA early-payment discounts and bad debts (U-153, Q-P23m / Q-SPF3 / Q-SPF6): while the company setting salesTaxSsuta is on
   * (default off; a new ClientLedger company turns it on), a payment's discount D and write-off W carry their share of the invoice's
   * sales tax (running total over cash + discount + write-off, split by largest remainder): Dr Sales Tax Payable d + w, discount D - d,
   * write-off W - w; rows kind discount / bad_debt with the application id. POST /payments/preview adds invoices[].discountTax,
   * .writeOffTax, totals.discountTax, .writeOffTax and salesTaxSsuta. A bounce gives back the stored shares and mirrors the rows. The
   * switch applies to postings made while it is on. Bad-debt rows count on accrual only (the liability report), discount rows on both.
   */
  'sales-tax-ssuta-v1',
  /**
   * Recovered bad debts (U-154): POST /payments/write-off-recoveries {invoiceId, date, amount, memo?} -> 201 RecoveryRecord {id,
   * txnType bad_debt_recovery, status, date, customerId, invoiceId, invoiceNumber, amount, recoveredTax, taxLines, invoiceBalanceDue,
   * memo, updatedAt}: Dr A/R, Cr the write-off account, Cr Sales Tax Payable the recovered tax; the invoice reopens. GET
   * /payments/write-off-recoveries/:id; GET /payments/write-offs?customerId&invoiceId&includeRecovered (what can be recovered). 409
   * RECOVERY_EXCEEDS_WRITE_OFF {available}, 400 RECOVERY_DATE_INVALID; void via /transactions/:id/void (409 RECOVERY_IN_USE once the
   * reopened balance was paid); 409 WRITE_OFF_RECOVERED on bounce, void and edit of the payment that wrote it off. Transaction type
   * bad_debt_recovery ("Recovered bad debt"); cash basis ignores it.
   */
  'bad-debt-recovery-v1',
  /** Idempotency-Key on POST /payments/write-off-recoveries (U-154). */
  'idempotency-recovery-v1',
  /**
   * Item kinds and the purchase side (U-39b): itemType inventory_part; purchaseDescription, purchaseCost, expenseAccountId and
   * preferredVendorId on every kind; assetAccountId and cogsAccountId (required) and reorderPoint / reorderQuantity on parts; unitLabel
   * (at most 10 characters); read-only quantityOnHand (4 places), averageCost (6) and assetValue (2) strings on parts (null on other
   * kinds). PUT /items/:id locks the row and takes expectedUpdatedAt (409 STALE); the name check runs in the transaction. Moving the
   * kind to or from inventory_part with posted lines is 409 ITEM_IN_USE; a part's asset account can't change once it has stock
   * movements (409 ITEM_HAS_INVENTORY); a new part while inventory is off is 400 INVENTORY_OFF.
   */
  'item-types-v1',
  /**
   * Inventory asset account (U-156): turning inventory on adopts the active other-current-asset account named "Inventory Asset", else
   * the one such untagged account named "Inventory" or "… Inventory" (a chart template's; not when two or more match), or
   * creates "Inventory Asset", tags it system_tag inventory_asset and makes sure a cost of goods sold account exists. The tagged account and the
   * accounts parts name (active parts, and inactive parts with stock movements) can't be deactivated, merged away or change type (409 ACCOUNT_IN_USE).
   */
  'inventory-account-v1',
  /** inventoryEnabled on GET/PUT /company/settings (U-25; stored NULL = off); off while stock or value remains is 409 INVENTORY_IN_USE. */
  'company-inventory-flag-v1',
  /**
   * Average-cost inventory costing in the ledger core (U-157, U-158; P24 E2a + E2b): inventory_movements, one per (document, part,
   * linked sale); the item re-walked from the first affected position on every post, edit, void and delete; derived lines (lineRole cogs |
   * inventory_relief | cost_correction | cost_residual) on bills, checks and card charges (expense), vendor credits, invoices, sales
   * receipts / cash sales, credit memos and inventory adjustments, returned outside lines as inventoryLines [{role, accountId, amount,
   * movementId}] on GET /transactions/:id, /invoices/:id, /bills/:id, /vendor-credits/:id, /credit-memos/:id, /sales-receipts/:id and the
   * PUT /checks/:id reply. Credit-memo lines take returnOf {transactionId} (an invoice or sales receipt that sold the item): returned at
   * that sale's cost by cumulative difference (Q-P24e), re-valued when the sale re-costs; 400 RETURN_BEFORE_SALE, 400
   * RETURN_EXCEEDS_SALE, 409 SALE_HAS_RETURNS (Q-P24x); without returnOf at the current average. NEGATIVE_STOCK {itemId, date, onHand}
   * in warnings[] of posting replies and of the invoice, credit memo and sales receipt previews. A part line needs a quantity; purchases
   * post to the part's asset account; a line on an inventory asset account without a part outside journal entries is 400
   * INVENTORY_ACCOUNT_DIRECT; a client-sent derived lineRole is 400 VALIDATION_ERROR; parts on other document types are 400
   * INVENTORY_DOCUMENT_UNSUPPORTED; any document with part lines dated on or before the closing date (old or new date) is 409
   * INVENTORY_PERIOD_CLOSED before any write, closingPassword or not (owner decision 2026-11-06; no restatement); bulk moves and memorize of inventory documents are 409 INVENTORY_DOCUMENT;
   * deadlocks, serialization failures and lock timeouts are 409 RETRY. GET /items stock figures come from the movements.
   */
  'inventory-costing-v1',
  /**
   * Inventory adjustments and counts (U-159, P24 E3): POST/GET/PUT/DELETE /inventory/adjustments(/:id) and POST /:id/void (Idempotency-Key,
   * expectedUpdatedAt 409 STALE), one line per part {itemId, quantityChange?, valueChange?} against an adjustment account; quantity only at
   * average cost; a value-only line with nothing on hand is 400 INVENTORY_NO_STOCK (Q-P24s). GET /inventory/count-sheet?asOf (active parts,
   * on hand and value as of the date) and POST /inventory/counts {asOf, adjustmentAccountId, lines: [{itemId, sheetOnHand, countedQuantity}]}:
   * on hand recomputed under the item locks, any mismatch 409 STALE listing every such item, else one adjustment for the differences (Q-P24g).
   * POST /items takes opening {quantity, value, asOf} on a part: an adjustment against Opening Balances (created if missing) in the item's
   * transaction (Q-P24h). Anything dated on or before the closing date is 409 INVENTORY_PERIOD_CLOSED.
   */
  'inventory-adjust-v1',
  /**
   * Inventory reports (U-160, P24 E4), from the stock ledger as decimal strings: GET /reports/inventory-valuation?asOf (per item on hand,
   * average cost, value, percentOfTotal; per inventory asset account valuation, accrual glBalance as of the date and difference; totalValue;
   * basisNote on cash-basis companies), GET /reports/inventory-valuation-detail?from&to&itemId&limit&offset (movement rows in posting order
   * with running figures, opening per item) and GET /reports/inventory-stock-status?asOf (active items, on hand, reorder point, reorder flag).
   * Inventory off: 400 INVENTORY_OFF.
   */
  'inventory-reports-v1',
  /**
   * Reorder alerts (U-78, P24 E4): GET /items/reorder-alerts {data, total} and GET /reports/reorder {title, asOf, data}: active inventory items
   * with a reorder point whose on hand now is at or below it, with reorder quantity and preferred vendor.
   */
  'reorder-alerts-v1',
  /**
   * Units of measure (U-161, P24 E5, Q-P24i): GET/POST /unit-sets, GET/PUT/DELETE /unit-sets/:id (a base unit and units with fixed factors,
   * base units per unit, 6 places; expectedUpdatedAt 409 STALE); items take unitSetId, defaultPurchaseUnitId, defaultSaleUnitId and return
   * unitPrices; every item line (bills, vendor credits, checks, card charges, invoices, credit memos, sales receipts, cash sales, inventory
   * adjustments and counts) takes unitId (null = base): quantity and unitPrice stay in that unit, baseQuantity = round4(quantity x factor) half
   * away from zero drives stock, costing and reports; 400 UNIT_NOT_IN_SET, 400 UNIT_QUANTITY_TOO_SMALL; a unit on any line keeps its factor and
   * set, and an item on any line keeps its set (409 UNIT_IN_USE, Q-P24w). GET /reports/reorder adds purchaseUnit and
   * reorderQuantityInPurchaseUnit; stock status adds unitSetId and baseUnit. Migration 0260.
   */
  'units-of-measure-v1',
  /**
   * Bank Feed closed period (U-165): PUT /banking/feed/:id/categorize, POST /banking/feed/:id/approve, POST /banking/feed/bulk-approve,
   * POST /banking/feed/bulk-categorize and POST /banking/feed/bulk-post-to-suspense take `closingPassword` (or a staff
   * `overrideConfirmed: true` when the company has no closing-date password) like POST /transactions. Single item: 423
   * TB_PERIOD_LOCKED (details lockDate, canOverride, closingPasswordRequired), 403 CLOSING_PASSWORD_INVALID, 429
   * CLOSING_PASSWORD_RATE_LIMIT; an allowed posting writes a closing_date_override audit row. Bulk: a wrong password is 403 before any
   * item posts; a closed-period item without one is a `failures` entry {id, error, code: 'TB_PERIOD_LOCKED'}; every failure carries
   * its error `code` when there is one.
   */
  'feed-closing-date-v1',
  /**
   * Exact Bank Feed posting (U-164): categorize and approve post the item amount exactly as stored (decimal.js, no floating point).
   * PUT /banking/feed/:id/categorize and PUT /banking/feed/:id/assign take `splits?: [{accountId, amount ^\d{1,12}(\.\d{1,2})?$ > 0,
   * tagId?|null, memo? <= 500}]`, 2-50 lines, adding up exactly to |amount|, else 400 SPLITS_DONT_BALANCE {kind: 'fixed', difference,
   * splitTotal, amount}; an amount with more than 2 decimals can't be split (400 AMOUNT_NOT_CENTS). The owner's account overrides a
   * rule's staged split: categorize or assign without `splits` posts or stages one line on accountId (assign clears the staged split).
   * Staged percentage splits must total exactly 100 as decimals (400 SPLITS_DONT_BALANCE {kind: 'percentage', percentTotal}; rule
   * create and update also refuse any other total) and are allocated in cents by largest remainder, equal remainders by line order
   * (100.00 at 33.334 / 33.333 / 33.333% = 33.34 / 33.33 / 33.33; 0.03 at 50 / 50% = 0.02 / 0.01); staged fixed splits round to cents half away from zero and must add up exactly
   * (400 SPLITS_DONT_BALANCE); a negative fixed line posts on the other side; 0.00 lines are left off.
   */
  'feed-exact-v1',
  /**
   * Line-level bank feed matches (U-166, U-172; migration 0265): a feed item matches one journal line on its own bank account, a
   * credit for money out (feed amount > 0) or a debit for money in (< 0), for exactly |amount|, on a posted entry, not held by another
   * item (bank_feed_items.matched_journal_line_id, unique). The same predicate drives GET /banking/feed/:id/match-candidates (one row
   * per line: id = the entry, journalLineId, amount in the feed sign), the list's matchCandidateCount, the review buckets and GET
   * /banking/feed/:id/payroll-overlap ({overlaps: [{txnId, journalLineId, memo, date, amount}]}, money out only, exact; each payroll
   * bank line matches its own item). PUT /banking/feed/:id/match {transactionId, journalLineId?} on a pending or assigned item: 400
   * LINE_REQUIRED {journalLineIds} when more than one line fits, 400 MATCH_MISMATCH {field}, 409 LINE_ALREADY_MATCHED; audited;
   * response {message, item}. U-136 sign fix: money in is a negative feed amount (match candidates, POST /payments/receive
   * bankFeedItemId). Categorize and approve stamp the posted entry's bank line. Voiding an entry a feed item points at is allowed
   * (Q-P26u): every such item keeps its status and link, gets entryVoided / entryVoidedAt (list filter entryVoided=true|false,
   * GET /banking/feed/counts entryVoided) and an audit row (bank_feed, entry_voided). POST /banking/feed/:id/review-again (Idempotency-Key
   * required) unlinks it back to pending with its suggestion and no staged values, audited; 409 ENTRY_NOT_VOIDED otherwise.
   */
  'feed-match-v2',
  /**
   * Feed review states and keys (U-173): categorize, approve, assign, match, exclude and unexclude answer 409 FEED_ITEM_NOT_PENDING
   * {status} (was 400) for an item not waiting for that action; categorize takes pending or assigned items; categorize and approve
   * claim, post and flip the item in one database transaction (no 'categorizing' left behind); on engine start rows left
   * 'categorizing' for more than 5 minutes go back to assigned or pending. Idempotency-Key (`x-idempotency: true`) is optional on PUT
   * /banking/feed/:id/categorize, POST /banking/feed/:id/approve and PUT /banking/feed/:id/match, and required (400
   * IDEMPOTENCY_KEY_REQUIRED) on POST /banking/feed/:id/duplicate and /review-again; none on the bulk routes. Rules never post in
   * desktop mode (legacy auto_confirm rules only stage, Q-P26o), and AI never runs unattended there (imports, recleanse; Q-P26c).
   */
  'feed-idempotency-v1',
  /**
   * Bank feed review (U-174, U-168; migration 0266): POST /banking/feed/:id/duplicate {decision: keep | remove} (Idempotency-Key
   * required): keep clears possibleDuplicate, remove excludes the row with exclusionReason 'duplicate' (unexclude brings it back
   * still flagged); 409 NOT_A_POSSIBLE_DUPLICATE; an import Undo counts removed duplicates as untouched. GET /banking/feed rows add
   * duplicateOf {id, date, amount, description, memo, status} | null, suggestedRule {id, kind: conditional | legacy, name, autoAccept,
   * updatedAt} | null (the rule that staged the suggestion, bank_feed_items.suggested_rule_id / _kind, written with the suggestion;
   * autoAccept = a legacy rule's auto_confirm, false for conditional rules until feed-accept-v1), bucket, entryVoided, entryVoidedAt,
   * matchedJournalLineId and exclusionReason; filters bucket=ready|review|matches, possibleDuplicate=true|false, entryVoided=true|false.
   * GET /banking/feed/counts {waiting, ready, review, matches, possibleDuplicate, accepted, entryVoided, excluded, inProgress} uses the
   * same predicates (scope bankConnectionId, startDate, endDate). Buckets, first match wins: possible duplicate = review; a match signal
   * (a candidate line, or one Payments Clearing item for exactly a money-in amount within 10 days) = matches; no account, a non-rule
   * suggestion under 0.80, mark_for_review or a staged split that can't post = review; else ready. Classification rows of legacy rules
   * carry matched_bank_rule_id. Waiting conditional-rule rows of earlier imports were backfilled; legacy-rule rows get their
   * attribution on the next Reprocess Rules.
   */
  'feed-review-v1',

  /**
   * Inventory checkpoint fixes (U-162, ClientLedger PR-4; migration 0261): one total position order for stock ledger reads (a credit memo's
   * unlinked row first, then its linked rows by their sale's date and entry order, so the order survives a tenant import; the import
   * re-walks every item; on hand, valuation, count sheet and walk agree); NEGATIVE_STOCK (one per item) also when a void, delete or
   * edit takes a later row below 0, when an earlier value-only adjustment is left at on hand 0 or below, and on each sale while already
   * below 0 (previews too), never for the posting's own inflow; parts on a new or edited document while inventory is off are 400
   * INVENTORY_OFF (an edit of only the memo of an older document with parts included); a return linked to a sale sold below 0 comes back
   * at relief + the correction attributed to it (its own returns cure its short units first), never below 0;
   * cash-basis COGS and inventory relief followed every settlement (payment, write-off, applied credit memo, $0 sale, Q-PR4a; since
   * U-335 cash-basis-cogs-on-sale-v1 they stay on the sale's or credit memo's own date);
   * valuation detail rows carry expenseKind; adjustment lines with opposite-sign quantity and value, and part lines with more than 2
   * decimals, are 400 VALIDATION_ERROR.
   */
  'inventory-checkpoint-v1',
  /**
   * Bank file import batches (U-06; migrations 0262 U-163 and 0263): POST /banking/feed/import-batch takes one account section of a
   * parsed bank file {accountId, format, fileName, sourceFileSha256, sectionIndex, sectionStart, sectionEnd, amountsFlipped, csvMapping?
   * (at most 16,384 characters as JSON), dryRun, relinkIdentity?, bankIdentity?: {bankId?, acctId} (the raw OFX BANKID/ACCTID, loopback
   * only, Q-P25u: the engine keeps the last 4 characters of acctId as the mask and an HMAC-SHA256 of "v1|" + trim(bankId or "") + "|" +
   * trim(acctId) under a per-company link key that it makes on the first commit, stores encrypted and carries in a tenant export; the raw
   * values are never stored, logged, audited or kept with an Idempotency-Key), fileEndingBalance? (400 VALIDATION_ERROR unless
   * ^-?\d{1,12}(\.\d{1,2})?$), fileEndingDate?, rows: [{line, date, amount, description, memo?, checkNumber?, fitid?, include?,
   * changedAction?}]}; amounts are decimal strings in the feed sign (positive = money out) matching ^-?\d{1,12}(\.\d{1,2})?$. The engine
   * computes dedupe keys v1 (packages/api/src/services/bank-import/__fixtures__/dedupe_v1.json; OFX/QFX description = NAME only, MEMO goes
   * in memo and is never keyed) and returns {batchId?, sameFileImportedAt?, identityLinkedElsewhere?, insertedItemIds, postProcessing?,
   * rows: [{line, status new|duplicate|possible_duplicate|changed, reason?, existingItemId?, existingImportedAt?, existingPending?,
   * closedPeriod, inserted, replaced?}], counts, insertedTotal, balanceCheck?}. Classification runs step by step over all rows (order
   * independent): same FITID + same amount + posted date within 5 days = duplicate; then same row key = duplicate (not when the row has a
   * new FITID and the item another one); then same FITID with another amount = changed; then look-alikes. A commit inserts new rows and
   * possible duplicates (feed items carry possibleDuplicate and possibleDuplicateOf, also on GET /banking/feed; include:false skips a row),
   * never exact duplicates; "replace" keeps the item with its own batch and undo of the replacing batch restores it. A matching saved
   * rule is staged as a suggestion (suggestedAccountId, matchType "rule"), never posted. A dry run needs read permission on banking, a
   * commit write (Q-P25ab); a dry run takes no Idempotency-Key (400 IDEMPOTENCY_KEY_NOT_ALLOWED); a commit needs one (400
   * IDEMPOTENCY_KEY_REQUIRED) and replays its stored result with the live postProcessing. 422 account_not_bank_or_card,
   * account_not_in_company, invalid_row {line, field}, too_many_rows, batch_total_too_large; 409 identity_linked_elsewhere. Never
   * posts, never calls AI. GET /banking/feed/import-batches, DELETE /banking/feed/import-batches/:id (undo {batchId, removed, restored,
   * kept, undoneAt}; 409 rows_already_used {lines} unless ?pendingOnly=true, 409 already_undone; 409 still_preparing only as in
   * bank-import-progress-v1), POST /banking/connections/lookup {bankId?, acctId?, mask?} (read permission). A bank transaction id is
   * unique per bank connection (U-163).
   */
  'bank-import-batch-v1',
  /**
   * Import post-processing progress and undo while preparing (U-06 follow-up, Q-P25ad; migration 0264). Post-processing runs in chunks
   * (20,000 rows in seconds). GET /banking/feed/import-batches rows carry processed (items done) and total (items to do; null until it
   * starts), raised after each chunk. postProcessing (list, commit replay) is scheduled | done | failed | cancelled; cancelled = an undo
   * stopped it. DELETE /banking/feed/import-batches/:id while post-processing runs stops it after its current chunk and undoes (200, as
   * before); when the undo does not go through (rows_already_used) post-processing goes on. 409 still_preparing only when it did not
   * stop within 20 s: nothing was undone, retry. Rows with status changed also carry existingAmount (the existing item's amount before
   * this batch: decimal string, feed sign, at least 2 decimals) and existingDate (YYYY-MM-DD), dry run and commit (Q-P25af).
   */
  'bank-import-progress-v1',
  /**
   * Bank file import account types (U-175): POST /banking/feed/import-batch takes an asset account with any bank register
   * detail type (bank, checking, savings, cash, petty_cash; the set bank deposits and batch groups use) or a credit_card
   * liability. Bank register types are balance-checked as a bank (debit balance). Other accounts stay 422
   * account_not_bank_or_card.
   */
  'bank-import-account-types-v1',
  /**
   * Feed transfers and deposits (U-171). GET /banking/feed/:id/transfer-candidates?windowDays=1..10 (default 3) → {candidates:
   * [{feedItemId, accountId, accountName, date, amount}]}: pending or assigned items on another GL account with the exact opposite
   * amount (feed sign, decimal string), closest date first. POST /banking/feed/:id/transfer {otherFeedItemId | toAccountId,
   * closingPassword?} posts ONE transfer (source bank_feed) dated on the money-out side (the closing date is checked against it)
   * and matches every item to it in one database transaction; 400 TRANSFER_MISMATCH {field}. POST /banking/feed/:id/deposit
   * {sourceTransactionIds (1-100), feeLines?: [{accountId, amount ^\d{1,12}(\.\d{1,2})?$ > 0, memo? ≤ 500}] (≤ 10),
   * closingPassword?} posts ONE deposit from the payments' live Payments Clearing amounts (Dr bank, Cr Clearing per payment, Dr
   * each fee account) and matches it; payments − fees must equal the bank amount exactly (400 FEED_ITEM_MISMATCH {difference}),
   * 400 FEE_ACCOUNT_INVALID {accountId} (bank/card, Payments Clearing, A/R, A/P or another company), 400
   * PAYMENT_NOT_PENDING_DEPOSIT {id}, 409 PAYMENT_BOUNCED. Both posts: response {transaction, items: [{feedItemId,
   * journalLineId}]} (deposit adds payments [{id, amount}]); Idempotency-Key required (400 IDEMPOTENCY_KEY_REQUIRED); 409
   * FEED_ITEM_NOT_PENDING {id, status}, 409 FEED_ITEM_IN_USE {id}, 409 FEED_ITEM_POSSIBLE_DUPLICATE {id, possibleDuplicateOf} (an
   * item still flagged; keep or remove it first); closed period as feed-closing-date-v1; audited. Practice
   * match-apply transfers post the same way; its amounts are exact decimals.
   */
  'feed-match-post-v1',
  /**
   * GET /dashboard/account-balances (U-77) → [{accountId, name, accountNumber, kind bank|card, booksBalance, bankFileBalance|null,
   * bankFileDate|null, booksBalanceAtFileDate|null}] per active bank, cash and card account: the latest bank file by file ending
   * date, then import time, undone imports skipped. Register sign (a card: positive = owed). Decimal strings.
   */
  'account-balances-v1',
  /**
   * POST /banking/feed/accept (U-170): {items: [{id, accountId?, contactId?, tagId?, memo?, splits?, matchTransactionId?,
   * journalLineId?}] (1-500) | ruleId + ruleKind (conditional|legacy) + ruleUpdatedAt + bankConnectionId? + afterId?,
   * closingPassword?} → {undoGroupId, posted, matched, skipped: [{id, reason}], failures: [{id, code, error, details?}],
   * remaining, nextAfterId}. Validate then post in ONE database transaction under one required Idempotency-Key (replay
   * identical; GET /banking/feed/accept-groups/:id over 512 KB). Skips not_found, in_use, not_pending, possible_duplicate,
   * has_match (any match signal, incl. the other side of a transfer, unless values or a match are sent), incomplete,
   * staging_differs; failures TB_PERIOD_LOCKED, SPLITS_DONT_BALANCE, AMOUNT_NOT_CENTS, MATCH_MISMATCH, LINE_REQUIRED,
   * LINE_ALREADY_MATCHED. Rule mode: 409 RULE_CHANGED {updatedAt}, 409 RULE_NOT_AUTO_ACCEPT, 404 RULE_NOT_FOUND; 500 rows per
   * call, continue with afterId = nextAfterId. conditional_rules.auto_accept (CRUD autoAccept; list suggestedRule.autoAccept)
   * never posts on its own. Rule conditions: amount_abs, exact decimal amount comparisons. Desktop mode skips the
   * CONDITIONAL_RULES_V1 flag check. The other side of a transfer is a match signal (bucket "matches").
   * GET /banking/feed (Q-P26y): status=accepted lists every categorized and matched row (entryVoided included; total =
   * /counts accepted), paged; rows carry transferCandidate {feedItemId, accountId, accountName} | null, the other side of a
   * transfer when exactly one waits (the matches bucket's transfer rule, 3 days or transferWindowDays, feed-transfer-window-v1), null on rows that aren't waiting.
   */
  'feed-accept-v1',
  /**
   * POST /banking/feed/undo (U-169): {feedItemIds (1-500) | undoGroupId, force?, closingPassword?} → {undone: [{id, kind,
   * transactionId, entry: deleted|kept, undoGroupId}], failures: [{id, code, error, details?}]}. Works only from accept records
   * (every accept, categorize, approve, match, payment, transfer and deposit writes one; transfer, deposit and PUT match return
   * undoGroupId) whose row still points at the recorded entry. Deletes a posted entry after unlinking every row on it (both
   * transfer sides; a deposit's payments go back to Payments Clearing exactly) whenever the posting row is in the request, also
   * with a later match selected; a request of only matches / payments, or a voided entry, is only unlinked. The changed check
   * covers date, contact, memo and each line's account, debit, credit and tag; a held entry is FEED_ITEM_IN_USE. Restores each
   * row's prior review state (Review again too); counts a learning override. 409 FEED_UNDO_CHANGED {ids}
   * (the entry changed since; nothing undone; resend with force); failures FEED_UNDO_RECONCILED, TB_PERIOD_LOCKED,
   * PAYMENT_BOUNCED, FEED_ITEM_NOT_ACCEPTED, FEED_ITEM_IN_USE. Idempotency-Key required.
   */
  'feed-undo-v1',
  /**
   * GET /banking/feed and GET /banking/feed/counts take transferWindowDays (U-177): an integer 1-10, default 3 (400
   * VALIDATION_ERROR otherwise). It is the transfer twin window of the matches bucket (bucket, ?bucket=matches, /counts matches)
   * and of the list's transferCandidate, as GET /banking/feed/:id/transfer-candidates windowDays; send the same value to both so
   * the counts equal the list totals. POST /banking/feed/accept's has_match skip keeps the 3-day window.
   */
  'feed-transfer-window-v1',
  /**
   * GET /banking/feed rows carry acceptKind (U-178): post | match | transfer | deposit | payment, the kind of the row's live accept
   * record (this item, its current entry, not undone, newest; the record POST /banking/feed/undo acts on), else null (waiting,
   * excluded, or accepted before accept records existed). A matched row with acceptKind transfer or deposit was posted by that
   * accept; match means it was linked to an entry already in the books.
   */
  'feed-accept-kind-v1',
  /**
   * Deleting an entry reopens its documents (U-180): ledger deleteTransactionInTx (DELETE /transactions/:id, POST
   * /banking/feed/undo of a posted entry, a journal entry's reversal, DELETE /inventory/adjustments/:id, any other caller)
   * sets every document draft converted onto the entry (convert, attach or a feed accept with documentDraft) back to
   * status ready with convertedTransactionId / convertedType / convertedAt cleared and a new updatedAt (kind and reading
   * kept), and moves its own file, when still on the entry, back onto a draft key (the key it was relinked from, else the
   * draft's id), together with every other file on the entry that the same relink took off that key (U-183,
   * attachments.source_draft_key); files filed on the entry by hand stay. Same database transaction, audited
   * (`reopened: true`); a draft whose file was deleted reopens without one. DELETE /transactions/:id answers
   * {transaction, reopenedDrafts: [id]} and the undo response adds reopenedDrafts (sorted). A void keeps the entry and its
   * drafts stay converted (an attach to a void entry stays 409 TRANSACTION_NOT_POSTED); an Undo that keeps the entry (a
   * match) keeps its documents. Migration 0269: index idx_document_drafts_converted; 0270: attachments.source_draft_key.
   */
  'document-drafts-reopen-v1',
  /**
   * POST /banking/feed/accept items take documentDraft {id, expectedUpdatedAt} (U-181): after the row posts or matches, the
   * draft is filed on the entry in the same database transaction as POST /document-drafts/:id/attach does (draft key files
   * move, draft converted onto the entry, audited attached: true with feedItemId and undoGroupId). A draft that can't be
   * attached fails its row with nothing posted: failures DOCUMENT_DRAFT_CLOSED (details.transactionId), STALE
   * (details.updatedAt), DOCUMENT_FILE_MISSING, ATTACHMENT_NOT_DRAFT, INVALID_KIND (statement), TARGET_NOT_ATTACHABLE,
   * PERMISSION_DENIED, NOT_FOUND. One draft on two items is 400 VALIDATION_ERROR; permission (draft kind + entry resource)
   * is checked before a replay too (403). Drafts are locked after the feed rows and before any entry. A replay returns the
   * stored response. Undo of the posted entry reopens the draft (document-drafts-reopen-v1).
   */
  'feed-accept-draft-v1',
  /**
   * POST /banking/feed/accept runs convert's duplicate check on a row that would post an expense with a documentDraft
   * (U-185), before anything posts and under convert's company + vendor advisory lock: vendor = the row's contact, else
   * the draft's suggestedContactId; reference = the draft's docReference; total and date = the row's. A posted bill or
   * expense of the vendor with that reference, or the same total within 60 days, not listed in
   * documentDraft.acknowledgeDuplicateOf (uuid[], max 50) fails the row DOCUMENT_POSSIBLE_DUPLICATE (distinct from the
   * bank line's possible_duplicate skip) with details {draftId, matches} (matches as GET /document-drafts/:id/duplicates,
   * source transaction); the row stays waiting and the draft unchanged. Acknowledged matches post once (audited as
   * acknowledgedDuplicates on the draft's attach row). Rows that match an existing entry or bring money in are not checked.
   */
  'feed-accept-draft-duplicates-v1',
  /**
   * The document duplicate check also runs when no vendor is known (U-99): on POST /document-drafts/:id/convert (no
   * body contactId), on POST /banking/feed/accept with a documentDraft (no row contact and no suggestedContactId) and in
   * GET /document-drafts/:id/duplicates (no suggestedContactId). It looks at posted bills (open ones too), expenses,
   * card charges and checks of any vendor in the company (not void or deleted): the same normalized reference (when the
   * document has one), or the exact same total dated within 7 days either side. Matches have the usual shape plus
   * noVendor: true (false on every vendor-rule match) and are acknowledged the usual way (acknowledgeDuplicateOf;
   * refusals POSSIBLE_DUPLICATE / DOCUMENT_POSSIBLE_DUPLICATE). Other live drafts are matched only with a vendor. With
   * a vendor the rules are unchanged. Vendorless checks serialize on a company-wide advisory lock.
   */
  'document-duplicates-no-vendor-v1',
  /**
   * Exact reconciliation (U-188): GET /banking/reconciliations/:id and every route returning a reconciliation add
   * clearedBalanceExact and differenceExact (decimal strings; clearedBalance / difference stay JSON numbers for older
   * clients), clearedDeposits / clearedPayments {count, total} and per line amount (debit - credit) and
   * afterStatementDate. complete only at a difference of exactly 0 (400 RECONCILE_DIFFERENCE_NOT_ZERO {difference}) and
   * stores the real difference. PUT lines / PATCH / refresh / complete / cancel on a reconciliation not in progress: 409
   * RECONCILIATION_NOT_IN_PROGRESS {status}. PATCH flips a liability's statement balance like start. PUT lines takes up
   * to 10,000 lines in two statements; ?view=summary (GET, PATCH, PUT lines) leaves the lines out. One in-progress
   * reconciliation per account (unique index, migration 0272): start answers 409 RECONCILIATION_IN_PROGRESS
   * {reconciliationId}. complete and cancel are audited in their transaction.
   */
  'reconcile-exact-v1',
  /**
   * Begin charges, later lines, bank-file pre-check, drift (U-189, migration 0271): start and PATCH take serviceCharge /
   * interest {amount, date, accountId} (or null), counted in the cleared balance until complete posts them (an expense /
   * a deposit, closing date enforced, closingPassword on complete); pending {serviceCharge, interest}; PATCH of a posted
   * charge 409 RECONCILE_CHARGE_POSTED {kind}; PATCH takes statementDate. start / refresh take includeLaterLines and
   * precheck: 'bank_feed'. Lines carry fromBankFeed, source, sourceId. beginningBalanceDrift {reconciliationId, expected,
   * actual, difference} | null and postingLocked. refresh removes rows whose journal line is gone.
   */
  'reconcile-begin-v1',
  /**
   * POST /banking/reconciliations/:id/undo {mode?: clear_checks | keep_checks | discard, closingPassword?} (U-190):
   * owner only in desktop mode (403 RECONCILE_ADMIN_REQUIRED; in server mode banking write decides,
   * owner-only-gates.ts); 409 RECONCILIATION_NOT_LATEST, RECONCILIATION_IN_PROGRESS,
   * RECONCILIATION_NOT_COMPLETE; closed period needs the closing password (423 TB_PERIOD_LOCKED), override audited;
   * posted charges stay; one audit row {undo: {mode}} with the cleared line ids before.
   */
  'reconcile-undo-v2',
  /**
   * GET /reports/reconciliation-discrepancy?account_id= (U-191; reports read + banking read): {accountId, rows, drift}.
   * rows: kind changed | voided | deleted (audit rows on reconciled entries written after the reconciliation was
   * finished), added_after (entries dated inside a reconciled period, entered after it was finished, not cleared),
   * reconciliation_undone (undo audit rows, with undoMode); reconciliationId, statementDate, transactionId, txnDate,
   * txnType, number, payee, reconciledAmount, effect (strings), changedAt, changedBy, fields[] (names only, never values).
   * drift: the latest completed reconciliation's {reconciliationId, expected, actual, difference} | null.
   */
  'reconcile-discrepancy-v1',
  /**
   * Editing an entry through the full-replace path keeps in-progress reconciliation ticks and bank-file links (U-192):
   * each old line referenced by an in-progress worksheet row or bank_feed_items.matched_journal_line_id moves to the single
   * new line on the same account and side. A worksheet row stays ticked only if the amount is unchanged (else unticked,
   * audited); with no single match it is removed (refresh adds the new line). A feed row moves only if the amount is
   * unchanged. Completed reconciliations are not touched.
   */
  'line-identity-v1',
  /**
   * Reconcile hardening (U-193, P27 review): GET of an in-progress worksheet and complete leave out rows whose entry is no
   * longer posted (complete deletes them first, audit droppedLineIds), so a void after ticking no longer counts. Start and
   * PATCH statementDate answer 409 RECONCILE_STATEMENT_DATE_ORDER {latestReconciliationId, latestStatementDate} for a date on
   * or before the latest completed reconciliation's; "latest" breaks a same-date tie by the later finish (beginning balance,
   * undo). An edit, void or delete of an entry on a worksheet locks that reconciliation header first, so it waits for a
   * Finish in flight and then meets the completed-reconciliation guard. PATCH of a posted charge whose entry was voided or
   * deleted is accepted: the charge is pending again and the next complete posts it.
   */
  'reconcile-hardening-v1',
  /**
   * Reconcile QA follow-ups (U-194–U-196, P27 QA). Registers of every bank detail type (bank, checking, savings, cash,
   * petty_cash) report the bank allowedEntryTypes [expense, deposit, transfer, journal_entry] (U-194). Changing the date
   * or reconciled line of an entry cleared in a completed reconciliation, voiding it, or voiding such a bill payment is
   * 409 RECONCILED_TRANSACTION like delete (was a code-less 400; message text unchanged); every RECONCILED_TRANSACTION
   * carries details {action: void | update | delete, field?: txnDate | lines (update), reconciliationId, statementDate}
   * naming the latest such reconciliation (U-195). The register summary's lastReconciliationDate is the latest completed
   * reconciliation's statement date: statement date DESC, then completedAt DESC (U-196).
   */
  'reconcile-qa-v1',
  /**
   * Category edit of a reconciled entry (U-198, P27 QA-13). An edit of an entry cleared in a completed reconciliation
   * keeps every line on a reconciled account and the date (else 409 RECONCILED_TRANSACTION as before); its other lines,
   * also balance-sheet ones such as A/R, owner's equity or a loan, can be recategorized. Before, every balance-sheet
   * line was kept, so moving a deposit's A/R line to income or a check's owner's-draw line to an expense was refused.
   * An unchanged balance-sheet line keeps its id; a replaced one carries its in-progress worksheet row and bank-file
   * link to its successor (U-192).
   */
  'reconciled-category-edit-v1',
  /**
   * Bank lines whose entry was changed (U-199, ClientLedger PR-5 B1, Q-PR5a). An edit of an entry that changes the amount of
   * a bank feed row's line, or moves it to another account, is kept (never refused); the row keeps its status and entry and
   * gets entryChanged / entryChangedAt (list filter entryChanged=true|false, /feed/counts entryChanged, audit bank_feed
   * entry_changed). matchedJournalLineId names the entry's new line when one line on the bank account and side pairs and no
   * other row holds it (the line stays held), else null (no line held, and the row no longer holds the whole entry). A flagged
   * row is never a reconcile pre-check source or fromBankFeed. POST /feed/:id/review-again takes it (as entryVoided) back to
   * waiting. POST /feed/undo's reconciled check for an unlink uses the entry's current lines on the row's account. Migration
   * 0273 clears and flags rows whose line was already gone (audited, reason backfill_0273).
   */
  'feed-entry-changed-v1',
  /**
   * Bank feed guards for direct callers (U-200, ClientLedger PR-5 S1, S3, N1, N2). POST /feed/accept takes transferWindowDays
   * (1-10, default 3) for its has_match transfer signal. PUT /feed/:id/categorize, POST /feed/:id/approve, PUT /feed/:id/match,
   * POST /payments/receive {bankFeedItemId} and a bill payment for a bank line answer 409 FEED_ITEM_POSSIBLE_DUPLICATE {id,
   * possibleDuplicateOf} for a row still flagged as a possible duplicate (bulk approve/categorize list it in failures[]); POST
   * /feed/:id/duplicate keep clears the flag, as for transfer and deposit. POST /feed/:id/transfer {toAccountId} answers 409
   * FEED_ITEM_HAS_MATCH {id, candidates: [{transactionId, journalLineId, txnType, txnDate}]} when the line matches an entry already
   * in the books, unless force: true. Import batch rows carry existingReplaceable (Replace would update the item) and, on commit,
   * replaceRefused not_waiting | staged with replaced false.
   */
  'feed-guards-v1',
  /**
   * Exact reports (U-14, U-205, ClientLedger P28 PR-A). ?exact=1 on the /reports catalog routes (profit-loss incl. compare=, balance-sheet
   * incl. compare=, trial-balance, general-ledger, account-activity-summary, transaction-list, journal-entry-report, invoice-list,
   * customer-balance-summary|detail, vendor-balance-summary, ap-aging-summary|detail, unpaid-bills, bill-payment-history, vendor-statement,
   * transaction-list-by-vendor, ap-1099-prep, vendor-1099-summary, sales-by-customer, sales-by-item, expense-by-vendor, expense-by-category,
   * revenue-by-category, deposit-detail, check-register, bank-balances): every money field x gains xExact (unrounded decimal string, same
   * sign; 4 places from the journal; a cash-basis allocation share in whole cents since U-209), totals are Decimal sums of the rows, dates are
   * YYYY-MM-DD, and meta {exact, basis, cashBasisRules, from, to | asOf, reportSchemaVersion} is added. Standard P&L / Balance Sheet / Trial
   * Balance account rows carry parentAccountId, depth and rollupExact on parents (comparative columns do not); GL lines and accrual
   * transaction-list rows carry lineId; GL takes limit and returns rowCount and truncated; comparative rows carry valuesExact (% at 1 place).
   * GET /reports/vendor-1099-summary?year=&exact=1 -> {rows [{contactId, name, tinLast4, boxes {box: exact}, totalExact, meetsThreshold}],
   * totalsExact} from the 1099 account-to-box mapping. 400 INVALID_PARAM / INVALID_DATE_RANGE with details.param. Without exact=1 the
   * response shapes are unchanged (their number totals are now summed in Decimal); an exact value other than 1/0/true/false is 400.
   */
  'reports-exact-v1',
  /**
   * Saved report definitions (U-118, ClientLedger P28 PR-F; ADD-03 Q-310 / Q-312; migration 0274). GET/POST
   * /report-builder/definitions (?groupId=<id>|none, ?kind=), GET/PUT/DELETE /report-builder/definitions/:id, GET/POST
   * /report-builder/definition-groups, PUT/DELETE /report-builder/definition-groups/:id (a deleted group's reports move to no
   * group, each with a new version). Definition {schemaVersion: 1, kind: 'standard', reportKey /^[a-z0-9_]{1,64}$/, options};
   * ids only at options.filters.{accountIds,contactIds,tagIds,itemIds}, options.tagSplit.tagGroupId, options.columnTagGroupId, options.budgetId, and they
   * must be in the company. Row {id, groupId, name, kind, definition, version, createdBy, createdByName, canEdit, updatedAt};
   * group {id, name, sort, version, definitionCount, updatedAt}. Needs report access (reports read); only the author, an owner or
   * a super admin changes or deletes a saved report (403 NOT_AUTHOR). POST/PUT take Idempotency-Key; PUT body and DELETE
   * ?version= carry the version read (409 STALE_VERSION details.current). 409 NAME_TAKEN (unique per company, case-insensitive,
   * live rows), 400 DEFINITION_INVALID details.path, 413 DEFINITION_TOO_LARGE (64 KB). Soft delete; audited; carried by backups
   * and tenant archives with ids remapped.
   */
  'report-defs-v1',
  /**
   * Report columns and tag split (U-201, ClientLedger P28 PR-B). With exact=1 on /reports/profit-loss and /reports/balance-sheet:
   * period_ranges=YYYY-MM-DD..YYYY-MM-DD,… (at most 36, in date order, not overlapping; 4-4-5 or custom; Balance Sheet as of each end),
   * ytd=1[&fiscal_year_start=] (P&L), prior=period|year[&prior_ranges= one per period, e.g. the previous 4-4-5 periods; else the same
   * number of days just before] ($ change = current - prior, % change = change / |prior|), compare=by_contact
   * (P&L: the 36 most active clients by name, an engine-summed All others, No client, Total; client = the line's contact, else its
   * transaction's), compare=by_tag&tag_group_id= (P&L: each group tag with activity, No tag in group, Total), pct_of_income=1 (P&L),
   * tag_id=untagged (on the Balance Sheet refused since report-fixes-v2), tag_split=1&tag_group_id= (rows per account: rowKind account = lines without a tag from the group, tag per group
   * tag with activity, account_total = untagged + tags; section totals unchanged; also on /reports/trial-balance and
   * /reports/general-ledger accounts[].tagSplit). Column layout: {layout: 'columns', columns [{key, caption, kind, valueType, from, to,
   * asOf?, contactId?, tagId?, baseKey?, drill}], sections of rows {rowKind, accountId, parentAccountId, depth, tagId?, valuesExact[],
   * rollupValuesExact?, pctOfIncomeExact?, drill}, totalsExact {section: values[]}, drillTarget {path, amount, params}}. Percents are
   * 1 place, half away from zero, null on a zero base. All values exact and Decimal-summed. Errors 400 INVALID_PARAM / INVALID_DATE_RANGE
   * (details.param), 404 unknown tag group; a new option without exact=1 (or with format=) is 400.
   */
  'reports-columns-v1',
  /**
   * Drill targets (U-202, ClientLedger P28 PR-B). With exact=1, /reports/general-ledger and /reports/transaction-list filter per line by
   * contact_id (ids | none | others&exclude_contact_ids=), account_ids (at most 500; POST the same parameters as a JSON body for long
   * lists), tag_id (ids | untagged), tag_scope=untagged_in_group&tag_group_id=, amount_min / amount_max (|debit - credit|, decimal
   * strings), cleared=cleared|uncleared|reconciled, txn_types, adjusting; balances and lines alike, so a report cell's drill (its row
   * drill + its column drill + drillTarget.params) sums exactly to the cell (GL netChangeExact for P&L, endingBalanceExact for Balance
   * Sheet and Trial Balance). GL accounts gain netChangeExact, lines sourceLineId and contactId; transaction-list rows accountId and
   * contactId, and cash-basis rows carry the journal line id of a line passed through. group_by=transaction on the GL is the Journal.
   * Sales by Client / by Item take adjusting and return grandTotalExact.
   */
  'reports-drill-v1',
  /**
   * A/P aging true as of a date (U-121 A/P half, ClientLedger P28 PR-D; the twin of ar-aging-exact-v1). With exact=1,
   * /reports/ap-aging-summary|detail?as_of_date= and /reports/unpaid-bills?as_of_date= (default today) are built from the A/P ledger
   * (services/ap-open-items.ts): a bill is open by the bill payments, early-payment discounts and vendor credits applied by payments
   * dated on or before the date (an application is dated by its payment; a voided payment never counts), a vendor credit by the
   * refund deposits dated on or before it. Aging: the #33 shape plus open vendor credits and unapplied payments (negative rows,
   * details[].kind bill | credit | charge | other, txn_type) and a "(no vendor)" row (contact_id null), so totalsExact.total is the
   * A/P balance on the date; buckets current, 1-30, 31-60, 61-90, over 90 days past due (Q-105); every value exact and Decimal-summed.
   * Unpaid Bills: data[] adds discount_amountExact, contact_id, days_overdue; amounts and bill_status (unpaid | partial) as of the
   * date; overdue_only means due before the as-of date. Without exact=1 the legacy responses are unchanged (today's balances).
   */
  'ap-aging-exact-v1',
  /**
   * As-of open balances (U-121, ClientLedger P28 PR-D; Q-307). With exact=1 and as_of_date (default today):
   * /reports/customer-balance-summary|detail (from the A/R open items) and /reports/vendor-balance-summary|detail (A/P; detail is
   * new and exact only) return each contact's open documents less open credits on the date: data[] {id (null = no contact),
   * display_name, balanceExact}, Detail adds items[] {txnId, txnType, kind, number, date, dueDate, amountExact, openExact,
   * runningBalanceExact}; totalsExact.balance is the A/R or A/P balance on the date (it equals the aging total). The exact Vendor
   * Balance Summary was total_spent (reports-exact-v1); it is now the open balance. /reports/invoice-list?open=1&as_of_date= is Open
   * Invoices: the invoices still open on the date, amount_paidExact = settled by then, balance_dueExact = open then (status does
   * not go with open=1). as_of_date and open without exact=1 are 400 INVALID_PARAM; the legacy responses are unchanged.
   */
  'open-balances-asof-v1',
  /**
   * Exact budgets and Budget vs. Actual (U-203, ClientLedger P28 PR-C; Q-P28c, Q-P28n; migration 0275). /budgets is company-scoped
   * (the company's budgets plus those saved before budgets had a company; new budgets take the request's company). budgets.version:
   * PUT /budgets/:id, PUT /budgets/:id/lines, POST fill-from-actuals, copy-from/:sourceId and adjust-by-percent take body version
   * (409 STALE_VERSION details.current; absent = last write wins) and bump it; they and POST /budgets take Idempotency-Key. PUT lines is
   * validated: P&L accounts of the company, cells at most 2 decimal places by value, periods month1..month12, each account once (400
   * BUDGET_LINE_INVALID details.index/field). Fill from actuals and adjust % compute in Decimal and round each cell to the cent, half away
   * from zero. GET /budgets/:id/lines and the write responses add lines[].periodsExact[12], totalExact, version and totalsExact per
   * section and net income. GET /budgets/:id/vs-actual?exact=1&period_ranges=&first_period=&basis=&adjusting=[&tag_split=1&tag_group_id=]:
   * range i = budget period first_period + i taken whole (default the 12 calendar months of the budget year); actuals are the P&L lines
   * of the company and basis matched by account id; rows = every P&L account with a budget or activity (tree fields, rollupCells);
   * cells[] per column {actualExact, budgetExact, overExact = actual - budget, pctOfBudgetExact = actual / budget x 100 at 1 place, null
   * on a zero budget}; section totals, grossProfit, netIncome; tag split rows as reports-columns-v1 with the budget on account_total
   * only; drillTarget to the GL (netChangeExact). Without exact=1 the response is unchanged.
   */
  'budgets-exact-v1',
  /**
   * Closing Date Exceptions (U-204, ClientLedger P28 PR-E; Q-P28c, Q-P28q). GET /reports/closing-date-exceptions?start_date&end_date
   * &limit (reports and audit_log read; dates filter the day of the change) → {data[], total, truncated, closingDate, timeline[] {at,
   * closingDate}, meta}: every create/update/void/delete of a company transaction whose date before or after the change was on or before
   * the closing date in effect at that moment (timeline = closing_date and company lockDate audit rows plus the current setting), and
   * every closing_date_override row; nothing before the first closing date. Rows oldest first {auditId, at, userId, userName, action,
   * transactionId, txnType, txnNumber, txnDateBefore, txnDateAfter, closingDate, method (password|confirmed|null), amountBeforeExact,
   * amountAfterExact}. The ledger's create audit row now carries txnDate. Read-only; no migration. Since
   * sensitive-accounts-grant-v1, txnNumber is a check's check number when it has one (U-209 precedence), else the
   * document number; a deleted transaction's comes from its last before-image.
   */
  'closing-exceptions-v1',
  /**
   * Report fixes (U-209, ClientLedger P28 QA). Cash basis: every pro-rated line of a partly settled document (bill or invoice
   * payments, credit memo applications, refunds of a memo or vendor credit) is whole cents (a document or settlement stored with
   * sub-cent places keeps them on one line so the settlement still balances); the lines of one settlement foot to it
   * (largest non-tax line takes the rounding), a fully settled document gives each line back, Sales Tax Payable moves as the cash sales
   * tax report rounds it, and P&L cells, totals and their drills all read the same cents. General Ledger, expense/revenue detail,
   * Transaction List (both bases) rows carry a check's check number as txnNumber / txn_number (else the document number). GET
   * /reports/vendor-1099-summary?exact=1 lists only vendors the 1099 Center files for (is1099Eligible and not excluded on their 1099
   * profile; is1099Eligible is always true); GET /reports/ap-1099-prep rows add reportable_total, reportable_meets_threshold (and
   * reportable_totalExact, totalReportableExact with exact=1) from the same buckets; total_paid is unchanged. Closing Date Exceptions:
   * a transaction with no total (journal entry) shows its debit total as amountBeforeExact / amountAfterExact. No migration.
   */
  'report-fixes-v1',
  /**
   * Audit trail filters (U-204, ClientLedger P28 PR-E). GET /audit-log (and /audit-log/export) take user_id and entity_id (uuids, else
   * 400 VALIDATION_ERROR) and company ("current" = the request's company, or a company id checked as X-Company-Id; 403 otherwise): rows
   * of that company (company_id, the transaction's or company's own id, or the images' companyId) plus rows of no company. List rows add
   * userName (display name, else email; null for system rows). Default responses are unchanged.
   */
  'audit-filters-v1',
  /**
   * Report email (U-207, ClientLedger P28 PR-E). POST /reports/email {to[], cc?[], bcc?[], subject, body, filename (.pdf|.xlsx|.csv),
   * fileBase64 | pdfBase64, reportKey?} (reports read; Idempotency-Key) → {sent: true, filename, recipientCount}: the client-made file
   * (at most 10 MB decoded, 400 ATTACHMENT_TOO_LARGE; contents must match the type, 400 VALIDATION_ERROR) through the company mail
   * server as U-127 invoice email: 400 SMTP_NOT_CONFIGURED, 400 SMTP_SEND_FAILED {reason}, 503 OFFLINE_UNAVAILABLE; a bad address
   * is 400 INVALID_RECIPIENT {field, index}. One audit row create/report_email {filename, contentType, bytes, recipients, reportKey,
   * companyId}. The body may be up to 15 MB (as the invoice email route).
   */
  'reports-email-v1',
  /**
   * Ask a question (U-206, ClientLedger P28 PR-G; Q-73, Q-P28g). POST /reports/ask {question, reports: [{key, title, description?,
   * params: (range | as_of | basis | accounts | contacts | tags)[], columns?, extras?}], datePresets[], today?}. The company's AI
   * provider (the chat function, Ollama included) maps the question to ONE sent report with its options; the client runs the report.
   * The model sees the question, the catalog, today and names (active accounts, active tags, contacts the question names), never an
   * amount. Response {reportKey, dates: {preset} | {from, to} | {asOf} | null, basis, columns, extras[], filters: {accountIds,
   * contactIds, tagIds} (resolved by the engine from names), unresolved: [{kind, text}] (question text only, no digits), reader, provider,
   * model}. No amount filter. 403 AI_CONSENT_REQUIRED {reason} (needs the report_summary task; no provider call), 422 ASK_UNMAPPED
   * {field, reason}, 503 AI_UNAVAILABLE {provider, reason}.
   */
  'reports-ask-v1',
  /**
   * 1099 amounts are cash paid in the year (U-212, ClientLedger P28; Q-P28aj). The 1099 Summary by box (GET
   * /reports/vendor-1099-summary?exact=1), 1099 Preparation's reportable_total / reportable_totalExact / reportable_meets_threshold
   * and the 1099 Center's per-box totals and filing count the same payments as 1099 Preparation's total_paid: bill payments, expenses
   * (Write Checks included) and checks, each at its own date. A bill no longer counts at its bill date: each bill payment counts at the
   * payment's date as the bill's mapped lines scaled by the cash it put on the bill / the bill's total (whole cents; a bill paid in
   * full in cash gives each box back exactly; a vendor credit applied or an early-payment discount taken is not cash and is left out).
   * An unpaid bill is not on a 1099; a bill paid in a later year counts in that year. total_paid also counts 'check' transactions.
   * Thresholds depend on the year paid (One Big Beautiful Bill Act): NEC-1, MISC-1, MISC-3 and MISC-6 report from $600.00 through
   * 2025 and $2,000.00 from 2026 (a table keyed by year for later indexed amounts); MISC-2 royalties $10, MISC-10 attorney proceeds
   * $600. Applied to the Summary's meetsThreshold and boxCatalog thresholdExact, ap-1099-prep over_threshold and
   * reportable_meets_threshold, and the 1099 Center's tiles, statuses, threshold scan and filing. Response shapes are unchanged.
   * No migration.
   */
  'report-1099-paid-v1',
  /**
   * Report fixes 2 (U-213, ClientLedger PR-6 review; also U-210, U-211). Trial Balance: the computed Retained Earnings (Prior Years) row
   * is on the report's basis (it was accrual on a cash TB, which then didn't balance after an invoice or bill open at a year end), tag
   * split too; exact responses add fiscalYearStart. Exact Balance Sheet (standard layout): computed equity rows calculated: true; the
   * Retained Earnings account, when prior years' income is folded in, includesPriorYearsIncome: true and priorYearsIncomeExact; top-level
   * fiscalYearStart and calculatedEquityExact (the part of totalEquityExact no ledger line holds); column-layout as-of/prior columns add
   * fiscalYearStart. fiscal_year_start=YYYY-MM-DD[,…] (ascending, ≤ 50; each date uses the latest start on or before it, ≤ 371 days;
   * else 400 INVALID_PARAM) on exact /balance-sheet, /trial-balance (and its tag split) and /general-ledger: the income split / reset
   * date for retail 52-53 week years; the TB drillTarget carries it. Exact /balance-sheet and /trial-balance refuse tag_id with 400
   * TAG_FILTER_NOT_AVAILABLE (use tag_split); the cash TB's tag filter (legacy route) is per transaction, as the accrual one. Cash
   * exact Balance Sheet / Trial Balance meta.cashArApResidue {accountsReceivableExact, accountsPayableExact, accountIds, txnTypes} | null:
   * what A/R and A/P keep from entries other than payments. GET /reports/ap-1099-prep?exact=1: tax_id and tinLast4 are the tax id's
   * last four digits (legacy response unchanged). A recurring check copied by the legacy template path is a check (isCheck,
   * printStatus, a new number unless queued). Budget copy (POST /budgets/:id/copy-from/:sourceId) replaces all of the target's lines.
   * No migration.
   */
  'report-fixes-v2',
  /**
   * Report Builder definitions (U-118 / U-119, ClientLedger A07 PR-A; migration 0276). Saved reports (report-defs-v1) take kind
   * 'builder': a Report Builder schema v1 definition (@kis-books/shared report-builder: schemas.ts, fields.ts, starters.ts; the
   * shared fixtures under packages/shared/src/report-builder/fixtures). Strict (unknown keys refused; any new field is schema v2),
   * at most 256 KB as JSON (413 DEFINITION_TOO_LARGE {limit}), 200 nodes at any depth, groups nested at most 8 deep, 500 ids or
   * values per filter list; entity ids only at nodes.**.filters.N.ids (typed by the filter's field) and nodes.**.groupBy.N.tagGroupId,
   * a uuid anywhere else refused. 400 DEFINITION_INVALID {path, code}: SCHEMA, TOO_MANY_NODES, TOO_DEEP, DUPLICATE_ID, UUID_IN_TEXT,
   * NOT_IN_SOURCE, FILTER_OP, FORMULA_FORWARD_REF, FORMULA_UNITS, PERCENT_BASE, EARNINGS_FILTER, BUCKETS_PERIODS, RUNNING_BALANCE,
   * MIXED_POLARITY, NOT_IN_COMPANY (an id not of this company). Text is stored as sent (captions may not start or end with a
   * space); lengths count UTF-16 units. Transaction type values name a check (an expense with is_check) `check`. ?kind=builder filters the list. Standard definitions are unchanged (64 KB,
   * 1000 ids, {path}). Tenant archives remap builder ids as standard ones; an engine older than 0276 can't import builder rows.
   */
  'report-defs-builder-v1',
  /**
   * Report foundations (U-119, ClientLedger A07 PR-B; migration 0277). Output changes for MyBooks Online: Sales by Client and
   * Sales by Item use one sales rule (Q-A07b): income lines of sale documents at their natural net (a discount line reduces sales,
   * a credit memo counts negative), the line's client, else the document's, daily sales included, accrual leaves cash-only entries
   * out; cash basis keeps the rule-3 types and leaves Unapplied receipts out (a bounce's own income credits now count, so a bounced
   * payment still nets to 0). A/R Aging Summary (Q-A07c): bucketsExact are the exact sums of each item's open (were the cent
   * sums), customers[] add bucketsExact / totalExact; cent fields unchanged. The ledger stamp (GET /ledger-version) also moves when
   * a payment, credit memo, bill payment or vendor credit application is added, changed or removed (migration 0277). No change
   * to other responses: the Balance Sheet, its columns and the Trial Balance share one equity-earnings computation; cash-basis
   * lines carry a vkey (internal).
   */
  'report-foundations-v1',
  /**
   * Report Builder runs (U-119, ClientLedger A07 PR-C). POST /report-builder/run {definition | definitionId + version, dates
   * ({from,to} | {asOf}), periodRanges? (≤ 36), compareRanges? (one array per compare entry, parallel to periodRanges),
   * fiscalYearStarts[], basis?, adjusting?, open[] (≤ 1,000 paths), collapsed[] (≤ 1,000, exceptions under defaultExpanded
   * sections), expandAll?, purpose: screen | export} -> {columns, rows, meta {basis, dates, notes, truncated, hiddenNotice,
   * denied}, fingerprint, stamp}: one READ ONLY REPEATABLE READ snapshot, 30 s (503 REPORT_TIMEOUT), group-by lines ≤ 100,000
   * (422 REPORT_TOO_LARGE), detail rows 5,000 per run (100,000 for export) with more rows and cursors; denied sections per role
   * (rights from the transaction types a section admits); a client that goes away cancels the query. POST /run/detail {…, nodeId,
   * path, range?, cursor?, fingerprint, stamp} -> {rows ≤ 500, cursor, subtotal}; 409 RUN_CHANGED {reason: params | books}.
   * GET /report-builder/fields: the field catalogue. Exact strings, percents 1 place.
   */
  'report-builder-v1',
  /**
   * Report Builder starters (U-119, ClientLedger A07 PR-D). GET /report-builder/starters -> {starters: [{key, title, tiesTo,
   * definition}]}: 20 builder definitions (P&L, by month, with % of income, Balance Sheet, Trial Balance, Transaction Detail by
   * Account, Revenue / Expenses by Category, A/R and A/P Aging Summary and Detail, Open Invoices, Unpaid Bills, Customer / Vendor
   * Balance Summary, Sales by Client, Sales by Item, Check Register, Bank Account Balances). The tie-out suite proves each
   * summary starter equals its standard report to the cent on both bases. No migration (the 1M-line run stays within 30 s
   * without new indexes).
   */
  'report-builder-starters-v1',
  /**
   * Report Builder drills (U-119e, ClientLedger A07 PR-E). POST /report-builder/run/detail takes every drill path of a run:
   * a group-by line at any level, a section's Total ["n:<id>"] (every line of the section plus its earnings lines) and an
   * earnings row ["n:<id>", "earnings:prior|current"]; range? ({from|null, to}) picks one column (rows and subtotal of
   * that column only; a range of no column is 400 INVALID_PARAM). Earnings drills of a tag-filtered section carry tagIds;
   * open-item detail rows in /run carry their line's path; the Trial Balance's prior-years row has path earnings:prior;
   * aging columns refuse periodRanges/compareRanges (400 INVALID_PARAM). No migration.
   */
  'report-builder-drill-v1',
  /**
   * Report Builder starters, second edition (U-119f, ClientLedger A07 PR-F). Same 20 keys; definitions changed: every
   * starter has detail fields (its drill shows date, type, number, name, memo and, for line drills, description and account;
   * open-item starters their document fields), so a summary run sends field columns whose cells are all null. Transaction
   * Detail by Account is one natural-sign section per account type (node ids assets ... other_expenses, was one debit-sign
   * "ledger" section) and drops the `amount` field; Open Invoices / Unpaid Bills filter txn_type invoice / bill (they tie
   * row by row to /reports/invoice-list?open=1 and /reports/unpaid-bills). /run: a range section with a running balance
   * (innermost group-by account) also lists accounts with an opening balance and no activity (a zero line, its detail
   * the opening row), as the standard General Ledger does. No migration.
   */
  'report-builder-starters-v2',
  /**
   * Net summary totals in the "<Group> by Account" reports (U-216, ClientLedger A08 Q-A08h). GET
   * /reports/revenue-by-category, /assets-by-account, /liabilities-by-account and /equity-by-account (and ?exact=1
   * revenue-by-category): summary data[].total / totalExact is the account's natural net for the period (normal side minus
   * the other side; equals the detail subtotal), was the normal side only. A credit memo's or refund's debit to an income
   * account now reduces Revenue by Category, which ties to the P&L income sections per account on both bases; accounts that
   * net to zero are left out (as in Expenses by Category); a net can be negative. Detail mode unchanged. No migration.
   * Since reports-by-account-balance-v1 (U-219) the assets / liabilities / equity summaries total the balance at end_date.
   */
  'reports-revenue-net-v1',
  /**
   * Report Builder preview (U-217, ClientLedger A08). POST /report-builder/run takes purpose: 'preview': the same run as
   * purpose screen (same snapshot, walk, detail query and order) with at most 50 detail rows per line (a running-balance line's opening row comes first and is not counted); a line with more
   * ends in the usual `more` row whose cursor pages /run/detail, so preview rows equal the full run's rows up to the cut.
   * meta.truncated is true when a line was cut; meta.preview = {detailRowsPerLine: 50} on preview runs only. The 5,000
   * detail rows per run cap still applies. fingerprint ignores purpose (a preview's cursors page the same run). No migration.
   */
  'report-builder-preview-v1',
  /**
   * Report Builder formulas in the normal sign (U-218, ClientLedger A09, Q-A08ai). POST /report-builder/run: a section's
   * polarity ("Show as positive") signs only the cells of its own rows (lines, earnings, Total, and their $ / % change
   * and % of, computed from those shown amounts) and a group's shown subtotal. Formulas add their terms in each section's
   * normal sign (as if its polarity were natural: gl lines by their account's normal side, so a mixed section nets each
   * account on its own side; other sources their default sign; Balance Sheet earnings credit - debit), so a formula row's
   * amounts, $ / % change and % of never change with a polarity; a percentOf node's base is that node's normal-sign total.
   * Output change: a saved report whose formula compensated for a flipped section with its term signs now gives a
   * different result. Starters (no polarity set) are unchanged. /run/detail unchanged. No migration.
   */
  'report-builder-formula-sign-v1',
  /**
   * Ending balances in the balance-sheet "<Group> by Account" summaries (U-219, ClientLedger A09 Q-A09b). GET
   * /reports/assets-by-account, /liabilities-by-account and /equity-by-account: summary data[].total is each account's
   * natural balance at end_date (all activity through it, on the report's basis; start_date no longer bounds it), equal to
   * the Balance Sheet's balance of the account and to the detail group's endingBalance (= beginningBalance + subtotal);
   * accounts with a balance and no activity in the range are listed, zero-balance accounts are left out. Was the range's
   * net change (U-216). Equity by Account shows posted balances only: the Balance Sheet's computed earnings (prior years'
   * income folded into a designated Retained Earnings account or its own row, and current-year net income) are not in it.
   * Revenue by Category is unchanged (the range's net). Detail mode unchanged. No migration.
   */
  'reports-by-account-balance-v1',
  /**
   * Saved report transfer (U-220, ClientLedger A09 `.clreport`). POST /report-builder/definitions/export {ids | groupId}:
   * id-free definitions (ids at id paths become "$ref:N", references[N] describe them; missing rows {kind, missing}), one
   * download audit row per report. POST /report-builder/definitions/import/preview {reports, choices?}: matches the
   * references in this company (account number then name, contact name+type, item name, tag name+group, tag group name,
   * budget name+year), candidates for none or several, choices pick or leave out (drop rules; a budget can't be left out),
   * the save check on the result (ready / problem), groupId and nameTaken; writes nothing; a newer schemaVersion is 400
   * DEFINITION_INVALID code SCHEMA_NEWER. POST and PUT /definitions take origin: 'import' (audit after.origin). No migration.
   */
  'report-defs-transfer-v1',
  /**
   * AI draft of a Report Builder definition (U-120, ClientLedger A10; ADD-03 Q-315). POST /report-builder/draft {description
   * (≤ 1,000 chars), datePresets?[]} -> {definition (schema v1, engine-made node ids row_a…), savable, unresolved: [{ref "$ref:N",
   * kind, name|null, reason not_found|ambiguous, sites [{nodeId, path}], candidates [{id, label}]}], notes [{code, message}], reader,
   * provider, model}. Nothing is saved. The model (the chat function, Ollama included) sees the description, the field catalogue and
   * names (never an amount) and returns a closed shape that names things; the engine resolves names to ids (model ids refused) and
   * leaves "$ref:N" at the id paths of an unresolved name, which a save refuses until the client replaces it. No amount filter:
   * an amount condition (description or model) is left out and noted (amount_filter_left_out, nodeId when known), never drafted
   * or echoed; every description number (digits, words) is masked before the prompt and noted; no model digit except aging
   * bucket keys, no digit or number word in kept text unless it is exactly a books name of this company (U-224, Q-A10j).
   * One-shot (description only). One audit row for every send (create report_builder_draft: companyId, provider, model,
   * reader, outcome drafted with counts, refused with the reason code, or failed (provider_error | offline) after a sent call
   * failed (U-224, Q-A10k); never the description, prompt or definition). Reports read
   * access. 403 AI_CONSENT_REQUIRED (report_summary task; no provider call), 422 DRAFT_UNMAPPED {field, reason}, 503
   * AI_UNAVAILABLE {provider, reason}. No migration.
   */
  'report-builder-ai-v1',
  /**
   * Report Builder figures tie to their drills (U-225, ClientLedger PR-A2 checkpoint). POST /report-builder/run and
   * /run/detail: (1) a balance (measure balance or tb_net) in a range report drills to an opening row first (kind opening,
   * caption "Balance before <first date>", first page only) whose amount cells hold each selected column's balance before
   * the drill's first date (debit / credit by side for tb_net; the Total cell: the last column's), then the activity rows, so
   * opening + rows = the line in every column; /run's own detail rows under such a line start with the same row. (2) The
   * multi-period Total column of a range report adds flows only: a report whose sections are all balances (balance, tb_net,
   * open items) has no Total column (as the Trial Balance); in a report that mixes them a balance's Total cell (and a
   * group's / formula's share of it) is its last period's value. (3) Trial Balance (tb_net) debit / credit are decided
   * per account, as the standard Trial Balance: each account's side is its whole net for the section's scope (dates,
   * basis, filters; a tag filter decides on the filtered net; zero or more is debit), and every line, group subtotal and
   * the section Total show their facts in their accounts' columns (plus the earnings row on its side), from the facts,
   * whatever is expanded or exported. So the Total = the standard Trial Balance for every group-by (none, account,
   * account type, tag, contact, any order), an account line shows its TB figure on one side, a line above the account
   * (account type, tag then account) shows its accounts' debit and credit sums, and a slice of an account (account then
   * tag or contact) shows its part in the account's column: NEGATIVE there when the slice goes against the account's
   * side (Savings 900.00 debit = 1,000.00 and -100.00, both in debit), never positive in the other column; slices sum to
   * their account. (Was: split per innermost line, so slices showed both sides and account-type lines or no group-by
   * netted accounts together.) A /run/detail subtotal of a tb_net row shows the same cells; its detail rows keep each
   * line on its own side, so rows' debit - credit = the row's debit - credit. (4) A /run/detail subtotal shows only the
   * columns its rows fill: without range, compare columns and their $ / % change are null; an open-item drill without
   * range fills its last column only; with range, a flow's Total cell holds that column's share (not the run's Total).
   * No migration.
   */
  'report-builder-ties-v1',
  /**
   * Saved-report references follow list maintenance (U-226, ClientLedger PR-A2, Q-PRA2b–e). (1) Merges: POST
   * /contacts/merge and /tags/merge rewrite the merged-away id to the kept one in every live saved report of the tenant
   * (builder: nodes.**.filters.N.ids; standard: options.filters.contactIds / tagIds), in the merge's transaction, for every
   * company that can see the kept row (else left as is and counted as skipped); a list holding the kept id twice holds it
   * once; each changed report gets version + 1, updatedAt and updatedBy (an editor on the old version gets 409
   * STALE_VERSION). The merge's audit row counts them: after.moved.reportDefinitions (and reportDefinitionsSkipped when
   * any); each rewritten report also gets its own audit row in the merge's transaction (action update, entity
   * report_definition, the merging user; before / after {kind, reportKey, groupId, version}, after adding reason
   * "merged", mergedKind contact | tag, mergedFrom, mergedInto; never the definition body). POST /accounts/merge does the same for accounts since account-merge-v1; items (no merge) are unchanged. (2) Missing references: GET
   * /report-builder/definitions and /definitions/:id rows add `missing: [{path, nodeId|null, field, kind: account |
   * contact | item | tag | tagGroup | budget, ids, reason: deleted | merged, mergedInto?: {id, label}}]`: deleted, ids no
   * longer rows of this tenant visible to the company (a deleted tag, tag group or budget); merged, a contact or tag
   * merged into another before this capability (an inactive contact or a deleted tag whose merge audit row names
   * after.merged_into), mergedInto the live survivor (through later merges, ≤ 5) when the company sees it. Deactivated
   * rows that were not merged still work and are not missing. POST /report-builder/run (every purpose) and /run/detail
   * of a saved builder report (definitionId) holding one are 422 REPORT_REFERENCE_MISSING {details: the first entry,
   * missing: [all]}; an inline definition keeps 400 DEFINITION_INVALID {path, code: NOT_IN_COMPANY} at the first missing
   * path and adds missing: [all] (message: deleted or not available in this company). (3) Report-file import (POST
   * /definitions/import/preview): an account matches by number only when its name also matches (case and spacing
   * aside); otherwise unresolved with candidates (the account with that number, then the accounts of that name); with no
   * number, by name, case and spacing aside. (4) POST /report-builder/draft: the audit row's after adds
   * sentTo: [{provider, model, reader, outcome}] (every provider the names were sent to; the one that answered has the
   * row's outcome, the others failed) and reader is cloud if any of them is not local (response too); contacts are chosen
   * from the description's words with every word that held a number dropped whole (digits and number words; "30-day",
   * "Net-30": no "day" or "net"; also /reports/ask), so a number never chooses names, and never a word the description
   * did not hold as typed. A tenant archive exported without its audit log (includeAudit off) loses the `merged` hint:
   * a contact merged before this capability then reads as plainly inactive. No migration.
   */
  'report-refs-v1',
  /**
   * Sensitive accounts (U-33, ClientLedger P29; migration 0278 accounts.is_sensitive). PUT /accounts/:id/sensitive
   * {isSensitive} marks or unmarks one: owner or super admin only (403 OWNER_REQUIRED), idempotent, one audit row
   * (entity account, action update, before/after {isSensitive}) per change; a bank or credit card account or a built-in
   * account (A/R, A/P, undeposited funds, payments clearing, retained earnings, opening balances, sales tax payable,
   * customer deposits, unapplied receipts, inventory asset, suspense) is 422 SENSITIVE_NOT_ALLOWED. Accounts carry
   * isSensitive; PUT /accounts/:id and /bulk ignore it. New right `sensitive_accounts` (none | view, group Manage,
   * elevated): owner, accountant and super admin hold it; readonly, unknown roles and a bookkeeper with no permission
   * row do not; a template or override can grant it. For a viewer without it, a marked account and all its
   * sub-accounts are hidden: left out of /accounts lists, export, pickers, merge and bulk edit; an id of one in a URL
   * path is 404. A transaction with any line on one (id in a URL path or query) is 403 SENSITIVE_ACCOUNT ("This
   * transaction uses an account hidden for your role") to open, edit, void, delete or bulk edit, before the
   * closed-period 423; posting a line to one is 403 SENSITIVE_ACCOUNT; GET /transactions leaves such transactions out.
   * Registers of visible accounts keep the row's amount, payee, memo and running balance, with the other-account
   * caption null and `hiddenSplit: true` (absent otherwise; not editable). Reports: P&L (every variant), Balance Sheet,
   * Trial Balance, General Ledger (GET, POST) and Transaction List (GET, POST) leave hidden lines out at the account
   * join; every total and derived row (net income, earnings, retained earnings) follows, so the Balance Sheet and
   * Trial Balance do not balance for that viewer and the gap is the hidden accounts' net (Q-P29a). Their responses
   * carry `hiddenNotice: true` (PDF/CSV add "Some amounts are hidden for your role, so totals may not balance.") when
   * the viewer has hidden accounts, and no key otherwise. Refusal rule: while the viewer has hidden accounts, every
   * other route under /reports, /report-builder, /dashboard, /budgets, /export, /chat and /ai is 403 SENSITIVE_HIDDEN
   * ("This needs access to sensitive accounts") until converted. Audit log rows about a hidden account or a transaction
   * touching one keep their place with before_data/after_data null and `redacted: true`. Nothing changes until an
   * account is marked. Accepted limits: a bank register shows a paycheck's amount and payee; document totals on
   * control accounts stay visible; a duplicate account number is 409.
   */
  'sensitive-accounts-v1',
  /**
   * Sensitive accounts in the Report Builder, report files, the AI draft and Ask (U-33 part 2, ClientLedger P29; no
   * migration). For a viewer with hidden accounts (sensitive-accounts-v1), these routes leave them out instead of
   * refusing: POST /report-builder/run and /run/detail drop hidden lines at the outer accounts join on both bases
   * (rows, group subtotals, section totals, formulas, percent bases, earnings and opening rows, Trial Balance tag
   * mode's prior years' figure), so every total follows the sensitive-accounts-v1 rule (a section over all accounts
   * shows the hidden net as its gap; Q-P29a); meta.hiddenNotice is true when the viewer has hidden accounts, null
   * otherwise; a hidden account gets no name and gives no MIXED_POLARITY hint; a /run/detail path keyed on a hidden
   * account is 404. Saved reports (GET /definitions, /definitions/:id): one naming a hidden account has canEdit
   * false, hiddenRefs true and hidden [{path, nodeId, field, kind: account, ids}] (the missing-reference shape, no
   * name; both keys absent otherwise); PUT and DELETE of it are 403 SENSITIVE_DEFINITION; a run of it by
   * definitionId hides as above (Q-309). A hidden id in a definition sent (inline run, save, change) is 400
   * DEFINITION_INVALID NOT_IN_COMPANY, as an id not in the company. Report files: export names a hidden account
   * {kind: account, missing: true}; the import preview never matches it (by name or number) nor offers it as a
   * candidate, and a choice of it is 400 VALIDATION_ERROR {field: choices}, as an unknown row. AI draft and Ask:
   * hidden account names are never in the prompt, never resolved and never kept as text. Standard reports converted
   * with it (they answer instead of refusing, hidden accounts left out, hiddenNotice as sensitive-accounts-v1 where
   * the report reads accounts): A/R and A/P agings (summary, detail), unpaid bills, invoice list, customer balance
   * summary and detail, vendor balance summary, bill payment history, vendor statement, transactions by vendor
   * (documents only; a document total on its control account is the accepted limit), expense by category, sales by
   * customer, sales by item, journal entry report, account report, check register, bank balances, and every
   * dashboard panel (/dashboard/summary, snapshot, trend, cash-position, account-balances, receivables, payables,
   * action-items, budget-performance, banking-health; revenue, expenses and budget lines leave hidden accounts out).
   * Other routes under the refuse prefixes (cash flow, expense by vendor, account activity summary, budgets and
   * Budget vs. Actual, sales tax, inventory, 1099, report packs, email, exports, chat, AI, /api/v2) keep refusing
   * (403 SENSITIVE_HIDDEN) until converted. Nothing changes until an account is marked.
   */
  'sensitive-accounts-builder-v1',
  /**
   * Sensitive-account doors (U-33, ClientLedger P29 review fixes; no migration). GET /sensitive-doors (any signed-in
   * user) answers {hidesSensitive, refusePrefixes[], converted[{method, path}]}: a request is refused 403
   * SENSITIVE_HIDDEN when hidesSensitive is true, its lower-cased path lies under a refusePrefixes entry and no
   * converted entry matches its method (HEAD = GET) and path (`:x` = one segment); both lists are empty when nothing
   * is hidden from the caller. Newly served for such a viewer: GET /ai/status, /ai/consent,
   * /ai/consent/:id/disclosure, POST /ai/consent/:id/accept and /revoke, POST /ai/categorize/preview (the model is
   * offered visible accounts only), and budgets GET / POST /budgets, GET / PUT / DELETE /budgets/:id, GET and PUT
   * /budgets/:id/lines (lines and totalsExact leave hidden accounts out; a saved line on one is 403
   * SENSITIVE_ACCOUNT; lines the caller can't see are kept). Also (security review): templates, recurring schedules
   * and journal-entry layouts touching a hidden account are left out of lists and 403 SENSITIVE_ACCOUNT on every door;
   * a transaction id anywhere in a JSON body (and an upload's attach target) touching one is 403 SENSITIVE_ACCOUNT;
   * the audit `search` never matches a withheld row's images; desktop audit export is owner only (403
   * OWNER_REQUIRED); a bank, card or built-in account can't be created, moved or retyped under a sensitive account
   * (422 SENSITIVE_NOT_ALLOWED).
   */
  'sensitive-accounts-doors-v1',
  /**
   * Report areas (U-227, ClientLedger P29; no migration). Besides `reports` read, every report route needs read on
   * the area its data belongs to (services/report-areas.ts): A/R reports and customer statements `invoices`, A/P and
   * 1099 reports `bills`, bank and reconciliation reports `banking`, sales tax reports `sales_tax`, inventory reports
   * `items`, closing-date exceptions `audit_log`; the statements, ledgers, journal, account reports, expense and
   * revenue by category, tax estimate, report packs, Ask and Budget vs. Actual need the new right `financial_reports`
   * (none | view, group Reporting). A template or override that does not name `financial_reports` takes its `reports`
   * level (`inheritsFrom` on the resource catalog); an explicit level wins. POST /reports/email takes the area of
   * body reportKey (route slug or catalog key, `_` or `-`); a missing or unknown key, and any unknown /reports path,
   * needs `financial_reports`. Refused with 403 PERMISSION_DENIED. Report Builder: a `gl` section needs
   * `financial_reports` (a denied row on /run, 403 on /run/detail). Saved report definitions keep needing `reports`
   * only. Owner, accountant, readonly and a bookkeeper with no permission row are unchanged.
   */
  'report-areas-v1',
  /**
   * Desktop recovery key (U-23, ClientLedger P08/P29, Q-210, Q-P29m; migration 0279 users.recovery_key_hash). POST
   * /desktop/initialize returns the owner's key once as recoveryKey (25 letters and digits in five groups of five).
   * Only the SHA-256 of the normalised key is stored (uppercase letters and digits; spaces, hyphens and case are
   * ignored). POST /desktop/recover-password {email, recoveryKey, newPassword} (launch-token gated, no session):
   * 200 {recovered: true, recoveryKey}: sets the password, clears the lockout and the must-change flag, ends every
   * session of the user, and replaces the key with the fresh one in the reply (the used key stops working); 401
   * INVALID_CREDENTIALS for a wrong key, an unknown email or a user without a key; 429 RATE_LIMIT after 5 tries per
   * email or 20 in all per 15 minutes. Audit rows update user_password_recovery {sessionsRevoked, lockoutCleared,
   * recoveryKeyRotated} and user_password_recovery_failed {reason: wrong_key | no_key | inactive}; never the key.
   * It also turns off a password reset through the firm's page set up for the user (portal-reset-v1) and
   * their two-step sign-in (main-admin-list-v1; twoStepTurnedOff: true in the audit row when it was on).
   * POST /auth/recovery-key/rotate {password} (owner or super admin, session only; else 403 OWNER_REQUIRED):
   * {recoveryKey}, the old key stops working; audit row update user_recovery_key {rotated: true}. It asks for the
   * caller's current password since recovery-key-password-v1; before, it took no body. Desktop only: the server has
   * neither route.
   */
  'recovery-key-v1',
  /**
   * Temporary passwords (U-230, ClientLedger P29, Q-P29n; migration 0279 users.password_change_required). POST
   * /company/users/:userId/temporary-password (team_management, i.e. owner; desktop only): {temporaryPassword} (16
   * characters, 64 random bits, returned once, never stored or logged); clears the user's lockout, ends every session
   * of the user and sets passwordChangeRequired; 403 CANNOT_TARGET_SELF, USER_NOT_IN_TENANT (no access row in this
   * company), SUPER_ADMIN_TARGET (the main Admin uses the recovery key); audit row update user_temporary_password
   * {passwordChangeRequired, sessionsRevoked, lockoutCleared}. A desktop invite also sets passwordChangeRequired. Login,
   * /auth/me (user.passwordChangeRequired) and GET /company/users report it. While set, every authenticated route
   * except POST /auth/change-password and GET /auth/me answers 403 PASSWORD_CHANGE_REQUIRED (logout and refresh need no
   * session); change-password, a reset link and recovery clear it. The server never sets the flag.
   */
  'temp-password-v1',
  /**
   * U-229 (ClientLedger P29, Q-155): the closing date and its password are for the company owner or a super admin
   * only. Desktop mode only since owner-only-gates.ts: in server mode company_settings update (and the current
   * password when one is set) decides again, except for an AI connection. PUT /company/settings with a changed lockDate: anyone else gets 403
   * CLOSING_DATE_ADMIN_ONLY before any password check, and nothing is saved (an unchanged lockDate and the other
   * settings still save with company_settings update; a closingPassword sent with an unchanged date is ignored for
   * them). PUT /company/closing-password: 403 CLOSING_DATE_ADMIN_ONLY when a password is set (before currentPassword
   * is checked), 403 CLOSING_PASSWORD_OWNER_REQUIRED when none is (as before). POST /company/closing-password/reset and
   * PUT /tb/closing-date keep their owner gates (CLOSING_PASSWORD_OWNER_REQUIRED, TB_FIRM_ADMIN_REQUIRED). Refusals
   * leave audit row update closing_password_failed {context: closing_date_not_admin | change_password_not_admin} and do
   * not count toward the closing-password rate limit. Entering the password to post into the closed period is unchanged.
   */
  'closing-date-admin-v1',
  /**
   * U-215 (ClientLedger P29, Q-PR6i): a company's own 1099 reporting threshold per box (migration 0280,
   * company_1099_thresholds). GET /company/1099-thresholds?year= (company_settings view) -> {year, boxes[] {box, form,
   * boxNumber, label, amount (decimal string or null = the year table), defaultExact (year table), effectiveExact}}.
   * PUT /company/1099-thresholds?year= {thresholds: {box code: "600.00" | null}} (boxes left out keep theirs; owner or
   * super admin, else 403 OWNER_REQUIRED; 400 VALIDATION_ERROR for an unknown box or an amount that is not
   * ^\d{1,15}(\.\d{1,4})?$) -> as GET; audit row update company_1099_thresholds {box: amount | null}. Amounts are
   * stored numeric(19,4) and returned with 4 places. Used by the 1099 Summary (meetsThreshold, boxCatalog
   * thresholdExact), 1099 Preparation (reportable_meets_threshold per box; over_threshold takes the NEC-1 amount) and
   * the 1099 Center (tiles, vendor status, threshold scan and filing; the NEC-1 amount for the general threshold).
   * Which company: the report's; a consolidated report and the tenant-wide 1099 Center use the tenant's only company,
   * or the year table when the tenant has several.
   */
  '1099-thresholds-v1',
  /**
   * Grantable sensitive accounts (U-33, ClientLedger P29 owner decision 2026-11-17, Q-P29c; no migration). Changes the
   * sensitive-accounts-v1 role defaults: a bookkeeper with no permission row (legacy full access) now holds
   * `sensitive_accounts` view, as owner, accountant and super admin do. Unchanged: readonly and unknown roles never hold
   * it by default; a user with a permission row (a bookkeeper on a template, or a client user) holds it only when the
   * template or an override lists `sensitive_accounts: view` (an override wins; `full` is capped to view; a template that
   * leaves the key out resolves to none, it has no parent). Marking an account stays owner or super admin only (PUT
   * /accounts/:id/sensitive, 403 OWNER_REQUIRED). Nothing changes until an account is marked.
   */
  'sensitive-accounts-grant-v1',
  /**
   * U-250, U-242, U-243, U-246 (ClientLedger P30; no migration). Payroll import money is exact: every money cell is
   * parsed with decimal.js (`$`, commas, spaces, `(x)`, trailing `-`, bare `-` = 0); more than 2 places is row error
   * AMOUNT_PRECISION, anything else non-numeric AMOUNT_INVALID (validation messages carry {field, code, rowNumber}, no
   * cell text; Mode B generate-je answers 422 PAYROLL_AMOUNT_INVALID {rows[{rowNumber, code}]}). Since U-303 (A11) the
   * same holds for a stored JSON-number amount (rows mapped before U-250) and for the check-register / Mode B companion
   * checks file: a check amount that is not whole cents is a validation message {field:'amount', code, rowNumber}, the
   * session is 'failed', and POST check-register/post answers 422 IMPORT_AMOUNT_CENTS {rows[{rowNumber, field, code}]};
   * a preview line is never rounded (422 IMPORT_AMOUNT_CENTS {lineType}). Trailing zeros ("10.5000") are whole cents. Mapped money is stored
   * as decimal strings ("1234.50"). Sums are exact; previews gain `difference` (totalDebits − totalCredits, "0.00" when
   * balanced) and `isBalanced` is exact equality. The < $0.10 plug is gone: POST /post refuses 422 PAYROLL_UNBALANCED
   * {date, totalDebits, totalCredits, difference} and 422 PAYROLL_UNMAPPED {lineTypes[]} before anything posts.
   * Employee-level summary mode posts one entry per pay date (a row without a date takes the upload's checkDate),
   * ascending, memo "Payroll <start>–<end> — <provider> — pay date <date>"; overlap checks every pay date against
   * prior imports' posted entries (±3 days) and each overlap gains `matchingDates[]`; validation warns
   * CHECK_DATE_NOT_IN_FILE. New line type other_tax_payable (other EE + ER tax); dental/vision EE credits
   * health_ins_payable. Square's duplicate key is start|end|checkDate|netTotal|rowCount. generate-je and post accept
   * `departmentTagMap` {department: tagId | null} (≤ 200 keys, ≤ 100 chars; unknown tag 400): employee-level summary
   * expense lines split per department (line `department`, `tagId`), liability and net-pay lines stay one per date.
   */
  'payroll-import-exact-v1',
  /**
   * U-244, U-245, U-251 (ClientLedger P30; migration 0281). POST /payroll-import/sessions/:id/post and /reverse run in
   * ONE database transaction with the session row locked (SELECT … FOR UPDATE): all entries post (or void) and the
   * session updates, or nothing changes. Both take Idempotency-Key (idempotency-v1; replay {journalEntryIds, count} /
   * {reversed, journalEntryIds}) and the closing password (closingPassword, overrideConfirmed; 423 TB_PERIOD_LOCKED,
   * 403 CLOSING_PASSWORD_INVALID, 429 from the limiter; one password covers every entry, each writes its own
   * closing-date exception audit row). Refusals are 409: PAYROLL_ALREADY_POSTED, PAYROLL_NOT_READY {status} (Mode A
   * not validated), PAYROLL_DUPLICATE_FILE / PAYROLL_DUPLICATE_RUN {priorSessionId, postedAt} (were 400; the file
   * check is now scoped to the session's company), PAYROLL_PREVIEW_CHANGED (body previewToken ≠ the regenerated
   * preview's), PAYROLL_NOT_POSTED {status} on reverse. The overlap prompt stays 200 {overlaps, requiresConfirmation}
   * and writes nothing; it does not claim the Idempotency-Key (the forcePost retry may reuse it or send a new one).
   * generate-je returns `previewToken` (sha256 of [date, [lineType, accountId, department, debit, credit, tagId]]).
   * Post body `discardEmployeeDetail: true` deletes the session's payroll_import_rows and payroll_import_errors and
   * the stored upload (file_path NULL, detail_discarded_at set) in the same transaction; refused 422
   * PAYROLL_DISCARD_UNSUPPORTED when the session has check-register rows. GET /sessions/:id/preview then answers
   * rows [] with `detailDiscarded: true`. Hash, key, dates, provider and entry ids stay, so duplicate, overlap and
   * Reverse still work.
   */
  'payroll-import-post-v1',
  /**
   * U-247 (ClientLedger P30; no migration). Sensitive accounts on payroll import: `/api/v1/payroll-import` is in
   * REFUSE_PREFIXES with no CONVERTED entries, so a viewer with any hidden account gets 403 SENSITIVE_HIDDEN on every
   * payroll import route (GET /sessions included); GET /sensitive-doors lists the prefix. GET
   * /banking/feed/:id/payroll-overlap leaves out entries with a line on an account hidden from the viewer. PUT
   * /banking/feed/:id/match whose transactionId, or journalLineId's entry, touches a hidden account is 403
   * SENSITIVE_ACCOUNT before anything changes. Nothing changes for a viewer with no hidden account.
   */
  'payroll-import-sensitive-v1',
  /**
   * ClientLedger P30 review fixes (no migration). DELETE /payroll-import/sessions/:id runs in ONE database transaction
   * with the session row locked (SELECT … FOR UPDATE, the lock post and reverse take) and re-reads the status: a delete
   * racing a post either runs first (the post then answers 404 NOT_FOUND, nothing posted) or waits and is refused 400
   * "Cannot delete a posted import" (unchanged answer); the stored files go after the commit. POST /post serializes
   * posts per tenant + session company with a transaction advisory lock taken before the duplicate checks, so two
   * sessions of the same file (same file hash) or the same provider run (same run key) posted at once give one 200 and
   * one 409 PAYROLL_DUPLICATE_FILE / PAYROLL_DUPLICATE_RUN {priorSessionId, postedAt}. Mode B (prebuilt_je) amounts:
   * a negative debit is a credit and a negative credit a debit (were dropped), and category_derived keeps the sign
   * (a negative amount is the reverse of its category's side; was abs). A Mode B entry row (description and amount)
   * whose date is missing or does not parse is refused: validate adds row error {field 'date', code DATE_INVALID,
   * rowNumber}; generate-je and post answer 422 PAYROLL_DATE_INVALID {rows[{rowNumber, code 'DATE_INVALID'}]}
   * (were silently left out; when amount errors are present too, 422 PAYROLL_AMOUNT_INVALID's rows list also carries
   * the DATE_INVALID rows). Mode A POST /validate adds `departments` (distinct trimmed non-empty `department` values
   * of every mapped row the mapping kept, code-unit sorted, ≤ 200) and `departmentsTruncated`; Mode B and
   * check-register validation leave both out.
   */
  'payroll-import-review-v1',
  /**
   * U-260 (ClientLedger P31 E0; no migration). Exact import amounts: every Bulk Import adapter (generic, quickbooks_online,
   * quickbooks_desktop, accounting_power) reads money cells with one parser (services/imports/import-amount.ts) into an
   * exact decimal, never a float and never rounded. Accepted: `$`, `,` thousands groups, `(x)`, a leading or trailing `-`,
   * `$-5` / `-$5`, U+2212 as minus, spaces and NBSP removed; in a signed column (generic transaction Amount, Accounting
   * Power trial balance) a trailing CR (negative) or DR (positive); blank (or a bare `-`) is 0 in trial balance, chart
   * of accounts and journal files. Refused as row error {rowNumber, field, code IMPORT_AMOUNT_INVALID}: exponents, more
   * than 4 decimal places (trailing zeros dropped first), `-(5)` / `(-5)`, two signs, `1.234,56` and misplaced commas,
   * more than 15 integer digits; a journal entry with such a line is left out (the error blocks the commit). Accounting
   * Power trial balance: a bad balance was IMPORT_BAD_AMOUNT and is now IMPORT_AMOUNT_INVALID; a blank balance (was an
   * error) is 0. xlsx number cells are read as their raw value, as the shortest round-trip string in plain notation
   * (never the formatted text); binary noise such as 0.30000000000000004 is refused, not rounded. Preview amounts are
   * canonical text with at least 2 places ("5000.00", "-0.1235"). The trial balance check is exact (it tolerated 0.01)
   * and so is the journal entry check (it tolerated 0.0001, which the ledger then refused); IMPORT_JE_UNBALANCED shows
   * every place the totals carry.
   */
  'imports-amounts-v1',
  /**
   * U-261, U-262, U-263 (ClientLedger P31 E1; migration 0282). Bulk Import batches: POST /imports/batches
   * {sourceSystem, kind conversion|single|transactions, sessionIds[], options {fiscalYearStartMonth?, historyFrom?,
   * conversionDate?, requireEmptyCompany?, accountMap?, classMap?}} 201 {batch} (draft); POST /imports/batches/:id/commit
   * and /undo (Idempotency-Key; body {backupRef?, closingPassword?, confirmClosedPeriod?}) check synchronously, claim the
   * batch in its own transaction and answer 202 {batchId}; the work runs in ONE database transaction under a per-company
   * advisory lock (409 IMPORT_BUSY while another import or undo runs). GET /imports/batches/:id {batch, progress
   * {step,done,total} | null, error?}; GET /imports/batches?limit&cursor {batches, nextCursor}. States draft -> committing
   * -> committed | failed (error {code, message, status?, rowNumber?, sessionId?}, nothing posted; retry with a new key);
   * committed -> undoing -> undone | committed (error). Engine start: committing -> failed IMPORT_INTERRUPTED, undoing ->
   * committed. Undo is a hard delete of every row the batch created (import_batch_id on transactions, accounts,
   * contacts, items, tags, tag_groups), stored balances moved back exactly, prior values restored; 409
   * IMPORT_UNDO_BLOCKED {blockers [{kind, id, reason, target?}], blockerCount} when anything outside the batch points at
   * what it created (reasons reconciled, deposited, payment_applied, bill_paid, credit_applied, bank_match, tax_filed,
   * billed, used_by_other_transaction, used_by_void_transaction, edited, changed_since, inventory_used, payroll, attached,
   * linked). Voided payment applications are deleted with the batch and the voided payment stays; a void transaction
   * that points at a batch-created account, contact, item or tag blocks (used_by_void_transaction). One delete audit row
   * per removed record (before-image) plus one for the batch. Closed periods: the earliest date is checked before the
   * 202 (423 TB_PERIOD_LOCKED, 403 CLOSING_PASSWORD_INVALID, 429; staff confirm with confirmClosedPeriod when no
   * password is set); one closing_date_override audit row per batch. Re-import (by parsed-row SHA-256): 409
   * IMPORT_ALREADY_COMMITTED {batchId, sessionId, committedAt} at upload and commit; 409 IMPORT_PERIOD_OVERLAP {batchId|null,
   * from, to} for journal dates overlapping a committed journal (any source, P31 review M5) or another journal of the batch; an
   * undone batch frees both. Upload takes role post|reference (reference files are never posted). Other refusals: 409
   * IMPORT_SESSION_IN_BATCH, IMPORT_TERMINAL, IMPORT_HAS_ERRORS, IMPORT_COMPANY_NOT_EMPTY, IMPORT_FISCAL_YEAR_LOCKED,
   * IMPORT_BATCH_UNDONE, IMPORT_BATCH_NOT_COMMITTED; 400 IMPORT_SOURCE_MISMATCH, IMPORT_BATCH_EMPTY. Rights: commit and
   * undo need the owner role or super admin in desktop mode (403 IMPORT_ADMIN_REQUIRED; server mode: any staff
   * member the routes admit, owner-only-gates.ts); /api/v1/imports is in REFUSE_PREFIXES (403
   * SENSITIVE_HIDDEN for a viewer with any hidden account). The old POST /imports/:id/commit runs as a one-session batch
   * (kind single), synchronously; a failure posts nothing.
   */
  'imports-batch-v1',
  /**
   * U-264 (ClientLedger P31 E2a, design (a) of the P31 spike; no migration). Upload kinds open_invoices and unpaid_bills
   * (QuickBooks Desktop Open Invoices / Unpaid Bills Detail, QuickBooks Online and Generic equivalents; columns Type,
   * Date, Num, Open Balance, optional Name, Due Date, Amount; without Name the group heading is the name; Latin-1 for
   * QBD). The report's "As of" date is the session reportDate (else options.reportDate); dateFrom/dateTo are the item
   * dates (the closed-period check before the 202 covers them). Row errors: IMPORT_UNKNOWN_TYPE, IMPORT_OPEN_ITEM_SIGN,
   * IMPORT_OPEN_ITEM_CENTS (more than 2 places), IMPORT_OPEN_ITEM_NO_NAME, IMPORT_BAD_DATE, IMPORT_AMOUNT_INVALID; zero
   * rows are left out; an empty report is valid. preview.openTotal. In a batch holding such a file, chart rows of type
   * A/R (A/P) merge into the company's system account (CoA result mergedIntoSystemAccounts; with none tagged, the first
   * becomes it) and trial balance and journal lines on A/R (A/P) post to "Receivables before conversion" ("Payables
   * before conversion"), plain other-current accounts found by name or created with the batch (result redirectedLines).
   * Each open item becomes a one-line invoice or credit memo (negative; QBD Payment rows too) or bill or vendor credit
   * on that account, for the open balance exactly (IMPORT_OPEN_ITEM_AMOUNT otherwise), no sales tax, keeping the number
   * (invoice/credit memo txnNumber, bill/vendor credit vendorInvoiceNumber), date and due date; the memo names the source
   * Type and number and, when partly paid, the original amount. Names match customers (vendors) or both-kind contacts
   * by display name; a missing one is created (contactsCreated). Session result documents {invoice, credit_memo, bill,
   * vendor_credit}; batch result historyAccounts {ar, ap} and redirectedAccountKeys. Undo removes all of it and restores
   * the document counters. Without open-item files nothing changes. POST /imports/:id/commit (not dryRun) now needs the
   * owner role or super admin (403 IMPORT_ADMIN_REQUIRED), in desktop mode.
   */
  'qbd-open-items-v1',
  /**
   * U-265 (ClientLedger P31 E2b; no migration). Names, account and class mapping, items, inventory valuation.
   * Preview: accountMatches [{sourceKey (the number, else the name: the accountMap key), number?, name?, match
   * existing|create|unmatched, accountId?, matchedBy? number|name, rows, systemRole?}] over EVERY row of a chart, trial
   * balance, journal or item file (not the 5,000-row sample), sorted by sourceKey; a chart row is existing when its
   * number is in the chart, else create. Batch options: accountMap {sourceKey: accountId | "create"} (400
   * IMPORT_ACCOUNT_MAP_INVALID {keys} for an id outside the company); a chart row mapped to an id is not created and its
   * lines post there; classMap {className: {group?, tag}}: journal lines of that class get the tag (found by name, else
   * created in the group, found by name or created; both undone with the batch); GL result classesMapped. A batch from
   * POST /imports/batches never posts to suspense: any unresolved account fails it, all listed (422
   * IMPORT_UNMAPPED_ACCOUNT {rowNumber, details {unmappedAccountKeys (<= 500), unmappedCount}}); the old POST
   * /imports/:id/commit keeps unmappedAccountsToSuspense and its contact behaviour. Names in a batch: a name on the
   * customer and the vendor list (or an open item's name found as the other kind) is one contact of kind both (Q-77;
   * result mergedToBoth; undo restores the kind of a contact the batch did not create); contacts upload contactKind
   * "other" (QuickBooks Desktop Other Names; 400 IMPORT_CONTACT_KIND_UNSUPPORTED elsewhere) imports vendors (Q-78);
   * inactive names come in inactive (result inactive); a customer list's "Customer:Job" row is folded into its customer
   * (result jobsFolded; no projects list yet, U-35) and an open item named "Customer:Job" goes to the customer with
   * "; job <Job>" in its memo; QBD Open Invoices "<Customer> - Other" headings are the customer. QuickBooks Desktop
   * Journal Paycheck rows keep no Name or Memo (Q-P31m). Kind items (Item, Type required; Description, Purchase
   * Description, Price (a discount takes 10%), Cost, Account, Expense Account, COGS Account, Asset Account, Preferred
   * Vendor, Sales Tax Code, Active Status, Reorder Pt; QBD, QBO and Generic, CSV or xlsx): through the item service in
   * the batch transaction; Types per ITEM_TYPE_MAP (Inventory Assembly as inventory_part), sales tax items, groups and
   * payment items listed but not imported, unknown Type IMPORT_UNKNOWN_TYPE, IMPORT_ITEM_NO_ACCOUNT,
   * IMPORT_DUPLICATE_ITEM; an existing name is left as it is; result itemsSkipped {sales_tax, group, payment, exists,
   * no_account}, inactive. Kind inventory_valuation (QBD Inventory Valuation Summary: item from the Item column or the
   * headings, "Parent:Sub", "<Parent> - Other" = the parent; On Hand, Asset Value exactly, never quantity x average
   * cost; report date from "As of" else options.reportDate, else IMPORT_BAD_DATE; row errors IMPORT_VALUATION_NEGATIVE,
   * IMPORT_VALUATION_NO_QUANTITY, IMPORT_VALUATION_CENTS, IMPORT_DUPLICATE_ITEM; preview valuationTotal): opening stock
   * per item at the report date for the exact quantity and value, offset to "Inventory before conversion" (plain other
   * current asset, found by name or created); in such a batch trial balance and journal lines on inventory asset accounts
   * post there (redirectedAccountKeys), so it ends 0.00 and Inventory Asset equals the valuation; batch
   * result.historyAccounts.inventory. Commit refusals: 422 IMPORT_UNKNOWN_ITEM / IMPORT_ITEM_NOT_INVENTORY {items
   * [{rowNumber, item, reason unknown|ambiguous|other_company|not_inventory}]}, IMPORT_VALUATION_MISMATCH; before the
   * 202, 409 IMPORT_INVENTORY_OFF (inventory items or a valuation with inventory off) and 409 INVENTORY_PERIOD_CLOSED
   * (valuation dated on or before the closing date). Batch order: chart, contacts, items, trial balance, journal, open
   * invoices, unpaid bills, inventory valuation. Generic templates for items and inventory_valuation.
   */
  'qbd-mapping-v1',
  /**
   * U-266 (ClientLedger P31 E2c): conversion-date checks, history start and multi-year journals for import batches.
   * With options.conversionDate, POST /imports/batches and its commit (before the 202) refuse 422 IMPORT_DATE_MISMATCH
   * {conversionDate, files [{sessionId, kind, role, originalFilename, reportDate, reason not_conversion_date|no_date|
   * after_conversion}]} when a reference trial balance, an open-item report or the inventory valuation is not dated
   * the conversion date or has no date (a posted trial balance may be earlier, never later), and 422
   * IMPORT_JOURNAL_AFTER_CONVERSION {conversionDate, rowCount, rows [{sessionId, rowNumber, date, code, message}] (up
   * to 500)} for journal rows after it; 400 IMPORT_BAD_DATE when historyFrom is after conversionDate. Journal rows
   * dated before options.historyFrom are not posted (journal result skippedBeforeHistory; they need no mapping; the
   * closing-date check starts at historyFrom). batch.dateCheck {conversionDate, historyFrom, historySkipped,
   * openingBalanceDate (earliest posted trial balance), firstJournalDate (first posted journal row), warnings [{code
   * IMPORT_HISTORY_GAP (days > 0 between them) | IMPORT_JOURNAL_BEFORE_OPENING, message, openingBalanceDate,
   * firstJournalDate, days?}]} on create and GET (live while draft or failed; kept in result.dateCheck once committed);
   * warnings never block. Several journal files per batch, each within the per-file caps; overlapping journal files
   * in one batch or with a committed journal file of any source are refused (409 IMPORT_PERIOD_OVERLAP), also
   * re-checked inside the commit job under the company lock; open-item files are never overlap-checked. A conversion
   * batch (not Accounting Power) with no inventory valuation whose conversion-date trial balance (reference, or posted
   * on the conversion date) shows a nonzero balance on an inventory asset account (tagged, or an inventory part's)
   * fails after the 202 with 422 IMPORT_VALUATION_REQUIRED {sessionId, accounts [{sourceKey, balance}]}.
   */
  'qbd-dates-v1',
  /**
   * U-267, U-271 (ClientLedger P31 E3): import tie-out. POST /imports/batches/:id/tieout {requireReference?=true} answers
   * {batchId, asOf (conversionDate, else the reference trial balance's date), computedAt, books company|batch,
   * referenceTrialBalance, accounts [{accountId, number, name, sourceRow, sourceRows, sourceKeys, sourceExact, booksExact,
   * diffExact}], arItems / apItems [{sourceRow, sessionId, transactionId, contactName, number, docType, date, sourceExact,
   * booksExact, diffExact}] (keyed by source row; books-only open items have sourceRow null), inventoryItems [{sourceRow,
   * item, itemId, sourceQuantity, booksQuantity, quantityDiff, sourceExact, booksExact, diffExact}], balanceRows [{key
   * history_ar|history_ap|history_inventory|valuation_vs_asset, accountId, sourceExact, booksExact, diffExact}], totals
   * {accounts, ar, ap, inventory}, differenceCount, allZero, verifiedAt}. Books: the exact trial balance when the company
   * was empty at commit, else the batch's own lines (Q-P31h). A reference trial balance is required by default for every
   * source (422 TIEOUT_REFERENCE_REQUIRED). POST .../verify (owner or super admin) recomputes: 409 TIEOUT_NOT_ZERO
   * {differenceCount, firstDifferences (ids only)} or 200 {batch, tieout}, verified, parsed rows deleted. PUT
   * .../spot-check {items [{key, label, done, note?}]} -> {spotCheck}, on GET as batch.spotCheck; batch.tieout on GET is a
   * summary. GET .../transactions?limit&cursor&txnType {transactions [{id, txnType, txnDate, txnNumber,
   * vendorInvoiceNumber, status, contactId, contactName, total}], nextCursor, total}.
   */
  'imports-tieout-v1',
  /**
   * U-272 (ClientLedger P31): QuickBooks' Retained Earnings account merges into the company's retained earnings
   * account (system_tag retained_earnings) in every import batch, as A/R and A/P merge with open items. A QuickBooks
   * Desktop chart row of Type Equity named "Retained Earnings" (number stripped), or a QuickBooks Online row with Detail
   * type "Retained Earnings", carries systemRole "retained_earnings" (chart rows and preview.accountMatches). In a batch
   * it is not created: its trial balance and journal lines post to the company's account (with none tagged, the first
   * such row becomes it; an untagged account with its number is adopted, given back by undo), so the tie-out shows the
   * prior years' income on one row. accountMap "create" for that row keeps the old behaviour (a separate account); an
   * account id sends it there. A renamed QBD account is not detected: map it. The old one-session commit is unchanged.
   */
  'qbd-retained-earnings-v1',
  /**
   * U-268 (ClientLedger P31 E4): spreadsheet documents. Upload kind "transactions" (sourceSystem generic, CSV or xlsx),
   * columns group_id, type (invoice | bill | journal_entry), date, number, name, due_date, memo, line_account, line_item,
   * line_description, line_amount, line_debit, line_credit, line_tag; rows sharing a group_id are one document. Exact
   * amounts (imports-amounts-v1; invoices at most 2 places, IMPORT_AMOUNT_CENTS); invoice and bill lines use
   * line_amount, journal entry lines line_debit / line_credit or a signed line_amount (zero lines dropped). Upload row
   * errors (field = the column name): IMPORT_UNBALANCED, IMPORT_MIXED_GROUP (a header cell differing inside a group),
   * IMPORT_MISSING_FIELD, IMPORT_UNKNOWN_TYPE, IMPORT_BAD_DATE, IMPORT_AMOUNT_INVALID, IMPORT_AMOUNT_CENTS,
   * IMPORT_DOCUMENT_TOTAL (invoice or bill total not above 0), IMPORT_FIELD_NOT_ALLOWED (an item on a journal line),
   * IMPORT_UNKNOWN_REF (name, line_account, line_item or line_tag not in the company; re-checked at commit).
   * preview.totalRows = lines, documentCount, documents {invoice, bill, journal_entry}, sampleRows = documents. In a batch
   * (kind transactions) the commit posts each document through the invoice (no sales tax), bill and journal entry
   * services in the batch transaction; any refusal posts nothing. Batch errors carry rowNumber and field (top level):
   * 422 IMPORT_UNKNOWN_REF {refs [{rowNumber, field, reason unknown|ambiguous|no_account}], refCount},
   * IMPORT_DOCUMENT_TOTAL, or the service's code. Documents carry source import_transactions, source_id
   * "<sessionId>:<first row>"; session result {created, skipped, documents}. Closing date, undo and re-import as
   * imports-batch-v1; never overlap-checked.
   */
  'imports-transactions-v1',
  /**
   * U-351 (ClientLedger P51.1 E1; no migration). The transactions file (imports-transactions-v1) also takes type check
   * (aliases expense, card charge, card_charge, withdrawal), deposit and transfer, one row per line, with a bank_account
   * column (a header field: the account paid from or deposited to; a transfer's from-account; line_account is its
   * to-account and a transfer is one row). Cash lines are above zero (IMPORT_AMOUNT_NOT_POSITIVE), whole cents, an
   * account and no item. Upload row errors: IMPORT_MISSING_FIELD bank_account, IMPORT_FIELD_NOT_ALLOWED (bank_account on
   * another kind; due_date; number on a deposit or transfer; name, line_description or line_tag on a transfer; a deposit
   * line on Payments Clearing, Undeposited Funds, A/R or A/P), IMPORT_CHECK_NUMBER_INVALID (digits, 1-999999999),
   * IMPORT_MISSING_FIELD name (a numbered check from a bank account), IMPORT_TRANSFER_LINES, IMPORT_ACCOUNT_KIND (a
   * check from a bank or card account, a deposit to and a transfer from a bank account, a transfer to another bank or
   * card account), IMPORT_CHECK_NUMBER_USED
   * (held by any non-deleted entry on the account, void included, or an earlier row; not when the row duplicates that
   * entry), IMPORT_UNKNOWN_REF bank_account. A numbered check from a bank account posts through the check service with
   * its number; any other check (no number; a card account, where the number is the reference, txnNumber) through the
   * expense service, never taking a check number; a deposit through the deposit service (strictAmounts, the name on each
   * line); a transfer through the transfer service. Payees: a check prefers a vendor and a deposit a customer ('both'
   * next), then any single contact of the name. preview.duplicates [{rowNumber, transactionId}]: live entries of the same
   * type (expense, deposit, transfer), bank account (and to-account), date, exact total and check number (when the row
   * has one), one row each in row order; preview.newPayees [{name, contactType vendor|customer, rows}] (also on GET
   * /imports/:id). Batch option skipDuplicates: the commit matches again under the import lock and does not post them
   * (session result skipped, skippedRows); off, they post, except a numbered check whose number is used (422
   * IMPORT_CHECK_NUMBER_USED {rowNumber, field number}, checked again at commit). Commit body createPayees: true creates
   * the new payees (vendor for a check, customer for a deposit, the name's first row deciding) in the commit transaction
   * (result payeesCreated); without it such a row fails 422 IMPORT_UNKNOWN_REF {field name}. Undo puts each bank
   * account's check counter back while it still reads what the commit left (priorValues.counters.checks), deletes the
   * payees it created, and keeps (instead of being blocked by) a created payee that something else uses or that was
   * edited since. Invoices, bills and journal entries are unchanged.
   */
  'imports-transactions-cash-v1',
  /**
   * U-273 (ClientLedger P31 combined review fixes; no migration). Verify computes the tie-out under the company import
   * lock, in the transaction that marks the batch verified and deletes its rows (409 IMPORT_BUSY is now answered before
   * any tie-out). The undo job locks the accounts, contacts, items, tags and tag groups the batch created before its
   * blocker sweep; a posting on such an account that waited fails 409 ACCOUNT_NOT_FOUND (no orphan lines). A batch left
   * committing or undoing for over 60 s with no running job and a free lock is settled before the next commit or undo
   * (failed IMPORT_INTERRUPTED, or committed), not only at engine start. A batch of kind transactions deletes its parsed
   * rows in the commit transaction. Stored batch errors (and the old commit's session commitResult.error) say only
   * "The import stopped at row N (CODE)."; details keep their lists, without accountKey. Journal overlap (409
   * IMPORT_PERIOD_OVERLAP) counts committed journals of every source system. Inventory asset accounts are the
   * company's (and tenant-wide ones). QuickBooks Online Paycheck / Payroll Check / Payroll Adjustment rows keep no
   * Name or Memo (Q-P31m). Open-item amounts are formatted exactly.
   */
  'imports-review-fixes-v1',
  /**
   * U-282 (ClientLedger P32; no migration). Tenant archives are written as formatVersion 2 (the container, crypto and
   * parts of version 1; new manifest members are optional) and versions 1 and 2 are read. The manifest's formatVersion
   * must equal the envelope's (else 422 ARCHIVE_CORRUPT). A formatVersion above 2 is refused from the plaintext
   * envelope, before key derivation, with 409 ARCHIVE_TOO_NEW "This archive was made by a newer version. Update the
   * application and try again." (details archiveFormatVersion, supportedFormatVersion), as a newer schema already was.
   * A client reading `.clbackup` files itself accepts 1..2.
   */
  'tenant-archive-v2',
  /**
   * U-283 (ClientLedger P32; no migration). Verification totals `vt1`: per company (accrual basis, posted entries,
   * dated <= asOf) totalAssets, totalLiabilities, totalEquity (with current and unclosed earnings, so A = L + E),
   * netIncome {from: fiscalYearStart, to: asOf, amount}, accountsReceivable, accountsPayable (system tags),
   * trialBalance {debits, credits}, as exact decimal strings with 4 places; counts (integers) per company and
   * tenant-wide of the rows that travel: accounts, clients, vendors, items, transactions (every status),
   * postedTransactions, attachments, attachmentBytes, auditEntries. Hidden accounts always count.
   * GET /api/v1/tenants/:id/verification-totals?asOf&includeAudit&omitDocumentDrafts (export rights) previews them;
   * POST /tenants/:id/archives takes asOf (YYYY-MM-DD, at most the server's tomorrow, default today; else 400
   * VALIDATION_ERROR) and writes them to the manifest and manifestSummary.verificationTotals. The import result adds
   * verificationTotals {definition, expected (null for an archive without them), actual (archive company ids),
   * matches (null without expected), differences [{companyId, field, expected, actual}], backfills [{name, fields}]}.
   * Same definition: any count or money difference rolls back with 422 ARCHIVE_TOTALS_MISMATCH {expected, actual,
   * differences}, except money fields an upgrade backfill of this import changed (warning TOTALS_DIFFER:<fields>:
   * <backfills>); another definition compares counts only (warning TOTALS_DEFINITION_DIFFERS:<definition>). New ids
   * keep the old ids' sort order, so the import's stock re-walk changes nothing; a change is the difference
   * inventoryRewalk.changedDocuments. Archive jobs run without a viewer.
   */
  'archive-verification-totals-v1',
  /**
   * U-284 (ClientLedger P32; migration 0283_transfer_user_names, additive + rollback). Transfer files:
   * POST /tenants/:id/archives {transfer: true} (implies omitIntakeSettings and omitDocumentDrafts) writes no users and
   * no access rows; table transfer_user_names carries the company's names-only people plus one row per user id its
   * rows reference (display name, else "ClientLedger user"). Left out (manifest `omitted`): check_signatures,
   * check_signature_users, bank_link_keys, chat_conversations, chat_messages, mcp_request_log; nulled:
   * companies.ai_disclosure_accepted_by, portal_settings_per_company.bill_pay_notify_user_id,
   * transactions.print_signature_id, companies.smtp_host, companies.smtp_user; companies.check_settings
   * routingNumber / accountNumber / fractionalRouting emptied; audit before/after images: the install's user emails
   * become display names and `email` keys of user rows are removed (mybooks_transfer_scrub). Every missing, changed
   * or external file is refused in one error (422 FILE_MISSING / FILE_SIZE_MISMATCH, details.files [{table, column,
   * rowId, reason}]; desktop backups also list all). manifestSummary.options echoes {..., transfer}. Import: any
   * archive's transfer_user_names ids are allowed references (an id taken by a real user gets a fresh one); a
   * transfer archive with users, access rows or sign-in keys is 422 ARCHIVE_CORRUPT; it resets intake folders and
   * drafts; desktop mode refuses it (422 TRANSFER_NOT_A_BACKUP); `transferOnly` refuses any other archive (422
   * NOT_A_TRANSFER_FILE). Result adds `transfer`. 409 TENANT_BUSY (never queued): a transfer while any archive job of
   * its scope is queued or running, and any archive job while a transfer is (scope: the install on desktop, the
   * tenant on a server). GET /tenants/:id/verification-totals takes transfer=true. The audit list shows names-only
   * people as "Name (ClientLedger)".
   * E6 (P32 review; migration 0284_transfer_scrub_fixes, function bodies only, with a rollback; no new flag): an
   * import never creates a user under an id a names-only person holds (fresh id instead); a transfer import is
   * 422 ARCHIVE_CORRUPT (details.omitted names the table or column) when a transfer-omitted table has rows or a
   * cleared column has a value, whatever the file's own `omitted` says; a transfer's rows may not name the importer;
   * the scrub writes names literally and removes account numbers inside check settings.
   * Backups name such people too (no new flag): table transfer_user_names of any archive has a row per person its rows
   * name who is not one of its users (somebody who worked in the company without an access row, a deleted user). On
   * import they are names-only people, whoever imports, never a user of the install; a person the archive does not name
   * at all (a backup made before this) is one as well, shown as "Person not named in the backup (ClientLedger)",
   * numbered when there are more. A transfer file with such a person is 422 ARCHIVE_VERIFY_FAILED.
   * companies.ai_disclosure_accepted_by and portal_settings_per_company.bill_pay_notify_user_id are empty for them, in
   * the backup already. A backup that gives check_signature_users to a person who is not one of its users is 422
   * ARCHIVE_VERIFY_FAILED (reference, check_signature_users.user_id).
   */
  'tenant-archive-transfer-v1',
  /**
   * U-288 (ClientLedger P33; no migration, no behaviour change). openapi.json marks every operation with
   * `x-lan: workstation|host` and every write with `x-stale: stale(updatedAt)|stale(version)|stale(schedule)|create|
   * state-guarded|bulk|n-a` (desktop/route-classes.ts; desktop-only /api/v1/desktop routes are classified there too).
   * x-lan is default deny: a route no workstation rule lists is host-only. Host-only: every /desktop write, archives
   * (import, restore, download, job state), POST /tenants and every route below /tenants/:id, imports and payroll
   * import writes, company create and delete, recovery-key rotation, AI and chat admin writes, SMTP and Stripe
   * settings, API keys, public API v2 writes, report packs. x-stale is the target contract: it binds with
   * stale-all-v1 (stamps checked on every stale route) and stale-required-v1 (428 STALE_REQUIRED in LAN mode).
   */
  'route-classes-v1',
  /**
   * U-289 (ClientLedger P33; no migration). LAN profile: CL_LAN=1 needs CL_LAN_TOKEN (≥ 256 bits, different from
   * CL_TOKEN; removed from the environment, scrubbed from logs); the bind stays loopback (the desktop app's host
   * proxy faces the LAN). A request's class comes from the token it carries: CL_TOKEN = host, CL_LAN_TOKEN =
   * workstation. Workstation requests must carry exactly one X-Forwarded-For IP and X-CL-Device (64 hex, the
   * device certificate fingerprint), else 400 LAN_HEADERS_INVALID; a route not `x-lan: workstation` is 403
   * HOST_ONLY "Do this on the host computer." (default deny). For workstation requests req.ip is the peer, the
   * global limiter (1200/min) and the auth limiters count per device, and audit rows record ip_address = peer and
   * user_agent = "lan-device:<fingerprint>". Path imports ({path}) are host-app only. GET /desktop/info `lan`
   * is true. Server mode and desktop mode without CL_LAN are unchanged.
   */
  'lan-profile-v1',
  /**
   * U-290 (ClientLedger P33; migration 0285_session_chains, additive + rollback). Access tokens carry `sid`, the
   * session chain (sign-in plus every refresh rotation and tenant switch after it). Sessions store the LAN device
   * they were created from (X-CL-Device; none for the host app). Every request with an access token needs a live
   * session of its chain from the same device, in every desktop mode (main-admin-list-v1): else
   * 401 SESSION_REVOKED (ended, evicted, or a token without sid) or SESSION_DEVICE_MISMATCH. A token for acting as
   * another person (POST /admin/impersonate/{userId}) needs the acting main Admin's own session instead: it ends when
   * they sign out, are deactivated or lose the main Admin right; a switch-tenant with it answers {tokens: {accessToken}}
   * only, ending at the same time, and stores no session. With it these are 403 IMPERSONATING: changing the password, a new
   * recovery key, any change of two-step sign-in, a passkey or PUT /users/me/login-preference, a temporary password for
   * somebody, making, changing or revoking an API key, making, confirming or removing an AI connection. A download token
   * (POST /downloads/token) ends with the session or the API key it was made with.
   * Deactivating a person (POST /admin/users/{id}/toggle-active) or ending their access to a company (POST
   * /company/users/{id}/deactivate, /admin/users/{id}/toggle-tenant-access) ends every session of theirs; none comes back
   * when it is switched on again.
   * In LAN mode refresh and switch-tenant from another device are 401 SESSION_DEVICE_MISMATCH.
   * API keys from a workstation are 401 API_KEY_NOT_ON_LAN. MAX_SESSIONS_PER_USER comes from env (default 3; the
   * LAN host sets 6). Host-only, super admin: GET /desktop/sessions {sessions: [{id, userId, email, displayName,
   * deviceId, signedInAt, lastRefreshAt, expiresAt, current}]}, DELETE /desktop/sessions/:id {revoked} (404 when not
   * live), DELETE /desktop/sessions?device=<hex> {revoked}; both audited. Host-only, launch token: POST
   * /desktop/audit-events {event: lan_device_paired|lan_device_removed|lan_host_key_regenerated|lan_host_mode_on|
   * lan_host_mode_off, deviceId?, label?} → 201 {recorded: true} (409 NOT_INITIALIZED before first run).
   */
  'lan-sessions-v1',
  /**
   * U-291 (ClientLedger P33; migrations 0286_record_stamps and 0287_record_stamps_rest, additive + rollback). Desktop
   * connections (pool option mybooks.desktop=on) own updated_at by trigger on every stale-checked table: it moves to
   * greatest(now to the ms, old + 1 ms) when a column outside the table's ignore list changes (a posting never moves an
   * account's stamp), and child rows (lines, tags, applications, deposit lines, attachment links, template and
   * daily-sales lines, units, price-level items) move their parent's stamp once per database transaction. Archive
   * imports keep the archive's stamps. Every `x-stale: stale(updatedAt|schedule)` route takes `expectedUpdatedAt`
   * (body; query for DELETE; `x-stamp` in openapi.json), `stale(version)` routes take `version`: a mismatch is 409
   * STALE {updatedAt} / STALE_VERSION {current} / STALE_SCHEDULE. Every save returns the record's new stamp.
   * `x-stale: bulk` routes take `stamps {id: updatedAt}`: bulk edits skip stale items (reply `stale` [{id,
   * updatedAt}], bulk-update `skipped` reason 'stale'), merges refuse with 409 STALE {details.stale}. Bulk writers
   * lock entries in id order. Server mode: unchanged (stamps set in code; all stamp fields optional).
   * Race fix (P33 soak): every stamp is compared in the write's own transaction (under its row lock, or in the
   * UPDATE/DELETE itself), again after a deadlock retry inside the engine, so of any number of saves from one read
   * at most one is accepted; ledger edits write lines before balances, as postings do (no lock-order deadlock).
   * P33 review: bulk and merge `stamps` are compared under the write's row locks (id order) in its transaction, not
   * before it (S4); routes with a precheck check the caller's permission first, so an unpermitted caller gets 403,
   * never 409 with the stored stamp (M6); desktop pool connections are recycled after 1000 uses so the triggers'
   * per-record settings never build up (M7).
   */
  'stale-all-v1',
  /**
   * U-292 (ClientLedger P33; no migration). In LAN mode (CL_LAN=1) a write classified `x-stale: stale(updatedAt)` or
   * `stale(schedule)` without `expectedUpdatedAt` (body, or query), `stale(version)` without `version`, or `bulk` without
   * `stamps` is 428 STALE_REQUIRED {details.field} before any handler runs, for host and workstation requests. Internal
   * callers (the automatic reversal void, jobs) are not affected. Server mode and desktop without LAN: unchanged.
   * P33 review S3: in desktop mode a stamp sent in either place (body or query) is put in both before this check, so
   * every route compares exactly the stamp the check accepted; `stamps` count only as a body map.
   */
  'stale-required-v1',
  /**
   * U-293 (ClientLedger P33; migration 0288_desktop_maintenance, additive + rollback). Maintenance mode, stored in the
   * database. Host-only routes: GET /desktop/maintenance {active, holderSession, holderUser, startedAt}; POST
   * /desktop/maintenance (super admin; the caller's session holds it; waits up to 30 s for writes in flight, else 409
   * MAINTENANCE_BUSY and nothing held; then ends every other session; 409 MAINTENANCE_HELD when another session holds
   * it); DELETE /desktop/maintenance (the holder: other sessions end and the hold goes in one transaction; 403
   * NOT_MAINTENANCE_HOLDER); POST /desktop/maintenance/reset (launch token; {cleared}; cl-host calls it after any
   * file-level restore). While held, every request but the holder's is 503 MAINTENANCE (probes, GET /desktop/info,
   * GET /desktop/maintenance, the reset, sign-in, refresh and sign-out pass the gate; sign-in only for the holder's user, refresh only for the
   * holder's session). In LAN mode, archive import, import commit/undo and payroll post/reverse are 409
   * MAINTENANCE_REQUIRED unless the caller holds maintenance. All audited (entity desktop_maintenance).
   * P33 review: a hold whose holder session chain has no live session is void and cleared on first sight (audited
   * maintenance_void; the feed epoch rotates); session trimming never ends the holder's chain; a switch-tenant that
   * starts a new chain moves the hold to it; reset with no hold answers {cleared: false} (cl-host calls it at every
   * host start too). The drain waits only for other sessions' book writes: sign-in, the caller's own settings, AI and
   * chat (but not categorize/accept or statement import), document reading, report runs and previews are not counted.
   */
  'maintenance-v1',
  /**
   * ClientLedger PR-8 S6 (no migration). POST /desktop/maintenance accepts {keepSessions?: boolean}. With true (a
   * routine hold: payroll post or reverse, an import commit or undo) the start and the end leave the other sessions
   * signed in; they only get 503 MAINTENANCE while the hold lasts, so their open windows are kept. Without it (a
   * restore) both still end them. Kept in memory: after an engine restart during such a hold the end ends them (the
   * safe side). Audited as before, with keepSessions in the event.
   */
  'maintenance-sessions-v1',
  /**
   * U-294 (ClientLedger P33; migration 0289_change_feed, additive + rollback). GET /api/v1/changes?cursor= (desktop
   * only; workstations allowed): {cursor, feedEpoch, reset, changes: [{kind (table name), id, op: upsert | delete |
   * left}]}, ids and kinds only, for the caller's company. Written by desktop-gated triggers on the stale-checked
   * tables (an update counts only when it moved the record's stamp); read on an xid8 snapshot horizon, so late commits
   * are never skipped and writers never wait. reset: true (reload everything) for no cursor, another epoch (maintenance
   * reset after a file-level restore, an archive import, an engine upgrade), a cursor older than the 7-day retention, or
   * more than 1000 changes. The cursor moves past other companies' rows; a record moved out of the viewer's view (a
   * hidden account or an entry on one) comes as `left`. P33 review M5: for a viewer with hidden accounts a hard-deleted
   * entry or account also comes as `left`; marking or unmarking an account sensitive, or re-parenting an account in a
   * company with sensitive accounts, rotates the epoch (every client reloads).
   */
  'changes-v1',
  /**
   * U-296 (ClientLedger P34; no migration). POST /api/v1/tenant-archives/test-restore {path, passphrase} (desktop, host
   * app only; or multipart file) -> 202 {jobId}; job kind test-restore. The archive is imported in one transaction,
   * verified as a restore is (counts, content, trial balance, references, files, identity, verification totals) and
   * always rolled back: no tenant, file or upload folder remains. Result {testRestore: {passed, archiveId,
   * sourceTenantId, archiveCreatedAt, trialBalance: {rowsEqual, totalsEqual, expected, actual: {debitExact, creditExact,
   * rows}, differenceExact: {debit, credit}} | null, unbalanced: {expected, actual} | null, verificationTotals,
   * failures: [{check, table?}], warnings}}. A difference is passed: false; an unreadable file, a wrong passphrase, a
   * newer archive, a transfer file or no disk space fail the job with the import's codes. Permission: the backup
   * permission (owner/admin) on the archive's source tenant, or a super admin (403 TENANT_OWNER_REQUIRED from the job).
   * Audited as tenant_archive_test_restore {archiveId, passed} in the workspace. The change feed's horizon skips the
   * open test-restore transaction (application_name mybooks-test-restore), so workstations keep seeing saves.
   */
  'tenant-archive-test-restore-v1',
  /**
   * U-12 (ClientLedger P34; migration 0290_integrity_runs, additive + rollback). Verify Data, company-scoped:
   * POST /api/v1/integrity/checks {level: quick|full} -> 200 IntegrityRun {id, level, companyId, startedAt, finishedAt,
   * ledgerVersion (decimal string), checks: [{code, status: ok|found|skipped, found}], findings: [{id, code, severity:
   * error|warning, subject: {type: account|transaction|document_draft|item, id, label}, amounts?: {expectedExact,
   * actualExact, differenceExact}, fix: recompute_account_balance|null}] (at most 500; found stays exact), truncated};
   * synchronous, one READ ONLY REPEATABLE READ snapshot, 120 s budget per run (503 INTEGRITY_TIMEOUT past it), stored
   * (newest 20 per company). Codes: quick UNBALANCED_TRANSACTION, ACCOUNT_BALANCE_DRIFT, DRAFT_AFFECTS_BOOKS; full adds
   * LINE_ACCOUNT_SCOPE, AR_CONTROL_DIFFERENCE, AP_CONTROL_DIFFERENCE (both count company-less entries as the
   * company's), INVENTORY_VALUE_DIFFERENCE (skipped while inventory is off). Amounts are computed in SQL numeric.
   * POST /integrity/fixes {runId, findingIds[], expectedLedgerVersion, backupArchiveId?} -> {fixed[], skipped[{id,
   * reason: NO_LONGER_FOUND|NOT_FIXABLE}], ledgerVersion}; 409 INTEGRITY_STALE when the ledger version moved, 404
   * INTEGRITY_RUN_UNKNOWN; recomputes cached account balances only (never journal lines or transactions, so the ledger
   * version does not move), each re-checked under a row lock; one integrity_fix audit row with fixes [{findingId,
   * accountId, before, after}] (exact strings). LAN: host only, MAINTENANCE_REQUIRED without a hold. GET /integrity/summary {lastQuick, lastFull: {id, finishedAt, counts: {error,
   * warning}, fixable} | null} (any member); GET /integrity/runs/{id}. Checks, runs and fixes need an owner or admin
   * (403 INTEGRITY_ADMIN_REQUIRED). The desktop profile's daily balance auto-repair (balanceValidation) is off.
   */
  'integrity-v1',
  /**
   * U-297 (ClientLedger A11; migration 0292_agent_principal, additive + rollback). Agent principals: users.user_type
   * 'agent' is an AI connection. POST /api/v1/mcp-connections {name, role: owner|accountant|bookkeeper|readonly,
   * templateId? (bookkeeper only)} -> 201 {connection: {id, name, role, templateId, isActive, keyPrefix, lastUsedAt,
   * createdAt}, apiKey} mints the agent user and its API key in one transaction (key shown once); GET -> {connections};
   * DELETE /{id} -> {revoked: true} (keys, access and user off; the next request is 401, 403 MCP_OFF since agent-allow-list-v1). Session only (403
   * SESSION_AUTH_REQUIRED for any API key) and team_management (403 OWNER_REQUIRED); host only in LAN mode. The
   * connection id is the agent user id. An agent key's role is read live from its access row on every request (never the
   * key's stored role), so Team role/template changes (PATCH /company/users/{id}, PUT /company/users/{id}/permissions)
   * apply on its next request; a deactivated access row is 401 AGENT_REVOKED (403 MCP_OFF since agent-allow-list-v1). Agents never sign in, hold a session,
   * download token or password reset, and never pass the Q-332 powers even as owner: team_management (users, roles,
   * permissions, sensitive accounts), the closing date and its password (CLOSING_DATE_ADMIN_ONLY /
   * CLOSING_PASSWORD_OWNER_REQUIRED), TB owner routes, reconciliation undo, backup/restore/export and company archive
   * routes (403 AGENT_NOT_ALLOWED), and never count as the company's last owner. Audit rows an agent writes carry
   * origin 'mcp:{id}' (and action_id once U-300 names a validated action); human rows leave both null. GET
   * /company/users rows add isAgent; /api-keys neither lists nor changes agent keys; the engine's own /mcp server
   * refuses them.
   */
  'agent-principal-v1',
  /**
   * U-298 (ClientLedger A11, S1; no migration). An agent principal (agent-principal-v1) never changes a closed period: in
   * checkLockDate it gets 423 TB_PERIOD_LOCKED (details {lockDate, canOverride: false, closingPasswordRequired: false,
   * agent: true}) for any date on or before the closing date, before the AJE exemption, the closing-date password and the
   * staff override, so a correct or wrong closingPassword and overrideConfirmed are all 423 (never 403), and no
   * closing_date_override or failed-password audit row is written. An agent's closingPassword / overrideConfirmed never
   * enter the lock context. A reconciliation whose statement date (old or new) is on or before the closing date is 423 for
   * an agent on start, ticks (PUT lines), refresh, header edit, complete and cancel. People are unchanged.
   */
  'agent-no-override-v1',
  /**
   * U-299 (ClientLedger A11, S10; no migration: the company sits in api_keys.allowed_companies). The engine gate for agent
   * principals, run in apiKeyAuth before any router: (1) a removed connection (key, agent user or access off, or key
   * expired) is 403 MCP_OFF {reason: 'revoked'} (was 401 under agent-principal-v1 alone), one minted before this capability
   * (no company) 403 MCP_OFF {reason: 'unbound'}; U-300 adds reasons switched_off / unconfirmed. (2) Allow-list:
   * desktop/route-classes.ts MCP_AGENT_RULES rows (method, route, class read|create|edit|deleteVoid|sendPrint, stepKind
   * ledger|setIdem|none); any other route, of any method including GET, is 403 MCP_OFF_LIMITS {reason: 'route'}. `{id}` in a
   * rule only takes a UUID, so a literal sibling route is never captured; MCP_AGENT_REFUSED names every other mounted route
   * with its reason, and a test fails on a route on neither list. (3) Company binding: POST /mcp-connections binds the
   * connection to the X-Company-Id it was made under (connection.companyId); every agent request runs there (X-Company-Id
   * and ?_company are set to it); naming another company in X-Company-Id, ?_company, ?company (except 'current'),
   * ?companyId or a top-level body companyId (null included) is 403 MCP_OFF_LIMITS {reason: 'company'}. People are
   * unchanged.
   */
  'agent-allow-list-v1',
  /**
   * U-300 (ClientLedger A11, migration 0293). The AI connection Activity store. GET/PUT /mcp-settings (session; PUT needs
   * team_management): per company enabled, read, create, edit, deleteVoid, sendPrint and review.{create, edit, deleteVoid,
   * sendPrint}, plus generation (bigint text; rises on every settings or connection change and on after-restore) and
   * deleteVoidAvailable (false until txn-reinstate-v1; turning deleteVoid on before is 409 MCP_NOT_AVAILABLE). No row: MCP off
   * with the Q-328 starting values. The agent gate adds 403 MCP_OFF reasons switched_off ({class} for a class switch) and
   * unconfirmed. POST /mcp-actions (agent): {summary, steps:[{method, path, body?|file?}], before?} -> 201 {action}; the engine
   * picks refused (refusedReason switched_off | not_available), waiting (review on) or accepted; 256 KB, 50 steps, 200 waiting
   * per connection (429 MCP_TOO_MANY_WAITING). A11 last gaps: a step that creates a contact with a non-blank `email` or
   * changes a contact's `email` (POST /contacts, PUT /contacts/{id}; case and spaces ignored) always waits, whatever the review
   * switches say; an agent-queued email to an address an AI connection last changed without a person's accept (and no later
   * person save of the contact) is 400 MCP_EMAIL_RECIPIENTS reason address_set_by_ai. The engine-built `before` of a bill,
   * vendor credit, invoice or credit memo edit holds its form lines only (no A/P, A/R, sales tax or derived costing lines),
   * each with `amount` (its debit or credit), money as decimal strings of at least 2 places, quantities without trailing
   * zeros. Agent reads also null whole-page text keys (fullText, pageText, extractedText, ...) and mask scalar bankAccount
   * and iban as <field>Last4. action.payload is engine-built text and payloadSha256 its SHA-256; each step
   * keeps its route template, class, stepKind and bodySha256. GET /mcp-actions (tabs waiting | attention | done | rejected,
   * 200 per page) and GET /mcp-actions/{id}: a person sees the company, an agent its own rows; rows touching an account hidden
   * from the viewer are hidden:true with no summary or steps. Session only: claim (waiting -> claimed, refresh; 30 min idle
   * releases), release, accept {payloadSha256} (waiting | interrupted -> accepted; 409 MCP_PAYLOAD_CHANGED, MCP_SETTINGS_CHANGED,
   * MCP_CLAIMED; 403 MCP_ACCEPT_PERMISSION when the person fails a target route permission, SENSITIVE_ACCOUNT), reject, and
   * after-restore (accepted | applying -> interrupted; connections needsConfirm). Agent, own rows: apply (accepted ->
   * applying, switches re-read) and fail {reason} (-> waiting when no step committed, else failed). /mcp-connections rows add
   * needsConfirm and revoking; POST /mcp-connections/{id}/confirm re-mints the key; DELETE rejects waiting rows and, with a
   * change applying, keeps the key for it until it ends (pendingApplying). Every transition writes an audit row
   * (entity mcp_action) in its transaction.
   */
  'mcp-store-v1',
  /**
   * U-300 B (ClientLedger A11, S13, B3; no migration: mcp_action_steps is 0293). Every agent request whose rule class is not
   * read must carry X-CL-Action naming an applying row of its own connection (none: 403 MCP_NO_ACTION) and Idempotency-Key
   * <action uuid as 32 hex>_<step>; the step must be the next one and match its method, template, concrete path ({step:N} =
   * the first entity id step N recorded; query compared without _company) and body SHA-256 (raw bytes from a verify hook on
   * both JSON parsers; multipart: the uploaded file; other content types 415 MCP_UNSUPPORTED_MEDIA), else 409
   * MCP_ACTION_MISMATCH {reason not_found|state|step|path|body|key|method}; a step already done is 409 MCP_STEP_DONE {step,
   * entityIds}. The step is written to mcp_action_steps in the posting transaction (claimIdempotency, recordIdempotentEntity
   * and any audit row written on a transaction), with every entity id; the last step commits the row to done. Steps that
   * never post (ticks, inactivate, email) are recorded after their 2xx. Reconciliation start and finish, attachment link,
   * bill-capture enter, bank rule create and price level create take Idempotency-Key. A person's save with X-CL-Supersedes
   * flips their claimed row to superseded in the posting transaction (409 MCP_SUPERSEDE_LOST, save rolled back, when it is no
   * longer theirs); agents may not send it. GET /banking/reconciliations/preview (read; agents too): the worksheet a start
   * would make and the cleared balance / difference for a set of ticks, exact strings.
   */
  'mcp-step-ledger-v1',
  /**
   * U-301 (ClientLedger A11, Q-331; no migration: journal_lines.is_void_reversal is 0112). POST /transactions/{id}/reinstate
   * (session only; agents refused; the void's permissions, or the delete's for a deleted entry; closing date as void;
   * Idempotency-Key; expectedUpdatedAt) puts a voided or soft-deleted transaction back: status posted, a flagged
   * (is_void_reversal) copy of each of its own lines and its balances, and what the void released (deposit links, bill
   * payment applications, billable lines, a queued check, bank lines flagged Entry voided), or refuses with nothing changed:
   * 409 REINSTATE_UNSUPPORTED | REINSTATE_LINKED | REINSTATE_TAX_PAID | REINSTATE_NUMBER_TAKEN | REINSTATE_CONFLICT
   * {reason}. On a posted entry flagged lines net to zero by account; the register, its summary and the reconciliation
   * worksheet leave them out; a later void reverses only the entry's own lines. GET /transactions/reinstate-support:
   * {unsupportedTypes: [{txnType, reason}], conditions: [{code, reason, text}]}. With this capability MCP Delete/Void can
   * be switched on (deleteVoidAvailable true) and Delete/Void proposals are no longer refused not_available.
   */
  'txn-reinstate-v1',
  /**
   * U-302 (ClientLedger A11, plan §5; migration 0294 mcp_action_reversals). A Delete/Void proposal whose target is of a type
   * reinstate does not support is refused (refusedReason not_reversible). POST /mcp-actions/{id}/interrupt (agent): applying ->
   * interrupted. Compensation: the agent reverses its own committed step of an applying row (X-CL-Action, Idempotency-Key
   * <id hex>_c<step>_<n>; void / delete, feed undo of its accept group, cancel of its reconciliation, inactivate of its list
   * entry, delete of its uploaded attachment, removal of its queued email), bypassing the Delete/Void switch for that call;
   * /fail answers {action, compensated, notReversed}. Undo by a person: POST /undo/start (done | undo_partial -> undoing), the
   * reversals in the person's session with X-CL-Action, POST /undo/finish (undone | undo_partial); a sent email cannot be
   * undone (MCP_UNDO_EMAIL). Activity rows carry undo {state, entities, cannotUndo}. Reinstated entries show once in the GL
   * detail, account ledger, journal and transaction reports. On a LAN, people reach Activity from a workstation.
   */
  'mcp-undo-v1',
  /**
   * U-303 (ClientLedger A11, owner 2026-11-30; no migration). Posted amounts are whole cents: a journal line whose debit or
   * credit, or a document amount stored with it (subtotal, taxAmount, total, amountPaid, balanceDue, creditsApplied), has a
   * non-zero third or fourth decimal is 400 AMOUNT_SUBCENT {field} at the posting choke point (postTransaction,
   * updateTransaction, bill payments), never rounded; request fields that post (journal lines, expenses, checks, transfers,
   * deposits, payments, refunds, bills, vendor credits, bill payments, daily sales, recurring templates, inventory adjustment
   * values, opening balances, batch imports, fixed split rules) answer the same code with the field path. "10.5000" is
   * accepted. Rates, quantities, unit prices, percents and matching thresholds keep 4 places. Void, delete, reinstate and
   * tenant import copy stored lines and are not refused. Verify Data (full) adds SUBCENT_AMOUNT (warning, found and never
   * rewritten) with detail {table, columns, description}. Server mode only (CL_MODE unset, services/stored-subcent.ts): an
   * amount that is ALREADY stored may be kept. An edit (PUT /transactions/:id for a journal entry, expense, transfer or
   * deposit; PUT /bills/:id, /vendor-credits/:id, /checks/:id) may send a stored line (same account, debit and credit) or a
   * stored document amount back unchanged; Duplicate and the recurring copy of a stored document carry its amounts. A new
   * or changed sub-cent amount is refused as above. Paying such a bill in server mode: a whole-cent payment that leaves less
   * than a cent writes that remainder off to the bill discount account (DISCOUNT_ACCOUNT_REQUIRED without one; discountTotal
   * includes it) and the bill closes; the bank line stays whole cents. Desktop mode keeps the strict rule.
   */
  'whole-cent-postings-v1',
  /**
   * MyBooks walkthrough 2026-12-04 (no migration). POST /banking/feed/import takes an optional multipart field moneyOut:
   * "negative" (the file writes money out as a negative amount, as most banks do) flips each amount of the single amount
   * column, since the feed stores money out positive; "positive" keeps them. Omitted keeps them, as before. Anything else
   * is 400 VALIDATION_ERROR. A debit/credit column pair and OFX/QFX files are unchanged.
   */
  'bank-csv-sign-v1',
  /**
   * ClientLedger checkpoint PR-A3 (no migration). (1) Once any compensation reversal is recorded for an action, a forward
   * step of it is 409 MCP_ACTION_MISMATCH {reason: 'compensating'} (at the gate and under the row lock in the posting
   * transaction); compensation calls still pass and a done step still answers MCP_STEP_DONE. (2) POST /mcp-actions/{id}/apply
   * on a row the engine accepted itself (acceptedBy null) whose classes now have Require review on moves it back to waiting
   * (reason text set, audit reason review_on) and answers 409 MCP_ACTION_STATE {status: 'waiting'}. (3) A done ledger step that
   * recorded no entity is undo.cannotUndo {code: 'MCP_UNDO_NO_ENTITY'}; undo/finish never answers undone while one is listed;
   * undo/start with only such steps left is 409 MCP_UNDO_NO_ENTITY {steps}. (4) An agent cannot send email now:
   * POST /invoices|credit-memos|sales-receipts|customer-statements/{id}/email are refused for agents (403 MCP_OFF_LIMITS route;
   * propose 400 MCP_BAD_STEP route); the four /email-later (Outbox) routes stay. (5) A person's X-CL-Action binds only a change
   * of the request's company (header, _company or the fallback company). (6) JSON an agent receives through res.send is
   * redacted; JSON bytes that bypass res.json / res.send are 403 MCP_OFF_LIMITS not_redacted. (7) GET /mcp-actions?status=
   * (comma-separated statuses, not with tab). (8) GET /contacts/{id} and GET /accounts/{id} add createdByAi, createdByAiAt (ISO or
   * null), createdByAiAccepted (a person accepted the creating change) and aiUnreviewed (created by an AI connection and no
   * person-written audit row since), read from the audit trail. (9) DELETE /contacts/{id} of a contact of another company in the
   * tenant is 404 and the contact stays active. (10) Owner 2026-11-30, migration 0296: a proposal with a step that pays, or records a
   * payable or refund to, a contact an AI connection created and no person has saved since (checks, bills, bill payments, vendor
   * credits, /transactions expenses and card charges, customer refunds, bank feed accepts, bill capture enter, document convert, sales
   * tax payments; also a bill such a payment names, or {step:N} in the path of a change that creates a contact) always waits for a person, whatever the
   * review switches say. Actions carry reviewForced: 'contact_email' | 'ai_created_contact' | null (the email rule of mcp-store-v1
   * now names itself too).
   */
  'mcp-pra3-v1',
  /**
   * ClientLedger security PR after A11 (no migration). Two AI connection classes follow the owner's rules: POST
   * /attachments/{id}/link (attaching a document in the app to a record) is edit, not create (Q-333); POST
   * /banking/reconciliations (starting a reconciliation) is edit, and create when its body has serviceCharge or interest
   * present and not null (Q-334: only entering charges is Create). OpenAPI: x-mcp is the class without those fields and
   * x-mcp-create-if lists them ("serviceCharge,interest"); the gate's switch check and a proposed step's class (so its
   * classes and the review hold) use the class of the actual body. Steps proposed before keep the class they were stored with.
   */
  'mcp-classes-v2',
  /**
   * ClientLedger security scope 2 (no migration). Reconciliations keep to the request's company for every caller: one
   * stamped with another company of the tenant, or on a bank account stamped with one, is 404 on start (also from a
   * statementId), read, ticks, header edit, refresh, finish, discard, undo, history, preview, proof, statement matches,
   * sign-offs, the statement-line routes and the reconciliation reports (detail, bank reconciliation summary, which also
   * leaves out bank accounts of other companies, and discrepancy), before any status answer or side effect; a shared bank account (no company)
   * works as before and its charges take the request's company for the charge-account check. AI connections read only
   * their company's and shared records: GET /accounts, /contacts, /items and /banking/statements list those; another
   * company's account, contact or item is 404 by id (also ledger, register, register summary, contact transactions and
   * suggest-account); a register's rows and footer figures are the company's and company-less entries. People's reads
   * are unchanged, and an AI connection's scope=consolidated (a report over every company) is 403 MCP_OFF_LIMITS
   * {reason: company}. PUT/DELETE /price-levels/{id} and DELETE /unit-sets/{id} answer 404 for another company's before the
   * stamp precheck (409 STALE). The MCP accept check sees the banking permission guard again (accept, reject, claim and
   * stop of /banking steps).
   */
  'company-scope-v2',
  /**
   * ClientLedger security scope 3 (no migration). The MCP accept check reads the step where the route's own rule does:
   * a person may accept, reject, claim or stop a proposed bank rule (POST, PUT /practice/conditional-rules: not a
   * client, not read-only, the rules flag on, and the right to author the rule's tier) or document draft (POST, PUT,
   * convert: the right of the draft kind in the body or stored, an edit of a draft made earlier in the same change by
   * its create's kind hint) exactly when they could make that request themselves; a bank-feed accept that files a
   * document draft also needs that draft kind's right and the entry's (as the route). A body that does not decide the
   * rule is refused (fail closed). Bank rules keep to the company: one stamped with another company of the tenant is
   * 404 on edit, delete, promote, demote and fork for every caller, before any 409 STALE, and on reads by id for an AI
   * connection, whose rule list holds its company's and shared rules.
   */
  'mcp-accept-guard-v2',
  /**
   * U-274 (ClientLedger P35.1; migration 0297). QuickBooks Desktop SDK packages as import batches. POST /imports/batches
   * takes kind qbd_sdk (sourceSystem quickbooks_desktop, no sessionIds, options.packageSha256 required; other kinds may
   * not send it). POST /imports/batches/:id/stage {seq (0..1,000,000), sha256, part {type lists|txns|links|controls,
   * rows (1-500 objects; txns rows carry date YYYY-MM-DD)}} -> {batchId, sessionId, seq, duplicate, package {chunks,
   * rowCount, dateFrom, dateTo}} stages a chunk with no file upload into import_rows (row_no = seq) under the batch's
   * package session (kind qbd_sdk_package, made by the first chunk, row_hash = packageSha256); a resend of the same seq
   * with the same chunk (client sha256 and the engine's canonical-JSON digest) is answered again with duplicate true,
   * another chunk under a used seq is 409 IMPORT_STAGE_CONFLICT; 409 IMPORT_BATCH_KIND_MISMATCH, IMPORT_BATCH_NOT_DRAFT,
   * IMPORT_ALREADY_COMMITTED (create, stage and commit: a committed batch holds the package; undo frees it); 413
   * IMPORT_STAGE_TOO_LARGE above 2 MB. The package's date range counts as a journal file's: 409 IMPORT_PERIOD_OVERLAP
   * against committed journal files and packages (both ways, also at upload), and the commit's closing-date check starts
   * at its first date. Batch session kind may be qbd_sdk_package. The commit of a qbd_sdk batch posts the package once
   * imports-historical-v1 is advertised (before it: 422 IMPORT_KIND_NOT_POSTABLE).
   * GET /imports/company-state?asOf&excludeBatchId -> {asOf, latestPostingDate, balanceSheetNonZero}: the company's
   * posted books outside a batch (a P31 conversion registers no journal dates), for an import's preflight.
   */
  'imports-sdk-v1',
  /**
   * U-275 (ClientLedger P35.1; migration 0298). The external id map of imports: import_external_ids, unique per
   * (company, source system, source scope, source type, source id) -> {entity_kind account|contact|item|tag|tag_group|
   * transaction, entity_id, import_batch_id}. The batch that creates or matches a record writes it in its commit
   * transaction (a key already mapped to the same record is kept, so a second import of the same scope adds nothing; a
   * key whose record is gone is re-pointed; another live record is 409 IMPORT_EXTERNAL_ID_CONFLICT); undo deletes the
   * rows the batch wrote and every row naming a record it deletes (never an undo blocker). GET /imports/external-ids
   * ?sourceSystem&sourceScope&sourceType&sourceId&entityKind&batchId&limit(<=500)&cursor -> {externalIds [{sourceSystem,
   * sourceScope, sourceType, sourceId, entityKind, entityId, importBatchId, createdAt}], nextCursor}: live mappings of
   * the request's company only. A qbd_sdk batch requires options.sourceScope (the QuickBooks company file) and is refused
   * at create, stage and commit (409 IMPORT_ALREADY_COMMITTED {batchId, sessionId null, committedAt, sourceSystem,
   * sourceScope}) while a committed batch of the company holds live transactions mapped from that scope, whatever the
   * package hash. Tenant archives carry the map (entity_id remapped as a polymorphic id).
   */
  'import-external-ids-v1',
  /**
   * U-310 (ClientLedger P35.1; no migration). The import write fence: while an import batch of a company (any kind) is
   * committing or undoing, every other write that posts or changes the company's books is 409 IMPORT_RUNNING {batchId,
   * status} "An import is running for this company. Try again when it has finished.", from every caller (people, LAN
   * workstations, AI connections, scheduled jobs in the engine); reads are never refused. Checked in companyContext for
   * every company-scoped HTTP write the maintenance drain counts (the imports routes keep IMPORT_BUSY), and in
   * checkLockDate for every in-process posting, edit, void, delete, payment, application, reconciliation, sales tax
   * payment and template run. The batch's own job passes. A failed commit, and the engine start or the stale settle of
   * a batch left committing, delete the batch's leftover rows through the batch-row delete (never the undo-blocker check)
   * and mark it failed in one transaction. A qbd_sdk batch needs a company with no transactions (any status): 409
   * IMPORT_COMPANY_NOT_EMPTY at create, at every staged chunk and at commit.
   */
  'imports-fence-v1',
  /**
   * U-276 (ClientLedger P35.1; no migration). The commit of a qbd_sdk batch posts its staged package as history, in
   * the batch job's ONE database transaction (fence, closed-period context, 100,000-transaction cap: 422
   * IMPORT_TOO_MANY_TRANSACTIONS): lists matched or created with external ids; every transaction through the ledger
   * in historical mode (lines as given, no default tags, no costing, numbers kept; invoices, credit memos, sales
   * receipts, payments, deposits, bills, vendor credits and bill payments as documents, every other type a journal
   * entry labelled with its source type, any number of A/R or A/P lines each with its name); voids as void with no
   * lines; zero-amount transactions with their links; applications with discounts and credits used, deposits; open
   * balance and status of each document from its links; explicit sales tax rows on sales documents and paid and
   * adjustment lines on other transactions (each checked against the transaction's Sales Tax Payable effect: 422
   * IMPORT_TAX_ROWS_MISMATCH); inventory asset history to "Inventory before conversion" and opening stock per item at
   * the package's last date from its valuation controls. A refusal fails the batch with {code, rowNumber, part, seq,
   * sourceId} and nothing posted. Staged rows are checked at stage against strict shapes (422 IMPORT_STAGE_ROW_INVALID).
   * DELETE /imports/batches/:id deletes a draft or failed qbd_sdk batch; a qbd_sdk batch is never undone (409
   * IMPORT_UNDO_USE_RESTORE). postTransaction's historical mode outside a qbd_sdk import job of the company is 403
   * IMPORT_HISTORICAL_OUTSIDE_BATCH.
   * Review fixes (same capability, before any release): an account matches by number only when its type and name
   * match too, else by type and name; each company account takes one package account (system-role rows share their
   * system account; else 422 IMPORT_ACCOUNT_CLAIMED). QuickBooks wins the number (owner 2026-12-02): when an unused
   * starter account holds it (no system role, nothing names it, this company's or tenant-shared with no other company
   * in the tenant), that account goes inactive without its number (audited) and the package account takes it
   * (lists.accountsRenumberedStarter); otherwise the package account is made with none (lists.accountsWithoutNumber);
   * accountNumbers {renumberedStarter, withoutNumber} lists their source ids (first 100 each). Contact rows may carry
   * the contact's details (firstName, lastName, email, phone, billing and shipping Line1, Line2, City, State, Zip,
   * Country, vendorAccountNumber, is1099Eligible, notes), written on a contact the commit creates. Items and tags never match one of the batch's own (two with one
   * name: 422 IMPORT_LIST_ROW_INVALID field name; an item's name is its full name, parentRef information only).
   * Sales documents read back as native ones: the head line first, subtotal and tax amount set, a sales receipt's or
   * deposit's total what reached its deposit-to line; optional header.total checked (422
   * IMPORT_HEADER_TOTAL_MISMATCH); a line's lineRole cogs or inventory_relief keeps the source's derived pair off the
   * form and PDF. Deposit links: the source sits in Payments Clearing, deposited whole and once, within the deposit's
   * Payments Clearing credit (422 IMPORT_LINK_DEPOSIT_SOURCE, IMPORT_LINK_DEPOSITED_TWICE, IMPORT_LINK_OVERAPPLIED);
   * a vendor credit deposited is a vendor refund counted in the credit's use. Tax rows need an agency (422
   * IMPORT_TAX_AGENCY_REQUIRED); Sales Tax Payable lines without tax rows are counted (salesTax.linesWithoutTaxRows).
   * List and control refusals come before the 202. Balances are applied once per account at the end of the commit.
   */
  'imports-historical-v1',
  /**
   * U-311 (ClientLedger P35.1; migration 0299). The inventory freeze date: companies.inventory_frozen_through, set by
   * the commit of a qbd_sdk batch to the package's last date (in the commit transaction, so a failed commit leaves
   * none; company data, so a restore of the company brings back the backup's value; carried by tenant archives).
   * Shown read-only as inventoryFrozenThrough (YYYY-MM-DD or null) in GET and PUT /company/settings. Any posting,
   * edit, void or delete that would add or change a stock movement dated on or before it (old or new date) is 409
   * INVENTORY_FROZEN_BEFORE {date} "Stock history up to <date> came from the imported books and can't change. Date
   * this after <date>." (no password lifts it; INVENTORY_PERIOD_CLOSED is checked first and is unchanged); postings
   * without inventory parts are not affected. Imported sales and purchase documents keep their inventory parts on the
   * lines (itemId, quantity, unitPrice) with no stock movement: editing one is the same 409 whatever the new date;
   * a void or delete moves no stock and is allowed. Costing walks never start on or before it, and the tenant-import
   * re-walk keeps the figures of rows on or before it (as for the closing date). The package's opening stock rows
   * post exactly as given: value at quantity 0 stays in the asset (no residual), quantity and value may have opposite
   * signs, and a sold-short opening row is never corrected (a later receipt's correction is on the receipt); U-276's
   * IMPORT_VALUATION_UNSUPPORTED is no longer raised. Per item, the running value equals the inventory asset lines.
   */
  'imports-inventory-freeze-v1',
  /**
   * U-277 (ClientLedger P35.1; no migration). Reconciled status from a staged package: the commit of a qbd_sdk batch
   * writes, per bank account (asset, detail type bank, checking, savings, cash or petty cash) or credit card account
   * (liability, credit_card) with staged lines marked reconciled, ONE completed reconciliation of the company dated
   * the latest reconciled line: beginning balance 0, statement ending balance = cleared balance = the sum of those
   * lines (debit − credit, the reconciliation's GL orientation: a credit card's is usually negative), difference 0,
   * those journal lines cleared. The next reconciliation of the account begins from it, and the register shows the
   * lines reconciled. The account's `reconciled` control (key = the account's sourceId, amount = the same sum, latest
   * asOf per key) must equal it, or the commit fails with 422 IMPORT_RECONCILED_MISMATCH {rowNumber, part controls,
   * field amount} (no control at all: {part controls, field key, sourceId}) and nothing posts. A staged line may carry
   * cleared: true (cleared, not reconciled): it arrives uncleared. Result historical.reconciled {accounts, lines,
   * otherAccountLines (reconciled lines on other kinds of account, left uncleared), clearedNotReconciled}.
   */
  'imports-cleared-v1',
  /**
   * U-309 (ClientLedger P35.1; no migration). The tie-out of a qbd_sdk batch (POST /imports/batches/:id/tieout and
   * /verify answer version 2; P31 kinds keep imports-tieout-v1's): the staged controls against the whole company at every
   * control date (each fiscal year-end from the first date, then the last date L). Required checks: whole_company,
   * trial_balance (every date, trial balance presentation, merged accounts one row, inventory asset accounts with
   * "Inventory before conversion" one group), ar_aging / ap_aging (every date, jobs rolled up), inventory (L, per item
   * quantity and value), open_doc (L, per source transaction id), sales_tax_owed (L, accrual, per agency),
   * sales_tax_unassigned (L), reconciled (per bank or card account), digest (L, per source transaction id: the canonical
   * form of packages/shared/src/utils/import-digest.ts, golden vectors in packages/shared/fixtures/import-digest-golden.json),
   * outside_entries (none dated on or before L). Information: txn_count, cash_pl, info (Sales Tax Payable lines without tax
   * rows, entries not from the import, key sets). Status match | differs | not_supplied per check and date; verify 409
   * TIEOUT_CONTROL_MISSING when a required check was not supplied, TIEOUT_NOT_ZERO while one differs. GET
   * /imports/batches/:id/transactions gains filters check (digest | open_doc | outside_entries), accountId, contactId,
   * lineItemId (a line's item), dateFrom, dateTo, sourceId, and each row its sourceId.
   */
  'imports-tieout-v2',
  /**
   * ClientLedger P35.1 engine review fixes A (no migration). Stage (POST /imports/batches/:id/stage): sha256 must be the
   * SHA-256 of the exact bytes of the body's top-level part value (422 IMPORT_STAGE_HASH_MISMATCH {seq}); the route has
   * its own 2 MiB (+64 KiB envelope) body limit (413 IMPORT_STAGE_TOO_LARGE); a package holds at most 4,000,000 rows and
   * 2 GiB of parts (413 IMPORT_PACKAGE_TOO_LARGE {seq, rowCount, bytes, maxRows, maxBytes}); staged dates (a transaction's
   * or link's date, a control's asOf) are 1900-01-01..today+1y (422 IMPORT_STAGE_DATE_OUT_OF_RANGE {seq, partType, index, field, date, min, max});
   * only the batch's creator or an owner/super admin stages (403 IMPORT_ADMIN_REQUIRED). Commit of a qbd_sdk batch:
   * backupRef required (400 IMPORT_BACKUP_REQUIRED); staged seqs exactly 0..N-1 and, with the optional body package
   * {chunks, chunksSha256 = SHA-256 of the chunks' sha256 hex concatenated in seq order}, N and that hash (422
   * IMPORT_PACKAGE_INCOMPLETE {reason gap|count|hash, chunks, expectedChunks?, missingSeqs?}). GET, commit and DELETE
   * /imports/:id refuse a package session (409 IMPORT_BATCH_KIND_MISMATCH {sessionId, kind, batchId}). Tie-out v2: one
   * run per batch (409 IMPORT_BUSY {batchId, operation tieout}), a statement timeout (503 TIEOUT_TIMEOUT); the drill-down
   * (transactions?check=digest|open_doc) reads the stored tie-out (409 TIEOUT_NOT_RUN when none). A stored batch error
   * keeps only allowlisted detail keys. GET /imports/company-state and /imports/external-ids need read on Bulk Import.
   * The tenant-list import fence runs after the permission guard (accounts, contacts, tags) and guards items too.
   */
  'imports-review-fixes-v2',
  /**
   * ClientLedger P35.1 engine review fixes B (no migration). The package's last date (session dateTo: the opening stock
   * date, the inventory freeze date, the tie-out's last control date; valuation, open_doc and trial-balance controls at
   * the last date use it) is its latest NON-VOID transaction date; a non-void transaction after today (the latest
   * calendar date anywhere, UTC+14) is 422 IMPORT_DATE_IN_FUTURE at stage {seq, partType, index, field, date, today,
   * sourceId} and at the commit's precheck {rowNumber, part, seq, rowInChunk, sourceId, field, date, today}. Commit
   * precheck and job: accountMap "create" on a systemRole account row is 422 IMPORT_ACCOUNT_MAP_SYSTEM_ROLE (row named,
   * field accountMap); two inventory_valuation rows of one item at the last date are 422 IMPORT_DUPLICATE_SOURCE_ID
   * (part controls, field key). An imported A/R application in its own payment (no inRef, or inRef = fromRef) dated
   * the payment's date is that payment's own (applied_date null); any other is dated its link date, which must be on or
   * after both documents (422 IMPORT_LINK_DATE). A vendor refund's deposit A/P line carries the vendor credit
   * (source_transaction_id). A commit or undo rolled back by a deadlock, a lock timeout or the import fence not freeing
   * in time is stored as IMPORT_RETRY (status 409, details {retryable: true}): commit again. The import fence is a lock:
   * a posting of a company while its commit or undo job runs is 409 IMPORT_RUNNING (details may be {} when no batch is
   * marked). returnOf naming an imported sale is 409 INVENTORY_RETURN_IMPORTED {lineIndex, transactionId}. A matched
   * contact made "both" is audited. The digest rules are documented (packages/shared/src/utils/import-digest.ts) with
   * golden "rule:" cases appended to packages/shared/fixtures/import-digest-golden.json (format unchanged).
   */
  'imports-review-fixes-v3',
  /**
   * U-05 E5b (ClientLedger P35.1; no migration). Safe company delete: POST /api/v1/tenants/{id}/delete {confirmName,
   * archive: {path, sha256}, passphrase, closingPassword?} -> 200 {tenantId, archiveId, archiveSha256, deletedAt,
   * deletedRows: {table: n}, accessRowsRemoved, filesPending}. Desktop host app only (path on the engine's disk; LAN: host
   * only); the owner of the company or a super admin, never an AI connection (403 TENANT_OWNER_REQUIRED /
   * AGENT_NOT_ALLOWED). The engine re-hashes the backup (422 ARCHIVE_HASH_MISMATCH), opens and verifies every part with
   * the passphrase (the import's codes), and needs it to be a full backup of this company (409 ARCHIVE_NOT_ELIGIBLE
   * {reasons, warningCodes?, serverFeatureTables?}) made by this schema whose fingerprint (rows, digests, trial balance)
   * equals the live company under table locks (409 ARCHIVE_STALE {reason: schema|changed, tables?}). Refusals: 409
   * WORKSPACE_TENANT, SWITCH_TENANT_FIRST (the caller's session company), LAST_COMPANY, USERS_HOMED_IN_TENANT,
   * IMPORT_RUNNING (a commit or undo), TENANT_BUSY (a backup job; {reason: 'in-flight'} requests, 'jobs-running'
   * background jobs that outlast the 5 s drain, 'locks' busy tables: taken NOWAIT and retried briefly, never waited on),
   * 503 MAINTENANCE (another session's hold; the holder may delete), 422 CONFIRM_NAME_MISMATCH (trimmed,
   * case-sensitive), 403 CLOSING_PASSWORD_REQUIRED / CLOSING_PASSWORD_INVALID (any company of it with a closing-date
   * password; wrong ones count toward the per-user closing-password limit every posting route shares: 429
   * CLOSING_PASSWORD_RATE_LIMIT after 10 in 15 minutes; no other refusal counts). A backup saved in the company's own
   * upload folders is refused (409 ARCHIVE_NOT_ELIGIBLE {reasons: ['archive-in-company-folder']}); the backup is hashed
   * from one handle held until COMMIT and a file changed or replaced at the path meanwhile is 422 ARCHIVE_HASH_MISMATCH.
   * The hold, the jobs and the closing-date password are checked again under the locks. One transaction over every
   * table with tenant_id (read from the catalog), the child tables, cross-tenant columns and access rows; users are
   * never deleted; any failure changes nothing (500 DELETE_INCOMPLETE). An error reported by COMMIT is settled by the
   * tenants row (gone: 200); when it can't be read, 500 DELETE_INCOMPLETE {reason: 'commit-unknown'} and the sweep
   * finishes or undoes it. While it runs the company is fenced (its sessions 409 TENANT_BUSY); afterwards 409
   * TENANT_DELETED, across restarts too (the deleted ids are kept in UPLOAD_DIR/.tenant-deletes/deleted-tenants.json),
   * and the change feed epoch rotates. Files go after commit, never through a symlink or junction out of the company's
   * folders (its legacy <domain>/<id>/ folders included); a marker lets the sweep finish (filesPending > 0 then);
   * backup files are never removed. A correct archive passphrase no longer clears earlier wrong ones (all archive
   * routes).
   * Audited as tenant_delete in the workspace: ids, archive and row counts, never a name or an amount.
   */
  'tenant-delete-v1',
  /**
   * ClientLedger P35.1 QA F11 (no migration). A transaction a history import posted (source import_historical, U-276)
   * keeps its posting. PUT /invoices/:id, /credit-memos/:id, /sales-receipts/:id, /bills/:id, /vendor-credits/:id,
   * /payments/:id and /transactions/:id (journal_entry, deposit) take a header-only edit: the body sends the document
   * back as its GET reads it (same date, contact, posting header fields: terms, due date, sales tax and no
   * useCurrentRates, deposit-to account, payment amount and applications; the same form lines
   * in order: account (or the same itemId with accountId left out), itemId, amount (bills, credits, deposits; debit and
   * credit on an entry) or quantity (left out = 1) and unitPrice (a line stored without either: quantity 1 and
   * unitPrice = its amount), description (left out = none), and tax code, taxable, taxRate, name, service date, unit
   * and deposit source when sent; numbers compare as decimals). The form lines are every line but the head
   * (A/R, A/P, deposit-to), Sales Tax Payable and derived (lineRole) lines. Then only header fields are written: memo,
   * number or reference (txnNumber, vendorInvoiceNumber, refNo), customerMessage, poNumber, internalNotes,
   * hideZeroLines, layoutId, printLater, paymentMethod (receipt), billReceived, isAdjusting, and tags: tags are
   * reporting only, so line tagId and header tagIds that differ are written (left out: kept), also through
   * POST /transactions/bulk-update setTagId and the tag routes. A paid invoice takes the edit too; expectedUpdatedAt
   * is checked (409 STALE). Every journal line amount, tax
   * row, cost of goods pair, total, balance, term and application stays as imported, nothing is recomputed (the
   * closing date still applies, audited). Any other edit is 409 IMPORT_HISTORICAL_LOCKED {transactionId, changed[]}
   * "This entry came from your QuickBooks history. You can change its memo and reference; to change amounts, void it
   * and enter a new one." (409 INVENTORY_FROZEN_BEFORE {date} as before for a document with inventory parts inside the
   * freeze date); every other edit path (checks, expenses, transfers, PUT /transactions/:id cash_sale) is 409 too;
   * POST /transactions/bulk-update skips them with reason import_historical for a category, source-account or payee
   * change. Void
   * and delete are unchanged. Read-back: GET /invoices/:id, /credit-memos/:id and /sales-receipts/:id add
   * salesTaxRows [{salesTaxId, taxItemId, taxItemName, agencyId, agencyContactId, agencyName, rate, base, tax, taxCodeId}] (the
   * posted sale rows, 4 places; negative on a credit memo), and an imported document with no sales tax of its own
   * whose rows all name one reports it as salesTax (its members' rates and tax). subtotal, taxAmount, total and
   * balanceDue are the posted figures. Every GET /:id record (invoice, credit memo, sales receipt, payment, bill
   * payment, bill, vendor credit, /transactions/:id) reports source (import_historical, else null).
   */
  'imports-historical-edit-v1',
  /**
   * U-320 (part; ClientLedger P35.1b E1): checks and card charges import as typed documents. A staged txns row may be
   * type expense: its head is its credit (or 0.00) line on a bank account (asset, a bank detail type) or a credit card
   * (liability, detail credit_card): the one on header.payFromRef's account when staged, else the only such line,
   * else the only one of them with an amount;
   * posted last as the native check and expense writers put it; its total is what left that account (-head;
   * header.total, when staged, must equal it: 422 IMPORT_HEADER_TOTAL_MISMATCH). An expense whose pay-from line can
   * not be told posts as a journal entry labelled with origType, its lines as given, without check fields (its number,
   * else its check number, is its reference). Its other lines post exactly as staged (a negative line too) and an
   * inventory part keeps its item, quantity and rate (no stock moves; the valuation is the opening stock).
   * header.isCheck: a check (is_check, paymentMethod check); header.checkNumber (an integer, with isCheck only): its
   * number, print status hand_written, never checked for duplicates; each bank account's check counter moves to
   * GREATEST(current, highest imported number + 1) at the end of the commit (a void check's number too, its bank
   * account read from its 0.00 pay-from line; a number at the int4 limit leaves the counter as it is). 422 IMPORT_TYPED_DOC_MISMATCH naming the
   * row for: an Accounts Receivable or Payable line, isCheck paid from a credit card, isCheck, checkNumber or
   * payFromRef on another type, checkNumber without isCheck (payFromRef not staged: 422 IMPORT_REF_MISSING). Edits:
   * PUT /checks/:id (an imported check) and PUT /transactions/:id txnType expense take the header-only edit of
   * imports-historical-edit-v1 (form lines = every line but the pay-from line, none when that was its only line; the
   * native line rules are not applied to the lines sent back): memo, txnNumber (expense), payeeNameOnCheck,
   * payeeAddress, printedMemo, checkNumber (a changed number is checked for duplicates and advances the counter, as on
   * any edit; txnNumber follows it when it held the old number) and tags are written (header tagIds must be this
   * company's or shared, else 400 VALIDATION_ERROR before anything is written; the change is in the audit row);
   * anything else, or printLater true, is 409 IMPORT_HISTORICAL_LOCKED {changed}.
   */
  'imports-historical-expense-v1',
  /**
   * U-330 (ClientLedger P35.1c E1; no migration): more typed history forms. A staged txns row may be type transfer: exactly
   * two non-zero lines, a debit and a credit of the same amount, neither on Accounts Receivable or Payable; posted the
   * debit (to-account) first, as Transfer writes it; total = the debit (header.total, when staged, must equal it: 422
   * IMPORT_HEADER_TOTAL_MISMATCH). Type inventory_adjustment: its part lines keep their item and quantity change (a
   * quantity-only line of 0.00 is kept), asset lines post to "Inventory before conversion" as on every history type,
   * no stock moves; no Accounts Receivable or Payable line. header.billReceived (bill only): false posts an item receipt
   * as a bill not received (in A/P and its open items for its total; Pay Bills refuses it with 409 BILL_NOT_RECEIVED
   * until it is marked received through PUT /bills/:id billReceived true, a header-only edit that meets the closing date
   * as any). header.depositToRef (deposit only): the account it went into; a credit card account makes it a card credit
   * (as Record Card Credit posts it): its one debit (or 0.00) line on the card is the head, posted first, total = it;
   * another account picks its head among that account's lines that could be one (several: the one equal to
   * header.total). 422 IMPORT_TYPED_DOC_MISMATCH naming the row and field on any other shape (billReceived or
   * depositToRef on another type, a card credit without exactly one debit line on its card). A statement charge stages
   * as an invoice (no number when it has none). Edits: PUT /transactions/:id txnType transfer of an imported transfer
   * takes the header-only edit (date, fromAccountId = its credit line, toAccountId = its debit line and amount = its
   * total sent back as stored; memo written); PUT /inventory/adjustments/:id of an imported adjustment likewise (date,
   * adjustmentAccountId and each line's item, quantityChange, valueChange and unit as GET reads them; memo written; no
   * costing runs); anything else is 409 IMPORT_HISTORICAL_LOCKED {changed} (409 INVENTORY_FROZEN_BEFORE {date} for one with an
   * inventory part inside the freeze date, as before). GET /inventory/adjustments/:id of an
   * imported adjustment reports value = its posted value change (it has no stock movement).
   */
  'imports-historical-typed-v2',
  /**
   * ClientLedger P35.1b E0 (Q-360, Q-P351i): a QuickBooks Desktop SDK import with a history cutoff. POST
   * /imports/batches (kind qbd_sdk) takes options.cutoffDate (YYYY-MM-DD), a fiscal year start: day 1 of the batch's
   * fiscalYearStartMonth, else the company's fiscal year start month (else 422 IMPORT_CUTOFF_NOT_FY_START {field,
   * cutoffDate, fiscalYearStartMonth}); another kind refuses it (400). The commit also refuses a package whose last date
   * is before cutoff - 1 (422 IMPORT_CUTOFF_AFTER_LAST {field, cutoffDate, lastDate}). The package stages as any other:
   * opening journal entries dated cutoff - 1, the documents open at cutoff - 1 under their own ids and dates (earlier
   * than the cutoff), in-window payments linked to them, reconciled opening bank lines. The tie-out (v2) then counts its
   * control dates from cutoff - 1 (firstDate = cutoff - 1, cutoffDate reported): every fiscal year-end from cutoff - 1
   * up to before the last date, then the last date, and cutoff - 1 always; no control date before cutoff - 1 is
   * compared or required. open_doc is compared at cutoff - 1 too when the package supplies rows dated then; cash_pl
   * (information) is not_comparable on every date of such a batch.
   */
  'imports-cutoff-v1',
  /**
   * U-315 (ClientLedger P35.1b E2): digest version 2. POST /imports/batches (kind qbd_sdk) takes options.digestVersion
   * 1 | 2 (absent = 1, stored on the batch; another kind refuses it, 400). A version 2 batch's digest controls are
   * importDigestCanonicalV2 (packages/shared/src/utils/import-digest.ts; golden casesV2 in
   * packages/shared/fixtures/import-digest-golden.json): "v2|" and each line "account,name,class,item,qty,amount,
   * reconciled", item = the key set of the item posted on the line ("" when none), qty = the posted quantity, trim_scale
   * ("" when none). The tie-out's digest check compares the batch's version (TieoutV2.digestVersion); version 2's key
   * sets come from this batch's external id rows (a record it has none for, its keys kept from an earlier batch of the
   * scope, takes the scope's rows). A batch with no digestVersion (every one staged before it) compares version 1
   * exactly as before.
   */
  'imports-digest-v2',
  /**
   * U-331 (ClientLedger P35.1c E2; no migration): digest version 3 and the purchase-line name rule (Q-P351bd). POST
   * /imports/batches (kind qbd_sdk) takes options.digestVersion 3. Its commit posts with no contact every line that is
   * not on Accounts Receivable or Payable, of a bill (an item receipt too), vendor credit, expense (check or card
   * charge) or card credit (a deposit whose header.depositToRef is a credit card account), whose staged contactRef is
   * the row's own contactRef (the same source id, compared before jobs fold into their customer: a job is kept, and so
   * is another customer). So a vendor is never repeated as its lines' customer, and a check to a customer loses that
   * customer on its own lines. Journal entries (fallbacks included) and sales documents are unchanged. Its digest
   * controls are importDigestCanonicalV3 (version 2's line format with the prefix "v3|", the rule applied; golden
   * casesV3 in packages/shared/fixtures/import-digest-golden.json) and the tie-out compares them (TieoutV2.digestVersion
   * 3). Version 1 and 2 batches post and compare exactly as before.
   */
  'imports-digest-v3',
  /**
   * U-332 (ClientLedger P35.1c E3; no migration): per-movement inventory history from an import. POST /imports/batches
   * (kind qbd_sdk) takes options.inventoryHistory true (never with cutoffDate: 400). Its controls may carry
   * inventory_movement rows: asOf = the movement date (on or before the last date), key = the part's sourceId,
   * parentKey = the transaction's sourceId, quantity = the signed quantity change, amount = the signed value change
   * (whole cents); several rows of one (transaction, item) are summed. The commit writes them as stock-ledger rows
   * (inventory_movements) on their posted transactions: value given, no correction, no residual, kind by the posted
   * type and the quantity's sign (fallback journal entries: adjust_qty, or adjust_value at quantity 0), running
   * quantity, value and last cost in the engine's position order (date, the transaction's created_at, its id). An
   * unknown or void transaction, an item that is not an inventory part of the package, or a date after the last date
   * is 422 IMPORT_MOVEMENT_UNRESOLVED {part controls, field parentKey | key | asOf}. At every date the package gives
   * inventory_valuation rows, each part's running quantity and value must equal them (a part left out: 0 and 0.00),
   * else 422 IMPORT_VALUATION_MISMATCH {asOf}. The opening stock at the last date is then GL only: one journal entry per
   * 500 parts dated the last date (no source id, so outside the digest), a line per part with a value on its inventory
   * asset account (the part named, no quantity, no movement) and the offset on "Inventory before conversion": the
   * ledger is the same as without history at every date; its part lines keep it frozen (edits, void and delete 409
   * INVENTORY_FROZEN_BEFORE). A history document with movement rows is inside the freeze as any stock document: void and
   * delete are 409 INVENTORY_FROZEN_BEFORE (a batch without the option is unchanged: its documents have no rows);
   * header-only edits (U-322) run no costing. The freeze date (U-311), INVENTORY_RETURN_IMPORTED (now also for a sale whose row is a
   * history row) and costing after the last date (seeded from the last history row) are unchanged. GET
   * /inventory/reports valuation summary before the freeze date of a company with history rows compares the
   * valuation with the inventory asset accounts and "Inventory before conversion" together as one accounts row. The
   * tie-out's inventory check of such a batch compares every control date. Result historical.inventoryHistory
   * {movements, valuationDates} (null without the option). Note for U-331 (imports-digest-v3): a check or card charge
   * whose pay-from line can not be told posts as a journal entry, so its lines keep their names (the rule follows the
   * posted type).
   */
  'imports-inventory-history-v1',
  /**
   * U-333 (ClientLedger P35.1c E4; no migration): the cash-basis check can gate verify. POST /imports/batches (kind
   * qbd_sdk only; else 400) takes options.cashBasisCheck true: the tie-out's cash_pl check (cash-basis profit and loss
   * per account, fiscal year to each control date) is then required: a date with no cash_pl rows is not_supplied
   * (TIEOUT_CONTROL_MISSING) and a difference is TIEOUT_NOT_ZERO on verify (409), as for the other required checks.
   * With cutoffDate it stays not_comparable and information only. Without the option nothing changes (information).
   */
  'imports-cash-check-v1',
  /**
   * U-334 (ClientLedger P35.1c; owner 2026-12-10; no migration): on cash basis a journal entry with an A/R or A/P line
   * that payments (or credit memos) are applied to is counted once: its lines are spread over the applications at the
   * payments' dates, scaled by its own A/R (or A/P) amount, as an invoice's or bill's are, and not passed through on its
   * own date; what is not applied stays off cash, as an invoice's unpaid remainder. A journal entry with no
   * applications passes through on its date as before. Every cash-basis report reads the one virtual ledger
   * (cashBasisLinesWith: P&L, balance sheet, report builder, report lens, portal P&L, the trial balance workpaper, the
   * import tie-out's cash_pl). Accrual reports, A/R and A/P aging and open items are unchanged.
   */
  'cash-basis-je-once-v1',
  /**
   * U-335 (ClientLedger P35.1c; owner 2026-12-10 "Match QuickBooks"; no migration): on cash basis an invoice's or
   * credit memo's COGS and inventory lines (line roles cogs, inventory_relief, cost_correction, cost_residual) stay on
   * the document's own date in full, paid or not, as QuickBooks Desktop's cash basis keeps them; its income and tax
   * still follow the payments. Replaces Q-PR4a (they followed settlement: payments, write-offs, applied credit memos).
   * One change in the virtual ledger (cashBasisLinesWith), so every cash-basis report agrees: P&L, balance sheet,
   * report builder, report lens, Report Packs, portal P&L, the trial balance workpaper and the import tie-out's
   * cash_pl. The inventory valuation's basisNote says so. Bills and vendor credits were unchanged (their lines
   * followed their payments; since U-337 cash-basis-held-lines-v1 their inventory and costing lines stay on their
   * date); accrual is untouched.
   */
  'cash-basis-cogs-on-sale-v1',
  /**
   * U-334 fix and U-337 (ClientLedger P35.1c; owner 2026-12-10 "Yes, bill date"; no migration): held lines on cash
   * basis. (1) A settled journal entry (cash-basis-je-once-v1) keeps its balance-sheet lines (bank, card, equity, the
   * other control account) on its own date; only its income and expense lines are spread over its applications,
   * scaled by its A/R amount (its A/P amount when it has no A/R amount). An entry settled only by a credit memo is
   * handled as an invoice is: the credit memo application is not cash, so its income and expense lines stay off cash
   * while its balance-sheet lines (a refund check's bank line) stay on its date, and the cash-basis bank balance is the
   * register's. An entry with both an A/R and an A/P amount spreads its income and expense over its A/R applications
   * only; its A/P applications clear A/P (counted once). (2) A bill's or vendor credit's inventory lines (a line naming
   * an inventory part, or on an inventory asset account) stay on its date, as QuickBooks Desktop keeps them, and its
   * costing lines likewise; its expense lines still follow its payments (or a vendor refund). A vendor credit applied
   * to a bill (in a bill payment) when either holds lines settles both at the payment's date, as cash would: the
   * expense lines net (bill 300.00 less credit 50.00) and A/P clears; with neither holding lines the application is
   * still not recognised (no cash moved). Each held amount sits on
   * the document's control account (A/R or A/P) from its date until the applications clear it. One change in the
   * virtual ledger (cashBasisLinesWith), so every cash-basis report agrees. The 1099 report scales a journal entry
   * paid by bill payments by its A/P amount (not its total) and counts only its income and expense lines. Accrual,
   * aging and open items are unchanged.
   */
  'cash-basis-held-lines-v1',
  /**
   * ClientLedger P37 security M4 (no migration, no route or response change). An agent principal (an AI / MCP
   * connection, users.user_type 'agent', authenticated by its API key) never holds `sensitive_accounts` (or any other
   * elevated right) from its role or a permission template: not as a bookkeeper with no permission row, not as an
   * accountant (or a legacy owner agent, checked as one). Only an explicit override on its user_permissions row
   * (PUT /company/users/{agentId}/permissions {overrides: {sensitive_accounts: 'view'}}) grants it, and only when its
   * role would hold the right otherwise (a View-only agent never does). Note: a row with no template moves a
   * bookkeeper onto the template path (every right it does not list is none); give an accountant agent the override,
   * or a bookkeeper agent a template plus the override. Without the right the agent sees exactly what a person
   * without it sees (sensitive-accounts-v1): marked accounts and their lines left out of lists, registers, searches
   * and converted reports, 404 on a hidden account's routes, 403 SENSITIVE_ACCOUNT on a transaction touching one,
   * 403 SENSITIVE_HIDDEN on unconverted report families, and a write touching one (an accepted MCP step included) is
   * 403 SENSITIVE_ACCOUNT. People are unchanged.
   */
  'agent-sensitive-accounts-v1',
  /**
   * U-316 (ClientLedger P35.1b E3; no migration). The opening reconciliation of a staged package (imports-cleared-v1)
   * takes the source's last bank statement date: a `reconciled` controls row may carry statementDate (YYYY-MM-DD; the
   * latest asOf per key counts). The account's opening reconciliation is dated
   * it (else, as before, the latest reconciled line); its amounts are unchanged (beginning 0, ending = the sum of the
   * reconciled lines), so the next reconciliation begins from that balance after that date. A later control of the key
   * without statementDate keeps the date an earlier one gave; accounts merged into one are dated the latest date given,
   * each checked against its own source account's reconciled lines. A statementDate on an account that is not a bank
   * or card, or that has no reconciled lines, is ignored. A statementDate before the latest reconciled line of its
   * source account or after the package's last date, or on another kind of control, fails the commit with 422
   * IMPORT_RECONCILED_DATE {rowNumber, part controls, field statementDate, statementDate?,
   * latestLineDate?, lastDate?} and nothing posts. Result historical.reconciled gains statementDates (the accounts
   * dated from one).
   */
  'imports-cleared-v2',
  /**
   * U-317 (ClientLedger P35.1b E4; no migration). A later import of the same source scope reuses the list records an
   * earlier one mapped: at the commit of a qbd_sdk batch, an account (not a system-role row, not one the batch's
   * accountMap names), contact, item, tag or tag group row whose (sourceType, sourceId) is in import_external_ids for
   * the batch's source system and scope, mapped to a live record of that kind of this company (or shared), lands on that
   * record before any number or name match: a record renamed in the source or in the books stays one record, and keeps
   * its own name. A mapping whose record is gone falls back to the name match as before (the key then names the new
   * record: externalIds.replaced). A mapped account of another type than the row's (accountType), or a mapped tag
   * in another group than the row's (groupRef), is 422 IMPORT_LIST_ROW_INVALID naming the row and field; two rows
   * landing on one mapped record are 422 (IMPORT_ACCOUNT_CLAIMED for accounts, IMPORT_LIST_ROW_INVALID field
   * sourceId otherwise). A number or name match never takes a record mapped to a key of the scope (a new
   * source record with a mapped record's old name becomes a record of its own; an item, whose name is unique, is 422
   * IMPORT_LIST_ROW_INVALID {field name}). An accountMap entry (an account or "create") on a key mapped to another
   * live account still fails the commit with 409 IMPORT_EXTERNAL_ID_CONFLICT, as before. Counted in result historical.lists: matchedByExternalId (all) and
   * accountsMatchedByExternalId, contactsMatchedByExternalId, itemsMatchedByExternalId, tagsMatchedByExternalId,
   * tagGroupsMatchedByExternalId (a reused account or contact also counts in accountsMatched or contactsMatched).
   * Read the map beforehand with GET /imports/external-ids?sourceSystem=&sourceScope= (import-external-ids-v1).
   */
  'import-external-ids-v2',
  /**
   * U-318 (ClientLedger P35.1b E5; no migration). Personal data in staged packages. When the commit of a qbd_sdk batch
   * succeeds, in its transaction, every staged `contact` list row keeps only kind, sourceType, sourceId, active,
   * contactType, displayName, taxAgency and termsRef: company name, the contact person, email, phone, addresses, the
   * vendor's account number, 1099 and notes leave the package (the contact records keep their own). Job and name rows
   * carry no details and stay as staged, so the tie-out and its drill-down still name people. Result
   * historical.stagedDetailsCleared {contacts, chunks}; one audit row (import_batch update, counts only). A failed
   * commit clears nothing. A cleared chunk keeps its staged sha256 and digest (they no longer match its rows; nothing
   * reads them after a commit). The engine's start-up recovery sweep (at every engine start, after interrupted batches
   * are settled; a batch that can not be deleted is logged and left for the next start) also deletes every qbd_sdk batch still draft or failed whose
   * last change is older than 30 days, with its package session and staged chunks, as DELETE /imports/batches/:id
   * does (audited per batch: import_batch delete, reason expired, counts only).
   */
  'imports-staged-pii-v1',
  /** A new or changed closing-date password needs at least 12 characters; an older shorter one still unlocks a closed period. */
  'closing-password-min-12',
  /**
   * ClientLedger P37 (Q-SECe; no migration). A company backup carries the AI connection setup: the tenant archive
   * (POST /tenant-export, /backup) now includes mcp_settings (the switches and Require review), mcp_connections,
   * mcp_actions (Activity, every status) and their mcp_action_steps and mcp_action_reversals; agent users travel
   * with the access rows as before. Never the keys: api_keys stays out, so no connection can act after a restore.
   * A transfer file (transfer: true) leaves all five out (manifest omitted), as it does AI chat history: the
   * accountant's company starts with AI connections off. Import (restore): an agent user (user_type 'agent') is
   * never matched by email, and no existing agent is ever matched (a person row with an agent's address is
   * ARCHIVE_CORRUPT); it is created under its connection's new id with a new agent-<uuid>@agents.invalid address, so a restore beside the company it came from gets connections of its own. In the
   * import transaction, after verification: accepted | applying -> interrupted (audit reason restore), a removal
   * still pending finishes (revoking cleared), undoing -> undo_partial, every connection gets needsConfirm true (audit
   * mcp_connection update reason restore), each waiting / claimed / interrupted proposal is rebuilt from its remapped
   * steps with the propose validator (steps, classes, refIds, accountIds, payload SHA-256); one that does not rebuild
   * to its stored payload is rejected (reason restore_mismatch; it stays interrupted when part of it is in the books),
   * and mcp_settings.generation rises. The desktop sees it as before: GET /mcp-connections rows needsConfirm true;
   * the agent gate answers 403 MCP_OFF {reason: unconfirmed}; an Admin confirms with POST /mcp-connections/{id}/confirm
   * (a new key, returned once). POST /mcp-actions/after-restore stays and is harmless after such an import. An
   * archive made before this capability holds no mcp tables: the restored company starts with MCP off, as before.
   * An engine without this capability refuses an archive made with it (ARCHIVE_TABLE_UNKNOWN mcp_*).
   */
  'mcp-backup-v1',
  /**
   * ClientLedger P37 (Q-P37fb4; migration 0304_session_secret_generation, additive + rollback). Each session row
   * records a fingerprint of the JWT_SECRET it was issued under (sessions.secret_fp: HMAC-SHA256 of a fixed label keyed
   * with the secret; the secret is never stored). POST /auth/refresh with a row from another secret is 401
   * SESSION_SECRET_CHANGED and the row is spent, as every refused refresh. So once JWT_SECRET changes (the desktop moves
   * it on after a full database restore) neither earlier access tokens nor earlier refresh tokens work, including a
   * refresh token whose row came back with the restore. Sign-in, refresh and switch-tenant stamp the row; rows from
   * before 0304 (NULL) still refresh once and their rotated row is stamped. Desktop start option
   * CL_REVOKE_SESSIONS_ON_START=1 (set it only on the first engine start after a full database restore): the preflight
   * deletes every session row in the database (all tenants) before the engine serves requests and logs one line
   * {event: sessions_revoked, reason, count}; a failure is fatal SESSIONS_REVOKE_FAILED (exit 78); ignored in server
   * mode. That also ends rows a backup from an engine without this capability holds (no fingerprint), which would
   * otherwise refresh until they expire (7 days). Without the option a stale row still shows in GET /desktop/sessions
   * and counts toward MAX_SESSIONS_PER_USER until it is used or expires. With an unchanged
   * secret (the server) nothing changes; a server operator who rotates JWT_SECRET now signs everyone out at their
   * next refresh (before, only access tokens were refused). Switch-tenant treats a prior refresh token from another
   * secret as absent (its chain and auth time are not carried on; the row is still deleted). API keys (agent keys) and MCP OAuth tokens are not sessions: unchanged.
   * CL_REVOKE_SESSIONS_ON_START also removes the main Admin's link to a firm (portal-reset-v1), in the same transaction.
   */
  'session-secret-generation-v1',
  /**
   * ClientLedger P44 (U-336; no migration: item options are JSON). Report packs take memorized reports. GET /reports/catalog
   * lists `memorized-report` (kind document, options.memorized). Its item options: definitionId (a live report_definitions row
   * of the pack's company; required on that section, else 400 PACK_UNKNOWN_DEFINITION {index}, also for a deleted, unknown or
   * other-company id) and ownPeriod (keep the report's own dates); either on any other section is 400 VALIDATION_ERROR. GET,
   * POST, PUT and duplicate replies: every item carries `missing` (true for a memorized-report item whose saved report was
   * deleted since). PUT /reports/packs/:id takes expectedUpdatedAt and DELETE takes ?expectedUpdatedAt (optional; required in
   * LAN mode, stale(updatedAt)): 409 STALE {updatedAt} when the pack changed since; PUT's check, update and item replace are one
   * transaction and updatedAt moves on by at least 1 ms. Pack CRUD and the catalog serve a viewer with hidden accounts (U-33
   * converted rows; saving an item naming a hidden account is 403 SENSITIVE_ACCOUNT; a stored item naming one is read with
   * hiddenRefs: true and without options.accountId, and the pack can't be replaced, copied or deleted by that viewer, 403
   * SENSITIVE_DEFINITION); runs, run PDFs, templates and letters stay refused. LAN: pack CRUD is a workstation route; runs, worker health and templates stay host-only. Templates leave
   * memorized-report sections out. Tenant archives remap options.definitionId with the report_definitions ids. The engine's
   * own pack runs draw a memorized builder report without period or compare columns (as the requester) and a standard one of
   * the curated table set whose saved options are only basis, dates, collapsed or header (pack period and tag, the saved
   * basis); any other is recorded in errorJson.failures as {reportId, message: "Made in
   * ClientLedger only", label, skipped: true} whatever onError says.
   */
  'report-packs-memorized-v1',
  /**
   * ClientLedger P47a (U-338; migration 0305). Custom fields: GET/POST /custom-fields, GET/PUT/DELETE /custom-fields/:id
   * ({customField: {id, appliesTo customer | vendor | item | line, name, kind text | number | date | yes_no | choice, choices,
   * lineForms, sortOrder, isArchived}}; writes need Company Settings; 15 active per appliesTo, 409 CUSTOM_FIELD_LIMIT /
   * CUSTOM_FIELD_NAME_IN_USE / CUSTOM_FIELD_IN_USE; stale(updatedAt)). Values: customValues {fieldId: value} on contacts
   * (customer / vendor fields by contact type) and items (keys sent set or, null / "", clear; others kept) and on the lines of
   * invoices, sales receipts, credit memos, bills, vendor credits, checks, expenses and journal entries (a line is written as
   * sent). Numbers are decimal strings (12.4), never money; dates YYYY-MM-DD; yes_no booleans; choice one of the choices. An
   * archived field or removed choice keeps stored values, which may be sent back unchanged; else 400 VALIDATION_ERROR
   * {fieldId, path}. A PUT whose lines send no customValues (an older client) keeps the stored values on lines
   * with the same account, debit and credit (each stored line once, in order) and drops the rest with an audit note
   * (custom_values, droppedValues); customValuesComplete: true makes the lines sent exact. On imported history (U-322) line
   * values stay as imported, like amounts (Q-P47p,
   * owner): sent, they must equal the stored ones, else 409 IMPORT_HISTORICAL_LOCKED (changed lines.N.customValues);
   * edits of closed-period transactions need the closing-date password as any edit. Void,
   * delete and reinstate reversals carry them. Report Builder: custom_field filter (in / not_in values, is_none) and
   * group-by with customFieldId on line sources (line fields accrual only, 400 NOT_ON_CASH); saved reports list them as
   * references (deleted = missing). Tenant archives and transfer files carry definitions and values with remapped ids.
   */
  'custom-fields-v1',
  /**
   * ClientLedger P47a (U-342; no migration). PATCH /transactions/:id/dimensions {expectedUpdatedAt (required), tagIds?,
   * lines: [{lineId, tagId?, customValues?}], overrideConfirmed?} (strict): changes only line tags, header-only tags
   * (invoices, sales receipts, credit memos, printed checks) and custom line values, in place, so it works on paid,
   * reconciled, deposited and inventory documents (Q-P47y, Q-P47aj). Never an account, amount, date, contact or line.
   * Types invoice, cash_sale, credit_memo, bill, vendor_credit, expense, journal_entry, deposit (tags only); others 400
   * DIMENSION_EDIT_UNSUPPORTED, AJE 400 TB_AJE_ROUTE; a line outside the form lines GET shows (plus an invoice's billed
   * costs; markups follow their cost) 400. Closing date of the document's date with the password; stale 409 STALE;
   * imported history: tags written, customValues 409 IMPORT_HISTORICAL_LOCKED. Permission of the stored type. Audited
   * (via dimension_edit). Derived costing lines take the tag of their movement's lowest line_order item line, also on a
   * costing re-walk. Response 200 {transaction}.
   */
  'transaction-dimensions-v1',
  /**
   * ClientLedger P47b (U-340; migration 0306_form_layouts, additive + rollback). Layouts per form type: invoice_templates.form_type
   * (invoice | sales_receipt | credit_memo | statement; existing rows invoice) with one default per company and form type.
   * GET /company/invoice-layouts?formType= (default invoice; a form without layouts gets its "Standard" default, a copy of the
   * invoice default with no design); POST takes formType (never changes) and design; PUT takes design; POST /:id/default makes it
   * the default of its form type; names are unique per company and form type. Layout view adds formType and design.
   * design (shared formDesignSchema, version 1; null = the standard form): title (40), headerFields and columns in print order
   * ({key | customFieldId, shown, label (30), widthTenthsMm}), showShipTo, logoPosition right | center | left | none, accentColor,
   * font sans | serif (IBM Plex), nudge {xTenthsMm, yTenthsMm} (±127, never off the sheet). Money columns (amount, openAmount,
   * balance) and required header details always print; at most 8 columns and 5 header details print; widths in tenths of a mm,
   * money no narrower than standard; 400 FORM_DESIGN_INVALID {problems: [{path, code, message}]}. Custom fields by id: a header
   * detail names a customer field, a column a line field shown on that form (else CUSTOM_FIELD_WRONG_SCOPE); an id that isn't the
   * company's is CUSTOM_FIELD_UNKNOWN unless the stored design already had it (deleted since: kept, not printed); archived ones
   * are kept, don't print and don't count toward the limits. Unknown keys are 400 (clients drop keys they don't know). A design is kept in step with columns / showShipTo / showPoNumber / showTerms /
   * accentColor both ways, so older clients read and write what prints. layoutId: invoices take invoice layouts; sales receipts
   * and credit memos their own form's or (as before) an invoice layout; POST /customer-statement-runs takes layoutId (a statement
   * layout; null = the statement default), stored per statement and returned as layoutId. Any other is 400
   * INVOICE_LAYOUT_WRONG_FORM. A document without its own layout prints with its form's default, else the invoice default. New
   * sales receipts and credit memos take the client's default invoice layout only while the company has no layout of their form.
   * The engine's invoice and sales receipt PDF honours the design (title, details, columns, order, labels, custom field values, font family, nudge;
   * it prints no logo, as before); credit memos and statements are printed by the client. Tenant archives and transfer files carry form types, designs
   * (custom field ids remapped) and statement layouts.
   */
  'form-layouts-v2',
  /**
   * ClientLedger P47a (U-339; migration 0307_item_groups, additive + rollback; items_item_type_ck widened). Item kind
   * group with members [{itemId, quantity}] (1 to 50 service, non_inventory, other_charge or inventory_part items, one
   * level; the list replaces on PUT) and printMembers (the default). A line on an invoice, sales receipt or credit memo
   * may carry group {key 1-32767, role header | member}; the header names the group item (a $0 line, unitPriceSource
   * group, never taxed) with groupQuantity and printMembers (a snapshot; omitted: the item's default); members follow it
   * under the same key and are priced like any other line; a discount right under a group takes groupAmount. Preview and GET
   * return on each header groupAmount and groupRate (null unless exact to 4 places). A bad structure is 400 GROUP_INVALID
   * {key, reason}; groups on any other type 400 GROUP_NOT_ALLOWED. Fail-closed: a full edit of a document with group
   * lines that sends none is 409 GROUP_LINES_MISSING {keys} unless groupLinesComplete: true. A kind move to or from group
   * while lines name the item, or a member becoming a group, discount or subtotal, is 409 ITEM_IN_USE. Copies keep groups.
   */
  'item-groups-v1',
  /**
   * ClientLedger P47c (U-35; migration 0308_projects, additive + rollback). Projects under customers:
   * /projects {customerId, name (unique per customer), status not_started | in_progress | on_hold | done, projectTypeId,
   * startDate, endDate, description, isActive} and the company list /project-types, under the contacts right. Sales documents
   * (invoice, sales receipt, credit memo) carry one header projectId, stamped on every line (a differing line projectId is 400
   * PROJECT_MISMATCH); other documents (bill, vendor credit, check, card charge, deposit, journal entry, AJE) take
   * lines[].projectId on lines that name a customer. A project line with no contact takes the project's customer; another
   * customer is 400 PROJECT_CUSTOMER_MISMATCH. A new inactive project is 400 PROJECT_INACTIVE; edits and copies that keep it
   * pass. Keep rule (owner, as custom values): an edit that sends no projectId on any line (and no projectsComplete: true)
   * keeps the stored projects: a sales document keeps its header project on every line (dropped, audited, when the customer
   * changes); other documents pair billed lines first, then lines with the same account, debit, credit, contact and item, in
   * line order; unpaired stored projects are dropped with one audit row naming them (droppedProjects). An explicit null, or
   * projectsComplete: true, is exact. A billed cost whose new project differs from its invoice's is 400 PROJECT_MISMATCH (no
   * project stays allowed). Derived COGS lines take the project of their part's lowest-line_order item line. A used project
   * can't be deleted or moved to another customer (409 PROJECT_IN_USE); a customer merge moves the source's projects
   * (renamed "Name (2)" on a clash, result moved.projects). Imported history keeps its projects (409
   * IMPORT_HISTORICAL_LOCKED on a change). A bulk payee change or bank-feed rename that would move a sale off its
   * project's customer skips that document (reason 'project'). /billable-costs?projectId=P lists P's and the customer's
   * no-project costs; projectId=none only no-project costs. The dimension edit takes projectId and lines[].projectId.
   */
  'projects-v1',
  /**
   * ClientLedger P47c (U-341, no migration). GET /reports/project-profitability?start_date&end_date&basis: income, COGS,
   * gross profit, expenses and net per project plus "No project", from the same lines as the Profit and Loss on either basis
   * (the cash-basis ledger now carries each source line's project: payment shares of invoice and bill lines, held and costing
   * lines keep theirs; balance-sheet offsets have none), so totals equal the P&L; payment discounts, write-offs and bad debt
   * are under "No project" (footnote, Q-P47ad). GET /reports/unbilled-costs?as_of_date: billable costs dated on or before
   * the date that no posted invoice dated on or before it bills, by customer then project (Q-P47ac; invoices right). Both in
   * the report-pack catalog. Report Builder: group by and filter on `project` (ids; is_none = "No project"), both bases.
   */
  'project-reports-v1',
  /**
   * ClientLedger P47c (U-340a, no migration). Form designs (form-layouts-v2) take the header detail key `project` on
   * invoices, sales receipts and credit memos (statements 400 FORM_DESIGN_INVALID NOT_FOR_FORM); it is never required and
   * counts toward the 5 printed details like any other. The engine's invoice and sales receipt PDF prints it as
   * "Project: <name>" (or its label) from the document's header projectId (projects-v1), the name alone as the customer
   * prints; no project, no detail. Clients without this capability must not send the key (unknown keys are 400).
   */
  'form-layouts-project-v1',
  /**
   * MyBooks Simple Mode / ClientLedger ADD-13 (U-343; migration 0309_simple_mode, additive + rollback).
   * companies.simple_mode (boolean, default false): money in / money out only for the company's business users.
   * The company (GET /company, PUT /company) and its settings (GET / PUT /company/settings) carry `simpleMode`;
   * writing it needs what any company settings write needs (company_settings update) and is audited with the company
   * row. Turning it on also sets accountingMethod to cash in the same update, whatever method the request sends;
   * turning it off leaves the method alone, and the method can be changed back afterwards. Transfer files leave it
   * out (manifest `omitted` lists companies.simple_mode; a transfer file carrying it on is 422 ARCHIVE_CORRUPT), so
   * the accountant always gets the full company; backups keep it. The engine itself restricts nothing on this flag: which callers
   * it limits is the host's Simple Mode policy (simple-mode-policy-v1).
   */
  'simple-mode-v1',
  /**
   * MyBooks Simple Mode / ClientLedger ADD-13 (U-344; no migration). The host registers its Simple Mode policy at
   * startup (registerSimpleModePolicy: exempt callers, blocked kinds, edits block | allow, report slugs or null);
   * nothing registered refuses nothing. On a company with simpleMode on, a caller the policy does not exempt (exempt
   * kinds: super_admin; firm_staff = active firm_admin / firm_staff of the firm assigned to the tenant; api_key = a plain
   * API key, an AI connection key is judged as its user; owner = tenant role owner) gets 403 SIMPLE_MODE_RESTRICTED
   * {details: {kind}} on a write whose kind the policy blocks: every write is classified by the record it makes or
   * changes (services/simple-mode/routes.ts; /transactions by the body's or the stored txnType; a deposit with a
   * sourceTransactionId line or a Payments Clearing line, a bank feed line posted to Payments Clearing and
   * POST /banking/feed/:id/deposit are bank_deposit; feed matches and practice classification approvals and applies are
   * bank_match; trial balance AJEs and practice accruals are journal_entry). A create is always refused; with edits
   * 'block' so is a change, void, delete, send or apply of a stored record of a blocked kind; with edits 'allow' a PUT
   * that changes a transaction into a blocked type is still refused. Reports (`/reports/<slug>`, POST /reports/email by reportKey, the report builder, budgets vs-actual)
   * outside the policy's list are 403 SIMPLE_MODE_RESTRICTED {details: {report}}; report packs are not limited. Reads
   * are never refused. MCP write tools are checked the same way, as the person behind the connection. GET /company
   * adds company.simpleModeRestricted for the caller (false under a policy that refuses nothing). Scheduled and worker postings (no person) are never refused.
   * A desktop host passes its policy in SIMPLE_MODE_POLICY instead (simple-mode-policy-env-v1).
   */
  'simple-mode-policy-v1',
  /**
   * Simple Mode impact (U-346; no migration). GET /company/simple-mode/impact returns {impact: {openInvoices, unpaidBills,
   * activeItems, inventoryItemsOnHand}} for the active company: what Simple Mode would hide from business users, for the
   * confirmation before turning it on. Counts only; nothing changes. Transactions and items with no company count toward
   * every company of the tenant; inventory on hand is per company.
   */
  'simple-mode-impact-v1',
  /**
   * Bank feed line fields (U-350; no migration). POST /banking/feed/accept items and PUT /banking/feed/:id/categorize take
   * `date` (YYYY-MM-DD, a real calendar day) and `checkNumber` (1-9 digits, null = none): the posted entry's date and check
   * number only; the bank line keeps the bank's date and check number (matching, duplicates, reconcile, re-import). The
   * closing date is checked on the posting date (into a closed period needs closingPassword, out of it does not); Undo
   * fingerprints the entry as posted. Not with matchTransactionId (400). `contactId: null` posts with no payee (a staged or
   * suggested one is not used), on accept and categorize. POST /banking/feed/bulk-set-contact `allWaiting: true` (opt-in;
   * without it pending lines only, as before): every waiting line gets the payee (pending: suggested contact; assigned:
   * staged contact), accounts already chosen are kept, a pending line with no account and no staged split gets the payee's
   * account (GET /banking/feed/suggest-account: default 0.95, latest entry 0.80, matchType history; accountsFilled
   * [{id, accountId, source}]). POST /banking/feed/bulk-set-tag is validated (1-500 uuids, tagId uuid | null) and takes
   * `waitingOnly: true` (opt-in): pending lines get the suggested tag, assigned lines the staged tag (both posted by
   * accept), posted / matched / excluded lines are skipped (skipped [{id, reason}]) and never re-tagged.
   * POST /banking/feed/fill-payees {feedItemIds | allPending, bankConnectionId?, dryRun?}: waiting lines with no payee
   * get one from trusted history, else an exact match of the cleaned name to exactly one active contact; never a new
   * contact, never an account or amount ({proposals [{id, contactId, contactName, source: history | name}], filled,
   * scanned, truncated}). POST /banking/feed/clean-names {feedItemIds | allPending, bankConnectionId?, afterId?}: the
   * configured AI provider rewrites waiting lines' descriptions only, 500 a call ({cleaned, unchanged, failures,
   * nextAfterId}); 409 AI_OFF {reason} when AI is off, 502 AI_UNAVAILABLE when every line failed. The built-in name
   * cleaner (services/bank-cleaner.ts, no AI) names lines on import and re-clean after the check payee, cleanup rules and
   * history; it never cuts a name below two words, keeps transfers and check numbers, and is on for a desktop install
   * (FEED_NAME_CLEANER=builtin | legacy overrides; a server keeps the legacy names unless it opts in). Imports and
   * re-cleans never call AI for names on a desktop install. GET /banking/feed `search` also matches the bank's original
   * text (originalDescription), so a reference or code the cleaner dropped still finds the line.
   */
  'feed-fields-v1',
  /**
   * Simple Mode policy from the environment (U-349; no migration). In desktop mode the engine reads SIMPLE_MODE_POLICY
   * at startup, before the preflight: JSON {"exempt": [...], "blocked": [...], "edits": "block" | "allow", "reports":
   * [...] | null} (all four keys, no others; exempt and blocked kinds as in simple-mode-policy-v1) and registers it as
   * the host's Simple Mode policy. Unset or blank: nothing is registered or reset. Anything else (bad JSON, a missing or
   * extra key, an unknown kind) is fatal SIMPLE_MODE_POLICY_INVALID, exit 78, naming the variable. Ignored in server
   * mode, where the host registers its policy in code. A client that needs Simple Mode enforced must see this flag:
   * an older engine ignores the variable and refuses nothing.
   */
  'simple-mode-policy-env-v1',
  /**
   * Chart-of-accounts template read (no migration). GET /api/v1/coa-templates/:slug for any signed-in user:
   * {slug, label, accounts: [{accountNumber, name, accountType, detailType, isSystem, systemTag}]}, the accounts the
   * business type would seed; 404 for an unknown or hidden template (the same slugs /coa-templates/options lists).
   * Read only; the super-admin /admin/coa-templates routes are unchanged. Desktop: also from a workspace session (no
   * company open yet); /coa-templates/ is on the workspace allowlist (desktop/workspace.ts).
   */
  'coa-template-read-v1',
  /**
   * Account import descriptions (no migration; accounts.description exists). POST /api/v1/accounts/import rows take an
   * optional `description` (string or null, the same rule as account create): stored on insert, and with updateExisting
   * written to the matched account when the key is sent (null or blank clears; absent leaves it as it was). GET
   * /api/v1/accounts/export adds a last column, Description.
   */
  'accounts-import-description-v1',
  /**
   * Account merge moves postings and references (U-31; no migration). POST /accounts/merge {sourceId, targetId,
   * closingPassword?} moves the source's journal lines (as they are: a transaction with lines on both accounts keeps
   * them separate) and every record that names it to the target, in one transaction: sub-accounts, company defaults,
   * contacts' default expense account, items, bank rules and feed suggestions, AI history, templates, accruals,
   * payroll mappings, firm TB, tax and statement mappings, client statement layouts, saved reports (report-refs-v1) and document drafts. Budgets
   * of both accounts in the same budget and period are added (exact decimal); a unique mapping the target already has
   * keeps the target's and drops the source's. Both balances are recomputed from posted lines; the source ends inactive
   * with no lines and a zero balance, its name and number unchanged. Closing date as merge-closing-date-v1: 423
   * TB_PERIOD_LOCKED / 403 CLOSING_PASSWORD_INVALID; the audit row (entity account, after.merged_into, moved, dropped,
   * balances, transactions, closedPeriodOverride) is written in the same transaction. Response {account, moved,
   * dropped, transactions, closedPeriodOverride}: moved may add report_definitions.skipped and fs_company_layouts.skipped
   * (a statement line keeps the empty merged account when the layout already places the target), dropped may add
   * tax_est_account_treatment_splits.treatment_id. Keyed by account id: check settings keep the higher next check number
   * and the target's layout; equity roles and other JSON keep the target's entry; id lists name the target once. Budgets
   * holding the source get version + 1 (U-203). Idempotency-Key with idempotency-v1's contract (a replay
   * without a stored reply sends {account} alone). A transaction saved to the
   * source while the merge ran: 409 RETRY, nothing changed. Refusals, before any write: 400 (same account, different types),
   * 400 ACCOUNT_MERGE_COMPANY (one shared and one company account), 400 ACCOUNT_MERGE_REGISTER (a bank or card register
   * with any other kind, either way), 400 ACCOUNT_MERGE_DESCENDANT (the target is under the source), 409
   * ACCOUNT_MERGE_INACTIVE_TARGET (the kept account is inactive), 409 ACCOUNT_MERGE_SYSTEM
   * (either is built in; was 400 for a system source before), 409 ACCOUNT_IN_USE (an inventory source, or an
   * inventory asset account as the target), 409 ACCOUNT_MERGE_RECONCILED {uses} (the source has reconciliations, a
   * bank connection, bank file imports or statements), 409 ACCOUNT_MERGE_FIRM_RULE (a firm-wide rule shared with other
   * clients names the source; the merge writes only this tenant's rows), 409 ACCOUNT_MERGE_SENSITIVE (one hidden, one
   * not), 409 STALE (stamps). Without this flag the route only made the source inactive.
   */
  'account-merge-v1',
  /**
   * Merged accounts are refused (U-356, migration 0314_accounts_merged_into). POST /accounts/merge also sets the
   * source's new `mergedIntoId` (accounts.merged_into_id, a soft reference to the kept account; null on every other
   * account and on accounts merged before this migration) and returns it on the account everywhere an account is read.
   * A merged account takes nothing new: a posting or edit of any transaction (journal entries, invoices, bills, checks,
   * deposits, bill payments, bulk move), a conditional (bank) rule of the tenant (create, update, import), a contact's
   * default expense account, an item account, a company default account, a journal or transaction template line, or a
   * new parent account naming it is 409 ACCOUNT_MERGED, details {accountId (the merged account), mergedInto {id,
   * accountNumber, name}} (accountNumber and name null when the kept account is hidden from the caller, U-33).
   * PUT /accounts/{id} with isActive true on a merged account is 409 ACCOUNT_MERGED too (other edits of it are
   * allowed). An account merged into one that is merged later names the latest kept account. Reads, reports and the
   * audit trail are unchanged. An inactive account that was never merged behaves as before.
   */
  'account-merge-guard-v1',
  /**
   * Bank Feed lines show the account they were accepted with (U-357). GET /banking/feed rows (and every list built on
   * it) add `categoryAccount` {id, accountNumber, name} or null, and `categoryAccountSplit` (boolean). Read from the
   * row's linked entry, never stored: for a categorized or matched row with an entry, the entry's other side is its
   * lines except the row's own bank line (matchedJournalLineId) and any line on the row's bank account, void-reversal
   * and zero lines left out. One account there: categoryAccount names it (accountNumber and name null when it is hidden
   * from the caller, U-33) and categoryAccountSplit is false. Several accounts (a split, an entry with sales tax or
   * fee lines): categoryAccount null and categoryAccountSplit true. Every accept path is covered the same way
   * (categorize, assign and approve, /accept with values, a rule or "Accept all from this rule", bulk categorize and
   * approve, bulk post to suspense, match to an existing entry, transfer (the other bank or card account), deposit),
   * including rows accepted before this capability. A waiting, assigned or excluded row, and a row after Undo or Review
   * again, has null and false. It follows the entry: an edit of the entry's accounts or an account merge shows the
   * account the entry now has; a voided entry keeps showing its accounts (entryVoided says it was voided). An
   * entryChanged row whose entry's bank line was moved to another bank account reads that account as part of the
   * other side (often categoryAccountSplit true) until Review again. No migration.
   */
  'bank-feed-account-v1',
  /**
   * MyBooks owner Q&A 2026-12-03/04 (migration 0312). Suggested Global rules: GET /firms/{firmId}/rule-suggestions (firm
   * staff; limit, offset) analyses, for the firm's active clients the caller works with banking read and RULES_TIERED_V1
   * on, the bank lines a person categorized in the last `months` (one coded line, not voided or changed, not a transfer or
   * to a bank/card or sensitive account, |amount| >= minAmount) and the clients' own Mine/Firm rules. A payee key (1-3 words
   * of the raw bank text) is proposed as descriptor contains <key> and tested with the rule evaluator; a client counts
   * when one account has >= minLines and >= agreementPct of the lines it fires on, or the client has its own rule for the
   * payee. Accounts group by shared system/standard tag of the same type, else by name >= nameMatchPct; a group needs
   * >= minClients. Payees a firm Global rule already catches and dismissed ones are left out. Response: settings,
   * settingsSaved, canEdit, clientsAnalysed, truncated, dismissedCount, suggestions[{id, keyText, condition, accountKey,
   * accountType, tag, referenceName, clientCount, lineCount, clients[{tenantId, accountId, matchedBy, namePercent,
   * matchingLines, agreeingLines, agreementPct, hasRule, ...}]}], total. Firm admin: PUT .../rule-suggestions/settings
   * {minClients 2-50, months 1-36, minLines 1-50, agreementPct 50-100, nameMatchPct 50-100, minAmount}, POST
   * .../rule-suggestions/dismiss {keyText, accountKey}, DELETE .../rule-suggestions/dismissals; each audited.
   */
  'global-rule-suggestions-v1',
  /**
   * MyBooks training pass 2026-12-22 (no migration). POST /banking/feed/undo takes an optional mode: "delete" | "void".
   * Omitted or "delete": unchanged (an entry the feed posted is deleted). "void": that entry is VOIDED instead, in the
   * same transaction: it stays with status void and reversing lines, account balances go back, and every row pointing
   * at it is unlinked and returned to review exactly as in delete mode; undone[].entry is "voided" and reopenedDrafts
   * is empty (a voided entry keeps its documents). FEED_UNDO_CHANGED is not raised in void mode (force is ignored).
   * failures[] as before: FEED_UNDO_RECONCILED, TB_PERIOD_LOCKED (closingPassword / overrideConfirmed as on delete),
   * PAYMENT_BOUNCED, FEED_ITEM_NOT_ACCEPTED. A refusal only the ledger void can see fails the whole call with that
   * error and nothing is undone. Matches and received payments are unlinked in both modes.
   */
  'feed-undo-void-v1',
  /**
   * MyBooks training pass 2026-12-22 (no migration). Bulk Bank Feed posting: a `failures[]` entry of POST
   * /banking/feed/bulk-categorize, /bulk-approve and /bulk-post-to-suspense whose code is TB_PERIOD_LOCKED also carries
   * details {lockDate, canOverride, closingPasswordRequired}, the details a single request gets with its 423, so a
   * caller knows whether to ask for the closing date password or the staff confirmation before sending those items
   * again. No other failure carries details. POST /practice/uncategorized/post-to-suspense takes the same answer as
   * the banking route: closingPassword? / overrideConfirmed?, 403 CLOSING_PASSWORD_INVALID before anything posts, 429
   * CLOSING_PASSWORD_RATE_LIMIT.
   */
  'feed-bulk-closed-details-v1',
  /**
   * MyBooks training pass 2026-12-22 (no migration). Bank connection invites when no mail server / text provider is
   * set up for ANY channel of the invite: POST /plaid/invites, POST /plaid/invites/{id}/resend and POST
   * /plaid/items/{id}/send-repair-invite still create (or renew) the invite and answer {channels: [], notConfigured,
   * delivered: false, link}. `link` is the client's connect link, returned once to the caller to pass on by hand; it
   * is not stored, not listed by GET /plaid/invites and not audited (the audit row has linkShown: true). When anything
   * was delivered there is no `link`. Every answer of the three routes carries delivered: boolean; `channels` lists
   * only real deliveries. The invite's sentVia is "link" while nothing was sent. The automatic repair invite of the
   * sync worker is still skipped when nothing is set up.
   */
  'bank-invite-link-v1',
  /**
   * MyBooks training pass 2026-12-22 (no migration). POST /practice/uncategorized/clear and POST
   * /practice/uncategorized/suggestions/approve take the closed-period answer of POST /practice/uncategorized/post-to-suspense:
   * optional `closingPassword` (403 CLOSING_PASSWORD_INVALID before anything changes, 429 CLOSING_PASSWORD_RATE_LIMIT), or a
   * staff `overrideConfirmed: true` when the company has no closing date password. Before, a transaction dated on or before the
   * closing date was skipped whatever the request carried. Without an answer it still is, and its entry says what would open
   * it: clear `skipped[]` {id, reason: "locked", code: "TB_PERIOD_LOCKED", details: {lockDate, canOverride,
   * closingPasswordRequired}} (inside 422 SUSPENSE_CLEAR_SKIPPED details.skipped when nothing moved); approve `failed[]`
   * {id, reason, code: "TB_PERIOD_LOCKED", details}. An opened transaction writes the usual closing_date_override audit row.
   * POST /transactions/bulk-update is unchanged: it skips a closed-period transaction as `locked`, with no code or details.
   */
  'suspense-closed-period-v1',
  /**
   * MyBooks training pass 2026-12-22 (no migration). Client portal contact invitations when no mail server is set up: POST
   * /practice/portal/contacts (with sendInvite) and POST /practice/portal/contacts/{id}/invite still make the invitation and
   * answer {sent: false, viaStub: true, delivered: false, channels: [], notConfigured: ["email"], link} (inside `invite` on
   * create). `link` is the contact's invitation link, returned once to the caller to pass on by hand; it is not stored, not
   * listed, not logged and not audited (the audit row has linkShown: true), and nothing is written to the console stub. With a
   * mail server set up there is never a `link`, whether or not the send worked. Every answer carries delivered: boolean and
   * `channels` (real deliveries only). Before, both routes answered sent: true, viaStub: true and logged a preview.
   */
  'portal-invite-link-v1',
  /**
   * MyBooks 2026-12-23 (no migration). Owner reset of a forgotten closing date password from a single sign-on session: POST
   * /company/closing-password/reset takes `accountPassword` as optional. It may be left out only when the session chain was
   * started by the host's sign-in extension (AuthExtension.isExtensionSession, the extension's own server-side record; never a
   * request field); the audit row closing_password_reset then has method "sso_session". Left out on any other session: 400
   * ACCOUNT_PASSWORD_REQUIRED (audited as closing_password_failed, context reset_account_password_missing). A password that is
   * sent is checked as before, and the reset stays owner / super admin only. GET /company/closing-password and GET
   * /tb/closing-date answer resetNeedsAccountPassword: boolean (true with no extension registered and in desktop mode).
   */
  'closing-password-reset-sso-v1',
  /**
   * MyBooks 2026-12-23 (no migration). New route POST /practice/uncategorized/set-payee {transactionIds, contactId | null,
   * closingPassword?, overrideConfirmed?}: the header payee of transactions that have an amount in suspense, answering
   * {updated, skipped[]} like POST /transactions/bulk-update. It takes the closed-period answer of POST
   * /practice/uncategorized/clear (suspense-closed-period-v1): a closed-period transaction comes back in skipped[] as {id,
   * reason: "locked", code: "TB_PERIOD_LOCKED", details}, and with the closing date password (403 CLOSING_PASSWORD_INVALID
   * before anything changes) or a staff overrideConfirmed when no password is set its payee is set (closing_date_override
   * audit row). A transaction with no line on the suspense account is skipped as "not_in_suspense". POST
   * /transactions/bulk-update is unchanged.
   */
  'suspense-payee-closed-period-v1',
  /**
   * MyBooks 2026-12-23 (migration 0316: mcp_confirmations, mcp_daily_counts). Practice tools on the server's /mcp endpoint
   * (server only; the desktop has no /mcp route). New token scopes practice_read (view) and practice (changes and client
   * contact; includes view). API keys: 'all' includes both; an accountant key may hold them, a read-only key never. OAuth:
   * GET /oauth/authorize/details adds `practice` {view, changes} (what may be offered) and POST /oauth/authorize takes
   * optional practiceView / practiceChanges booleans; only `true` grants, and a page that sends neither grants no Practice
   * scope. Existing tools and scopes are unchanged. Practice tools also need the feature flag, a staff role other than
   * read-only and the company's AI consent; posting and sending tools preview first and run with a one-time confirm_token.
   * GET and PUT /firms/{firmId}/mcp-access list and switch MCP for managed clients (a result per client); PUT
   * /company/mcp-access {enabled} is the owner's switch; GET /users/me/mcp-connection says what blocks a connection; GET
   * /oauth/apps rows add `active`. The general tools (create_expense, void_transaction, categorize_feed_item and the rest)
   * now answer CLOSE_SIGNED_OFF for a date in a month whose close has both sign-offs, and TB_COMPLETE in a completed year.
   */
  'mcp-practice-v1',
  /**
   * A new recovery key needs the password (ClientLedger; no migration). POST /auth/recovery-key/rotate takes a strict
   * body {password}, the caller's current one, and answers {recoveryKey} as before. A missing password or any other field
   * is 400 VALIDATION_ERROR; there is no form without a body any more. A wrong one is 400 INVALID_CURRENT_PASSWORD with an
   * audit row update user_recovery_key_failed {reason: wrong_password}, and the old key keeps working; it does not count
   * toward the sign-in lockout. 429 RATE_LIMIT after 5 tries per user in 15 minutes, whatever their outcome (was 10). The
   * new key and its audit row are written in one transaction. An open portal reset request is left alone.
   */
  'recovery-key-password-v1',
  /**
   * The main Admin's account in the desktop app (ClientLedger; no migration; the server is unchanged). Refused with 404
   * NOT_AVAILABLE_IN_DESKTOP: POST /admin/users/{id}/toggle-super-admin (the main Admin is set at first run) and, for
   * everyone, POST /auth/passkeys/register/options, register/verify, login/options and login/verify. GET, PUT and DELETE
   * /auth/passkeys/me stay, for one from before. GET /auth/methods answers loginMethods {password: true, magicLink: false,
   * passkey: false} whatever the settings say. No emailed link is made or accepted for a main Admin: POST
   * /auth/forgot-password answers as for an unknown address and sends nothing, POST /auth/reset-password answers 400 as for
   * an unknown token (a link made earlier too), and POST /admin/users/{id}/send-password-reset is 403 SUPER_ADMIN_TARGET.
   * Other people's reset links work as before. POST /admin/users/{id}/reset-password is 403 SUPER_ADMIN_TARGET for a main
   * Admin (CANNOT_TARGET_SELF stays for the caller's own id). A new password, however it is set (change, recovery key,
   * portal reset, admin reset, temporary password, emailed link), deletes the user's passkeys in the same transaction and
   * adds passkeysRemoved: n to its audit row when there were any. It also ends every sign-in from before: POST
   * /auth/switch-tenant and /v2/tenants/switch with the access token of an ended session are 401 SESSION_REVOKED (refresh or
   * sign in again), as every request is (lan-sessions-v1). What was checked against the old password ends with it, also
   * when it is under way: a sign-in is 401 INVALID_CREDENTIALS, POST /auth/tfa/verify, /tfa/verify-recovery and
   * /tfa/send-code with an earlier tfa_token are 401 as for an expired one (no code is used up; also for a user deactivated
   * since), POST /auth/change-password is 400 INVALID_CURRENT_PASSWORD (as for a user deactivated meanwhile) and changes nothing, and a failed sign-in does not
   * count toward the lockout. An emailed reset link sets one password, however many requests use it at once. After a recovery
   * with the recovery key or a reset code the account's sign-in limit (429 ACCOUNT_RATE_LIMIT) starts again.
   * Two-step sign-in (/users/me/tfa) takes the caller's current password (main-admin-list-v1): POST /enable, /disable,
   * /methods/email, /methods/sms, /methods/sms/verify, /methods/totp, /methods/totp/verify and /recovery-codes, and
   * DELETE /methods/email, /methods/sms and /methods/totp, need {password} beside their own fields, else 400 VALIDATION_ERROR; a wrong one is 400 INVALID_CURRENT_PASSWORD with an audit
   * row update user_two_step_password_failed {reason: wrong_password}; 429 RATE_LIMIT after 5 wrong ones in 15 minutes
   * (right ones do not count). The recovery key and a reset code turn it off, with its codes and trusted devices; a password
   * change leaves it on.
   */
  'main-admin-account-v1',
  /**
   * The main Admins of a desktop install (ClientLedger; no migration; the server has neither route). GET /auth/main-admins
   * (session of an active main Admin, else 403 MAIN_ADMIN_REQUIRED; no API keys; no-store) -> {mainAdmins: [{id, email,
   * displayName, isActive, createdAt, isFirst, companies: [{id, name, role}]}], canRemove}: inactive ones too, the first one
   * first; companies are the ones they belong to, by name, which they keep without the right. The first main Admin
   * is the one made at first run: the oldest main Admin whose account was made on this install (one that came with an
   * imported company and is older than the install is after them), then by id. canRemove: the caller is the first one.
   * POST /auth/main-admins/{userId}/remove {password} -> the same shape after it. 403 MAIN_ADMIN_REQUIRED,
   * FIRST_MAIN_ADMIN_REQUIRED; 404 for an unknown user; 409 FIRST_MAIN_ADMIN for the caller's own id; 409 NOT_MAIN_ADMIN;
   * 400 INVALID_CURRENT_PASSWORD (audit row update user_main_admin_removal_failed); 400 VALIDATION_ERROR for a missing
   * password or another field; 429 RATE_LIMIT after 5 tries in 15 minutes, whatever their outcome. In that order, except
   * that the limit and the body come before the person is looked at. An inactive one can be removed. One transaction takes
   * the right away, ends the person's sessions, turns off their API keys and, in every company, the AI connections with a key,
   * switched off or not, that they made or were the last to confirm, by the audit trail (as DELETE
   * /mcp-connections/{id}), removes their link to a firm with an open request (audit row user_portal_reset_link {linked: false, firmId, firmName, reason: "main_admin_removed"}) and writes the audit
   * row update user_super_admin {isSuperAdmin: false, sessionsEnded, keysRevoked, aiConnectionsEnded}. In a company the first main Admin does
   * not belong to, the audit rows of all this have no user and name them in after_data.by. They are
   * then an ordinary user with the companies they belong to, readonly in the workspace as everyone but a main Admin is
   * (POST /admin/users/{id}/set-role leaves that). What they have under way is refused or ended; a sign-in that
   * waits for its second step is completed as an ordinary user. For the first main Admin 409 FIRST_MAIN_ADMIN: deactivating
   * them (POST /admin/users/{id}/toggle-active) and, by anybody else, changing their role, giving them a company or
   * ending their membership of one (POST /admin/users/{id}/set-role, /toggle-tenant-access, /grant-tenant-access with
   * another role or where they have none, PATCH /company/users/{id} with another role, POST
   * /company/users/{id}/deactivate). POST /admin/users/{id}/grant-tenant-access is 409 WORKSPACE_TENANT for the workspace. A full database restore brings back the main Admins, API keys and AI
   * connections of the day of the backup: look at the list after one. In LAN mode
   * both routes are for the host computer only (403 HOST_ONLY).
   */
  'main-admin-list-v1',
];

/**
 * ClientLedger password reset through the firm's page (migration 0317 desktop_portal_reset, additive + rollback).
 * Advertised only while the engine ships a trusted signing key (desktop/portal-reset-keys.ts), so it is not in the
 * list above; without one every route below is 409 PORTAL_RESET_UNAVAILABLE. Desktop only, host only.
 * PUT /auth/portal-reset {firmId, firmName, password} (session of the main Admin, i.e. an active super admin; no API
 * keys): links the install to a firm -> {linked, firmId, firmName, linkedAt}; 403 OWNER_REQUIRED / MAIN_ADMIN_REQUIRED,
 * 400 INVALID_CURRENT_PASSWORD, 429 RATE_LIMIT after 5 tries per 15 minutes. GET answers the same shape (nulls when
 * off); DELETE unlinks (no password; safe to repeat). POST /desktop/portal-reset/request {} (launch token, no session)
 * -> {requestCode, expiresInMinutes: 60, firmName}; 409 PORTAL_RESET_OFF when nothing is linked. A new request replaces
 * the open one. POST /desktop/portal-reset/complete {resetCode, newPassword} -> {recovered: true, email, recoveryKey},
 * with the effects of /desktop/recover-password; 401 RESET_CODE_INVALID for a code that is not right for the open
 * request, 409 RESET_REQUEST_EXPIRED when no request is open (expired, used, cancelled, or the engine was restarted
 * since). Linking, unlinking, deactivating or demoting the user, any change of their password (their own, or one set by
 * an administrator) and the recovery key cancel an open request. The recovery key also removes the user's link, so the
 * person turns it on again afterwards (GET answers linked: false); a completed reset keeps it. The first start after a full
 * database restore (CL_REVOKE_SESSIONS_ON_START) removes the link too. The admin reset, POST
 * /admin/users/:id/reset-password, refuses the caller's own id on the desktop (403 CANNOT_TARGET_SELF; use Change
 * password). Audit rows (update): user_portal_reset_link {linked, firmId, firmName, reason?},
 * user_portal_reset_link_failed, user_portal_reset_request, and user_password_recovery / user_password_recovery_failed
 * with method "portal_reset"; never a code. A link the recovery key removed has reason "recovery_key", one
 * removed after a restore "restore", one of a removed main Admin "main_admin_removed". Links, unlinks and
 * completions are written in the same transaction as the change.
 */
export const PORTAL_RESET_CAPABILITY = 'portal-reset-v1';

/** What GET /desktop/info advertises. */
export function advertisedCapabilities(): string[] {
  return PORTAL_RESET_KEYS.length > 0 ? [...DESKTOP_CAPABILITIES, PORTAL_RESET_CAPABILITY] : [...DESKTOP_CAPABILITIES];
}
