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

export const importBatchCommitSchema = z.object({
  /** The verified backup the client took before the commit (its file name); kept on the batch record. */
  backupRef: z.string().min(1).max(500).nullable().optional(),
  /** Staff confirmation for a closed period when the company has no closing-date password. */
  confirmClosedPeriod: z.boolean().optional(),
});

/** U-261: undo takes the same body (backupRef of the backup taken before the undo). */
export const importBatchUndoSchema = importBatchCommitSchema;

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

/** U-271: GET /imports/batches/:id/transactions, the batch's created transactions, paged. */
export const importBatchTransactionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
  txnType: z.string().min(1).max(40).optional(),
});

export const importListQuerySchema = z.object({
  kind: importKindSchema.optional(),
  sourceSystem: sourceSystemSchema.optional(),
  status: importStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
