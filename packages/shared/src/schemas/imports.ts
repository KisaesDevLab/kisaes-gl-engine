// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Zod schemas for the bulk-import endpoints. Used by both the API
// route validators and the web hooks (so the wire format is enforced
// in one place and TypeScript types stay aligned).

import { z } from 'zod';

export const importKindSchema = z.enum([
  'coa',
  'contacts',
  'trial_balance',
  'gl_transactions',
  // U-264 (qbd-open-items-v1): A/R and A/P open items as of a date.
  'open_invoices',
  'unpaid_bills',
  // U-265 (qbd-mapping-v1): the item list; inventory on hand and value as of a date.
  'items',
  'inventory_valuation',
  // U-268 (imports-transactions-v1): multi-line invoices, bills and journal entries (Generic).
  'transactions',
]);

export const sourceSystemSchema = z.enum([
  'accounting_power',
  'quickbooks_online',
  'quickbooks_desktop',
  'generic',
]);

export const importStatusSchema = z.enum([
  'uploaded',
  'validated',
  'committing',
  'committed',
  'failed',
  'cancelled',
  // U-261: the batch holding the session was undone.
  'undone',
]);

export const contactKindSchema = z.enum(['customer', 'vendor']);

/** U-265: a contacts upload's list; 'other' (QuickBooks Desktop Other Names) imports as vendors (Q-78). */
export const contactUploadKindSchema = z.enum(['customer', 'vendor', 'other']);

export const tbColumnChoiceSchema = z.enum(['beginning', 'adjusted']);

export const importUploadOptionsSchema = z.object({
  updateExistingCoa: z.boolean().optional(),
  contactKind: contactUploadKindSchema.optional(),
  tbColumn: tbColumnChoiceSchema.optional(),
  /**
   * Required when uploading an Accounting Power trial balance — the
   * file doesn't carry an "as of" date. Validated as ISO YYYY-MM-DD;
   * service layer additionally requires it for AP TB and rejects with
   * IMPORT_BAD_DATE when missing.
   */
  tbReportDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').optional(),
  /** Open items (U-264): the report's as-of date when the file carries none. */
  reportDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').optional(),
});

/**
 * The upload endpoint takes multipart form-data: one `file` part plus
 * these scalar fields. Multer surfaces them on req.body as strings;
 * the route parses `options` from a JSON string.
 */
export const importUploadFieldsSchema = z.object({
  kind: importKindSchema,
  sourceSystem: sourceSystemSchema,
  options: importUploadOptionsSchema.optional(),
});

export const importCommitSchema = z.object({
  /** Validate-only run — returns the same shape but doesn't mutate. */
  dryRun: z.boolean().optional(),
});

// ── Batches (U-261, U-263) ──────────────────────────────────────

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

export const importSessionRoleSchema = z.enum(['post', 'reference']);

/** U-274 (imports-sdk-v1): qbd_sdk, a QuickBooks Desktop SDK package staged in chunks (POST /imports/batches/:id/stage). */
export const importBatchKindSchema = z.enum(['conversion', 'single', 'transactions', 'qbd_sdk']);

/**
 * U-274: the kind of a session in a batch: an upload kind, or qbd_sdk_package (the staged package of a qbd_sdk
 * batch, made by the stage route; never uploaded, so it is not an importKindSchema value).
 */
export const importSessionKindSchema = z.enum([...importKindSchema.options, 'qbd_sdk_package']);

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'Expected a lowercase hex SHA-256');

export const importBatchStatusSchema = z.enum(['draft', 'committing', 'committed', 'failed', 'undoing', 'undone']);

export const importBatchOptionsSchema = z.object({
  /** 1-12; only in a company with no transactions (409 IMPORT_FISCAL_YEAR_LOCKED). */
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
  historyFrom: isoDate.optional(),
  conversionDate: isoDate.optional(),
  /** Refuse the commit unless the company has no transactions (409 IMPORT_COMPANY_NOT_EMPTY). */
  requireEmptyCompany: z.boolean().optional(),
  /**
   * Source account key (the number, else the name: preview.accountMatches[].sourceKey) -> an account id of the
   * company, or "create" (U-265): a chart row of the batch is created as a new account even when the company has
   * one with its name. A key a batch commit can't resolve fails it (422 IMPORT_UNMAPPED_ACCOUNT), never suspense.
   */
  accountMap: z.record(z.string().min(1).max(200), z.union([z.string().uuid(), z.literal('create')])).optional(),
  /** Source class name -> {group?, tag}: journal lines of that class get the tag (in the group), created when missing (U-265). */
  classMap: z.record(z.string().max(200), z.object({ group: z.string().max(100).optional(), tag: z.string().min(1).max(100) })).optional(),
  /**
   * U-274: kind qbd_sdk only, and required there: the SHA-256 of the whole package. A package a committed batch of
   * the company holds is refused (409 IMPORT_ALREADY_COMMITTED) at create, stage and commit; an undo frees it.
   */
  packageSha256: sha256Hex.optional(),
  /**
   * U-275: kind qbd_sdk only, and required there: the source scope of the package's external ids (the QuickBooks
   * company file it was read from). A company already holding committed transactions mapped from this scope refuses
   * another package of it (409 IMPORT_ALREADY_COMMITTED with scope), even when re-extracted with another hash.
   */
  sourceScope: z.string().trim().min(1).max(200).optional(),
  /**
   * imports-cutoff-v1 (ClientLedger P35.1b): kind qbd_sdk only. The package brings history from this date (a fiscal
   * year start: day 1 of the company's fiscal year start month, or of fiscalYearStartMonth when the batch sets it;
   * else 422 IMPORT_CUTOFF_NOT_FY_START), with opening entries and the documents open at cutoff - 1 dated before it.
   * The tie-out's control dates start at cutoff - 1 (not at the first fiscal year-end of the package's first date).
   */
  cutoffDate: isoDate.refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`))
    && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d, 'Not a calendar date').optional(),
  /**
   * U-315 (imports-digest-v2): kind qbd_sdk only. The digest version of the package's digest controls: 1 (the
   * default; absent is 1, as on every batch staged before it) or 2 (each line also carries its item and quantity,
   * importDigestCanonicalV2). Stored on the batch; the tie-out compares that version. U-331 (imports-digest-v3): 3, the
   * version 2 form with the prefix "v3|", and the commit posts the purchase-line name rule (importDigestCanonicalV3):
   * a non-A/R, non-A/P line of a bill, vendor credit, expense or card-credit deposit naming the row's own contactRef
   * posts with no contact.
   */
  digestVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  /**
   * U-332 (imports-inventory-history-v1): kind qbd_sdk only, never with cutoffDate. The package's inventory_movement
   * controls become stock-ledger rows on their posted transactions (the source's own inventory history), checked against
   * its inventory_valuation controls at every date they are given; the opening stock at the last date is then one
   * GL-only journal entry (no stock movement).
   */
  inventoryHistory: z.boolean().optional(),
  /**
   * U-333 (imports-cash-check-v1): kind qbd_sdk only. The tie-out's cash_pl check (cash-basis profit and loss per
   * account, fiscal year to each control date) becomes required: a difference or a date without cash_pl rows blocks
   * verify. With cutoffDate it stays not_comparable and informational.
   */
  cashBasisCheck: z.boolean().optional(),
  /**
   * U-351 (imports-transactions-cash-v1): cash rows (check, deposit, transfer) of a transactions file that match a live
   * entry already in the books (preview.duplicates; matched again in the commit, under the import lock) are not posted;
   * the session result has skipped and skippedRows. Off: they post, except a numbered check whose number is used
   * (422 IMPORT_CHECK_NUMBER_USED).
   */
  skipDuplicates: z.boolean().optional(),
}).strict();

export const importBatchCreateSchema = z.object({
  sourceSystem: sourceSystemSchema,
  kind: importBatchKindSchema.default('single'),
  /** At least one, except kind qbd_sdk, which takes none (its package is staged). */
  sessionIds: z.array(z.string().uuid()).max(100),
  options: importBatchOptionsSchema.optional(),
}).superRefine((v, ctx) => {
  if (v.kind === 'qbd_sdk') {
    if (v.sessionIds.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sessionIds'], message: 'A qbd_sdk batch takes no uploaded sessions; stage its package.' });
    }
    if (!v.options?.packageSha256) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options', 'packageSha256'], message: 'Required for kind qbd_sdk.' });
    }
    if (!v.options?.sourceScope) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options', 'sourceScope'], message: 'Required for kind qbd_sdk.' });
    }
    if (v.options?.inventoryHistory === true && v.options.cutoffDate !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options', 'inventoryHistory'], message: 'Inventory history needs the full history (no cutoffDate).' });
    }
  } else {
    if (v.sessionIds.length < 1) {
      ctx.addIssue({ code: z.ZodIssueCode.too_small, minimum: 1, inclusive: true, type: 'array', path: ['sessionIds'], message: 'Array must contain at least 1 element(s)' });
    }
    if (v.options?.packageSha256 !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options', 'packageSha256'], message: 'Only for kind qbd_sdk.' });
    }
    if (v.options?.sourceScope !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options', 'sourceScope'], message: 'Only for kind qbd_sdk.' });
    }
    if (v.options?.cutoffDate !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options', 'cutoffDate'], message: 'Only for kind qbd_sdk.' });
    }
    if (v.options?.digestVersion !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options', 'digestVersion'], message: 'Only for kind qbd_sdk.' });
    }
    if (v.options?.inventoryHistory !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options', 'inventoryHistory'], message: 'Only for kind qbd_sdk.' });
    }
    if (v.options?.cashBasisCheck !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options', 'cashBasisCheck'], message: 'Only for kind qbd_sdk.' });
    }
  }
});

/**
 * U-274: GET /imports/company-state, what an import's preflight needs to know about the company's books outside
 * the import: the latest posting date, and whether any balance-sheet account is non-zero on or before asOf.
 */
export const importCompanyStateQuerySchema = z.object({
  asOf: isoDate.refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`))
    && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d, 'Not a calendar date').optional(),
  /** Leave this batch's own postings out (its id; one of the company's batches or none). */
  excludeBatchId: z.string().uuid().optional(),
});

/** U-275 (import-external-ids-v1): the kinds of record an external id maps to. */
export const importExternalEntityKindSchema = z.enum(['account', 'contact', 'item', 'tag', 'tag_group', 'transaction']);

/** U-275: GET /imports/external-ids, the company's live external id map, filtered and paged. */
export const importExternalIdsQuerySchema = z.object({
  sourceSystem: sourceSystemSchema.optional(),
  sourceScope: z.string().max(200).optional(),
  sourceType: z.string().min(1).max(40).optional(),
  sourceId: z.string().min(1).max(100).optional(),
  entityKind: importExternalEntityKindSchema.optional(),
  batchId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().max(1000).optional(),
});

/** U-274: the parts of a staged package, in the order they are usually sent. */
export const importStagePartTypeSchema = z.enum(['lists', 'txns', 'links', 'controls']);

/** U-274: the most rows one stage request carries. */
export const IMPORT_STAGE_MAX_ROWS = 500;

/**
 * U-274 (imports-sdk-v1): body of POST /imports/batches/:id/stage. seq numbers the chunk within the package
 * (0-based, any order); sha256 is the client's SHA-256 of the chunk. A resend of the same seq with the same
 * chunk is answered again (duplicate true); a different chunk under a used seq is 409 IMPORT_STAGE_CONFLICT.
 * Each row is an object the later posting reads; a txns row carries its date (YYYY-MM-DD), from which the
 * package's date range is kept (overlap and closing-date checks). Money inside rows is exact decimal strings.
 */
export const importStageSchema = z.object({
  seq: z.number().int().min(0).max(1_000_000),
  sha256: sha256Hex,
  part: z.object({
    type: importStagePartTypeSchema,
    rows: z.array(z.record(z.unknown())).min(1).max(IMPORT_STAGE_MAX_ROWS),
  }).strict(),
}).strict().superRefine((v, ctx) => {
  if (v.part.type !== 'txns') return;
  v.part.rows.forEach((r, i) => {
    const d = r['date'];
    const ok = typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
      && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
    if (!ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['part', 'rows', i, 'date'], message: 'Expected YYYY-MM-DD' });
    }
  });
});

// ── Staged package rows (U-276, imports-historical-v1) ──────────
// The rows of a qbd_sdk package as the commit reads them. Every row object is
// strict (an unknown key is refused); amounts are exact decimal strings (debit
// +, credit −; up to 4 places here: the whole-cent rule is the commit's, which
// fails naming the row); dates YYYY-MM-DD; ids and refs strings with length
// caps. A `…Ref` names another row by its sourceId. Checked at stage, per row:
// 422 IMPORT_STAGE_ROW_INVALID {seq, partType, errors [{index, path, code,
// message}] (<= 100), errorCount}; nothing of the chunk is kept.

const stagedId = z.string().min(1).max(100);
const stagedType = z.string().min(1).max(40);
/** Signed exact amount, at most 4 places (numeric(19,4)). */
const stagedAmount = z.string().regex(/^-?\d{1,15}(\.\d{1,4})?$/, 'Expected a decimal amount string');
/** Non-negative exact amount, at most 4 places. */
const stagedAmountPos = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/, 'Expected a non-negative decimal amount string');
/** A quantity or a price: signed, at most 4 places for a quantity, 6 for a rate or price. */
const stagedQty = z.string().regex(/^-?\d{1,8}(\.\d{1,4})?$/, 'Expected a quantity with at most 4 decimal places');
const stagedRate = z.string().regex(/^-?\d{1,13}(\.\d{1,6})?$/, 'Expected a decimal string with at most 6 decimal places');
/** A line's unit price: at most 4 places (journal_lines.unit_price is numeric(19,4); review M4). */
const stagedPrice = z.string().regex(/^-?\d{1,15}(\.\d{1,4})?$/, 'Expected a price with at most 4 decimal places');
const stagedDate = isoDate.refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`))
  && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d, 'Not a calendar date');
const listBase = { sourceType: stagedType, sourceId: stagedId, active: z.boolean() };
const detail = (max: number) => z.string().min(1).max(max).optional();
/** A contact row's optional details: the engine's contact field names and length caps. */
const stagedContactDetails = {
  /** The contact person. */
  firstName: detail(100), lastName: detail(100),
  email: z.string().email().max(255).optional(), phone: detail(30),
  billingLine1: detail(255), billingLine2: detail(255), billingCity: detail(100), billingState: detail(50), billingZip: detail(20),
  /** Up to 3 characters (ISO code, "US"). */
  billingCountry: detail(3),
  shippingLine1: detail(255), shippingLine2: detail(255), shippingCity: detail(100), shippingState: detail(50), shippingZip: detail(20),
  shippingCountry: detail(3),
  /** The account number this vendor gave the company (vendors). */
  vendorAccountNumber: detail(50),
  /** A vendor that gets a 1099. */
  is1099Eligible: z.boolean().optional(),
  notes: detail(4000),
};

/**
 * A `lists` row: one list record, staged in dependency order (a record's refs name records staged before it).
 * kind account | tag_group | tag | terms | payment_method | contact | job | name | tax_rate | tax_group | tax_code | item.
 */
export const importStagedListRowSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('account'), ...listBase, name: z.string().min(1).max(255), fullName: z.string().min(1).max(1000),
    number: z.string().min(1).max(20).optional(),
    accountType: z.enum(['asset', 'liability', 'equity', 'revenue', 'cogs', 'expense', 'other_revenue', 'other_expense']),
    qbType: z.string().max(60), qbSpecialType: z.string().max(60).optional(),
    /** Merges into the company's system account of that role (created when the company has none). */
    systemRole: z.enum(['accounts_receivable', 'accounts_payable', 'retained_earnings', 'sales_tax_payable', 'payments_clearing']).optional(),
    parentRef: stagedId.optional(),
  }).strict(),
  z.object({ kind: z.literal('tag_group'), ...listBase, name: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal('tag'), ...listBase, name: z.string().min(1).max(100), groupRef: stagedId }).strict(),
  z.object({
    kind: z.literal('terms'), ...listBase, name: z.string().min(1).max(50), dateDriven: z.boolean(),
    dueDays: z.number().int().min(0).max(9999).optional(), discountDays: z.number().int().min(0).max(9999).optional(),
    discountPercent: stagedRate.optional(), dayOfMonthDue: z.number().int().min(1).max(31).optional(),
    dueNextMonthDays: z.number().int().min(0).max(31).optional(), discountDayOfMonth: z.number().int().min(1).max(31).optional(),
  }).strict(),
  z.object({ kind: z.literal('payment_method'), ...listBase, name: z.string().min(1).max(100) }).strict(),
  z.object({
    kind: z.literal('contact'), ...listBase, contactType: z.enum(['customer', 'vendor']), displayName: z.string().min(1).max(255),
    companyName: z.string().min(1).max(255).optional(), taxAgency: z.boolean(), termsRef: stagedId.optional(),
    // Contact details (owner 2026-12-02), the engine's contact fields and caps (createContactSchema). Written on a
    // contact the commit creates; a contact the company already had keeps its own. Never tax ids, SSNs, card or bank
    // account numbers.
    ...stagedContactDetails,
  }).strict(),
  /** A job folded into its customer: references to it resolve to the customer. */
  z.object({ kind: z.literal('job'), ...listBase, customerRef: stagedId, name: z.string().min(1).max(1000) }).strict(),
  /** A name with no contact type (an employee): a line naming it carries no contact. */
  z.object({ kind: z.literal('name'), ...listBase, displayName: z.string().min(1).max(255) }).strict(),
  z.object({
    kind: z.literal('tax_rate'), ...listBase, name: z.string().min(1).max(100),
    /** Percent (8.25 = 8.25 %), exact; absent = 0. */
    ratePercent: stagedRate.optional(), agencyRef: stagedId.optional(),
  }).strict(),
  z.object({
    kind: z.literal('tax_group'), ...listBase, name: z.string().min(1).max(100), memberRefs: z.array(stagedId).min(1).max(50),
  }).strict(),
  z.object({
    kind: z.literal('tax_code'), ...listBase, code: z.string().min(1).max(8), name: z.string().min(1).max(100), taxable: z.boolean(),
  }).strict(),
  /**
   * name: the item's FULL name (QuickBooks FullName, "Parent:Child"): the engine's items are flat and unique by name
   * in the tenant, so two staged items with the same name are refused (IMPORT_LIST_ROW_INVALID, field name).
   * parentRef: information only (the engine has no sub-items); when present it must name an item staged before it.
   */
  z.object({
    kind: z.literal('item'), ...listBase, name: z.string().min(1).max(255),
    itemType: z.enum(['service', 'non_inventory', 'other_charge', 'discount', 'subtotal', 'inventory_part']),
    qbType: z.string().max(60), parentRef: stagedId.optional(),
    incomeAccountRef: stagedId.optional(), expenseAccountRef: stagedId.optional(),
    assetAccountRef: stagedId.optional(), cogsAccountRef: stagedId.optional(),
    salesPrice: stagedRate.optional(), purchaseCost: stagedRate.optional(), pricePercent: stagedRate.optional(),
    taxCodeRef: stagedId.optional(),
  }).strict(),
]);

/**
 * The transaction types the commit posts as typed documents; everything else is a `journal_entry` labelled with origType.
 * expense (imports-historical-expense-v1): a check (header.isCheck) or a card charge, paid from its one bank or credit
 * card line. transfer and inventory_adjustment (imports-historical-typed-v2): a transfer between two accounts and an
 * inventory adjustment (its part lines keep their item and quantity change).
 */
export const importStagedTxnTypeSchema = z.enum([
  'invoice', 'credit_memo', 'cash_sale', 'customer_payment', 'deposit', 'bill', 'vendor_credit', 'bill_payment', 'expense', 'journal_entry',
  'transfer', 'inventory_adjustment',
]);

/**
 * A `txns` row: one transaction with its ledger lines exactly as the source posted them. A void posts with status
 * void and no lines (voided decides it, never zero lines; its lines must all be 0). tax: sale rows on invoice,
 * credit_memo and cash_sale (amount = its Sales Tax Payable effect, credit −  debit: Σ = that effect exactly);
 * paid and adjustment rows on any other type (paid = Sales Tax Payable paid, adjustment = liability effect; Σ
 * adjustment − Σ paid = the transaction's Sales Tax Payable effect exactly).
 */
export const importStagedTxnRowSchema = z.object({
  sourceId: stagedId,
  type: importStagedTxnTypeSchema,
  /** The source's own transaction type (QuickBooks TxnType): the external id's sourceType and a fallback's label. */
  origType: stagedType,
  date: stagedDate,
  number: z.string().min(1).max(50).optional(),
  voided: z.boolean(),
  contactRef: stagedId.optional(),
  memo: z.string().max(4000).optional(),
  header: z.object({
    dueDate: stagedDate.optional(), termsRef: stagedId.optional(), poNumber: z.string().min(1).max(50).optional(),
    vendorInvoiceNumber: z.string().min(1).max(100).optional(), salesTaxRef: stagedId.optional(),
    /**
     * The source's own document total (QuickBooks TotalAmount), whole cents. When present the commit refuses a
     * document whose posted total differs (422 IMPORT_HEADER_TOTAL_MISMATCH), and it picks the deposit-to line of a
     * sales receipt or deposit when more than one line could be it.
     */
    total: stagedAmountPos.optional(),
    /** expense only (imports-historical-expense-v1): a check written from a bank account (paid by check). */
    isCheck: z.boolean().optional(),
    /** expense with isCheck only: the check number (QuickBooks RefNumber when it is a number). Never checked for duplicates. */
    checkNumber: z.number().int().min(1).max(2147483647).optional(),
    /**
     * expense only: the account it was paid from (QuickBooks AccountRef), picking its line when more than one bank or
     * credit card line could be it. Without it the only such line with an amount is taken; when none can be told the
     * expense posts as a journal entry labelled with origType, its lines as given.
     */
    payFromRef: stagedId.optional(),
    /**
     * bill only (imports-historical-typed-v2): false = an item receipt (QuickBooks ItemReceipt, goods received and not
     * yet billed). It posts as a bill not received: in A/P and its open items, refused by Pay Bills until marked
     * received (a header-only edit). Absent or true: a bill.
     */
    billReceived: z.boolean().optional(),
    /**
     * deposit only (imports-historical-typed-v2): the account it went into (QuickBooks AccountRef). A credit card
     * account makes it a card credit (QuickBooks CreditCardCredit, as Record Card Credit posts it): its one debit line
     * on that account is the head. Another account picks the head among the lines that could be it.
     */
    depositToRef: stagedId.optional(),
  }).strict().optional(),
  lines: z.array(z.object({
    accountRef: stagedId,
    amount: stagedAmount,
    contactRef: stagedId.optional(),
    tagRef: stagedId.optional(),
    itemRef: stagedId.optional(),
    qty: stagedQty.optional(),
    rate: stagedPrice.optional(),
    description: z.string().max(4000).optional(),
    taxCodeRef: stagedId.optional(),
    taxable: z.boolean().optional(),
    /**
     * Reconciled in the source. U-277 (imports-cleared-v1): on a bank or credit card account these lines become one
     * completed opening reconciliation per account, which must equal the account's `reconciled` control.
     */
    reconciled: z.boolean().optional(),
    /** Cleared but not reconciled in the source (U-277): the line arrives uncleared and is counted. */
    cleared: z.boolean().optional(),
    /**
     * A line the source derived rather than the user entered (QuickBooks' cost of goods sold and inventory pair on a
     * sale): kept as the line's role, so the document's form, record and PDF leave it out as they do the engine's own
     * costing lines. Absent: a form line.
     */
    lineRole: z.enum(['cogs', 'inventory_relief']).optional(),
  }).strict()).max(5000),
  tax: z.array(z.object({
    kind: z.enum(['sale', 'paid', 'adjustment']),
    taxItemRef: stagedId,
    agencyRef: stagedId.optional(),
    amount: stagedAmount,
    base: stagedAmount.optional(),
  }).strict()).max(200).optional(),
}).strict();

/**
 * A `links` row, posted after every transaction. ar: a payment or credit (fromRef) settles an invoice or charge
 * (toRef), inRef the transaction that applied a credit; ap: a bill payment settles a bill; vendor_credit: a vendor
 * credit settles a bill inside a bill payment (inRef, required); deposit: a payment or receipt (fromRef) is in a
 * deposit (toRef). amount = cash or credit used; discount (ar, ap) with discountAccountRef. date = the applying
 * transaction's date (ap and vendor_credit: must be it, those links carry no date of their own).
 */
export const importStagedLinkRowSchema = z.object({
  kind: z.enum(['ar', 'ap', 'vendor_credit', 'deposit']),
  fromRef: stagedId,
  toRef: stagedId,
  inRef: stagedId.optional(),
  amount: stagedAmountPos,
  discount: stagedAmountPos.optional(),
  discountAccountRef: stagedId.optional(),
  date: stagedDate,
}).strict();

/**
 * A `controls` row: a figure from the source's own reports, kept for the tie-out. inventory_valuation rows at the
 * package's last date (key = the item's sourceId, quantity, amount = value) are also the opening stock U-276 posts.
 * reconciled rows (U-277): key = a bank or credit card account's sourceId, amount = the sum of its reconciled lines in
 * the package's sign (debit − credit, so a credit card's is usually negative); the latest asOf per key counts.
 * U-316 (imports-cleared-v2): a reconciled row may carry statementDate, the source's last bank statement date: the
 * opening reconciliation is dated it (else the latest reconciled line, as before). It must be on or after the latest
 * reconciled line of the account and on or before the package's last date (422 IMPORT_RECONCILED_DATE); only a
 * reconciled row takes it.
 * U-332 (imports-inventory-history-v1): an inventory_movement row is one source movement of one part: asOf = its date,
 * key = the item's sourceId, parentKey = the transaction's sourceId (required), quantity = the signed quantity change,
 * amount = the signed change of the inventory value, whole cents. Used only by a batch with options.inventoryHistory
 * (else ignored); several rows for one (transaction, item) are summed.
 */
export const importStagedControlRowSchema = z.object({
  kind: z.enum(['trial_balance', 'ar_aging', 'ap_aging', 'inventory_valuation', 'txn_count', 'sales_tax_liability', 'open_doc',
    'cash_pl', 'reconciled', 'digest', 'inventory_movement']),
  asOf: stagedDate,
  key: z.string().min(1).max(200),
  keyName: z.string().max(1000).optional(),
  parentKey: z.string().min(1).max(200).optional(),
  amount: stagedAmount.optional(),
  quantity: stagedQty.optional(),
  count: z.number().int().min(0).optional(),
  /** digest rows: the lowercase hex SHA-256. */
  sha256: sha256Hex.optional(),
  /** reconciled rows (U-316, imports-cleared-v2): the source's last bank statement date for the account. */
  statementDate: stagedDate.optional(),
}).strict();

export type ImportStagedListRow = z.infer<typeof importStagedListRowSchema>;
export type ImportStagedTxnRow = z.infer<typeof importStagedTxnRowSchema>;
export type ImportStagedLinkRow = z.infer<typeof importStagedLinkRowSchema>;
export type ImportStagedControlRow = z.infer<typeof importStagedControlRowSchema>;

/** The row schema of each staged part. */
export const importStagedRowSchemas = {
  lists: importStagedListRowSchema, txns: importStagedTxnRowSchema, links: importStagedLinkRowSchema, controls: importStagedControlRowSchema,
} as const;

/** The stage body as documented (OpenAPI): rows typed per part. The route validates the loose body, then each row. */
export const importStageDocSchema = z.object({
  seq: z.number().int().min(0).max(1_000_000),
  sha256: sha256Hex,
  part: z.discriminatedUnion('type', [
    z.object({ type: z.literal('lists'), rows: z.array(importStagedListRowSchema).min(1).max(IMPORT_STAGE_MAX_ROWS) }).strict(),
    z.object({ type: z.literal('txns'), rows: z.array(importStagedTxnRowSchema).min(1).max(IMPORT_STAGE_MAX_ROWS) }).strict(),
    z.object({ type: z.literal('links'), rows: z.array(importStagedLinkRowSchema).min(1).max(IMPORT_STAGE_MAX_ROWS) }).strict(),
    z.object({ type: z.literal('controls'), rows: z.array(importStagedControlRowSchema).min(1).max(IMPORT_STAGE_MAX_ROWS) }).strict(),
  ]),
}).strict();

/** U-276: the most transactions one qbd_sdk package may post (Q-P351n, the tested size). */
export const IMPORT_HISTORICAL_MAX_TXNS = 100_000;

/**
 * P35.1 review E-S1 (imports-review-fixes-v2): a qbd_sdk commit's optional package manifest. chunks: how many chunks
 * the package has (seq 0..chunks-1); chunksSha256: SHA-256 (lowercase hex) of the chunks' sha256 values (64 hex
 * characters each, as staged) concatenated in seq order, no separator. Refused with 422 IMPORT_PACKAGE_INCOMPLETE when
 * the staged chunks differ.
 */
export const importPackageManifestSchema = z.object({
  chunks: z.number().int().min(1).max(1_000_001),
  chunksSha256: sha256Hex,
}).strict();

export const importBatchCommitSchema = z.object({
  /**
   * The verified backup the client took before the commit (its file name); kept on the batch record. Required for a
   * qbd_sdk batch (400 IMPORT_BACKUP_REQUIRED; it is never undone, its undo is that backup's restore).
   */
  backupRef: z.string().min(1).max(500).nullable().optional(),
  /** Staff confirmation for a closed period when the company has no closing-date password. */
  confirmClosedPeriod: z.boolean().optional(),
  /** qbd_sdk only (else ignored): the package manifest checked against the staged chunks (E-S1). */
  package: importPackageManifestSchema.optional(),
  /**
   * U-351 (imports-transactions-cash-v1): create the payees of cash rows the company doesn't have (preview.newPayees):
   * vendor for a check, customer for a deposit, in the commit transaction. Absent or false: such a row fails the commit
   * (422 IMPORT_UNKNOWN_REF, field name). Undo deletes each payee it created that nothing else uses.
   */
  createPayees: z.boolean().optional(),
});

/** U-261: undo takes the same body (backupRef of the backup taken before the undo), without the package manifest or createPayees. */
export const importBatchUndoSchema = importBatchCommitSchema.omit({ package: true, createPayees: true });

export const importBatchListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});

/**
 * U-267 (imports-tieout-v1): body of POST /imports/batches/:id/tieout and /verify. The accounts side compares
 * against the batch's reference trial balance, required by default for every source (review S9: never a file
 * against itself); requireReference false skips the accounts side when the batch has none.
 */
export const importTieoutRequestSchema = z.object({
  requireReference: z.boolean().default(true),
}).strict().default({});

/** U-267: PUT /imports/batches/:id/spot-check, the owner's spot-check list, stored on the batch as sent. */
export const importSpotCheckSchema = z.object({
  items: z.array(z.object({
    key: z.string().min(1).max(100),
    label: z.string().max(300),
    done: z.boolean(),
    note: z.string().max(2000).nullable().optional(),
  }).strict()).max(200),
}).strict();

/**
 * U-271: GET /imports/batches/:id/transactions, the batch's created transactions, paged. U-309 (imports-tieout-v2)
 * drill-down filters: check (digest | open_doc: the batch's transactions that check finds different; outside_entries:
 * the company's transactions not from the batch dated on or before its last date), a line's accountId / lineItemId, a
 * line's or the header's contactId, dateFrom..dateTo, sourceId (the source transaction id).
 */
export const importBatchTransactionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
  txnType: z.string().min(1).max(40).optional(),
  check: z.enum(['digest', 'open_doc', 'outside_entries']).optional(),
  accountId: z.string().uuid().optional(),
  contactId: z.string().uuid().optional(),
  lineItemId: z.string().uuid().optional(),
  dateFrom: isoDate.optional(),
  dateTo: isoDate.optional(),
  sourceId: z.string().min(1).max(100).optional(),
});

export const importListQuerySchema = z.object({
  kind: importKindSchema.optional(),
  sourceSystem: sourceSystemSchema.optional(),
  status: importStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
