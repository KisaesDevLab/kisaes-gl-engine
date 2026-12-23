// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Bulk-import HTTP endpoints. Mounted at /api/v1/imports under
// authenticate + requireSuperAdmin + companyContext. Multer's memory
// storage is sufficient — uploads are bounded at 10 MB and parsed
// inline; we never persist the raw file bytes (just sha256 + parsed
// canonical rows in the import_sessions row).

import { requireMaintenanceInLan } from '../desktop/maintenance.js';
import { ownerOnlyGates } from '../services/owner-only-gates.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { authenticate } from '../middleware/auth.js';
import { companyContext } from '../middleware/company.js';
import {
  importUploadOptionsSchema,
  importKindSchema,
  sourceSystemSchema,
  importCommitSchema,
  importListQuerySchema,
  type ImportUploadOptions,
} from '@kis-books/shared';
import { z } from 'zod';
import {
  importSessionRoleSchema,
  importBatchKindSchema,
  importBatchStatusSchema,
  importBatchOptionsSchema,
  importBatchCreateSchema,
  importBatchCommitSchema,
  importBatchListQuerySchema,
  importBatchUndoSchema,
  importTieoutRequestSchema,
  importSpotCheckSchema,
  importBatchTransactionsQuerySchema,
  importSessionKindSchema,
  importStageSchema,
  importStageDocSchema,
  importCompanyStateQuerySchema,
  importExternalIdsQuerySchema,
  importExternalEntityKindSchema,
} from '@kis-books/shared';
import { db } from '../db/index.js';
import { listExternalIds } from '../services/imports/import-external-ids.service.js';
import { validate } from '../middleware/validate.js';
import { requirePermission, resolvePermissionsForRequest } from '../middleware/permission.js';
import { can } from '@kis-books/shared';
import { importSessions } from '../db/schema/index.js';
import { and, eq } from 'drizzle-orm';
import { describe } from '../middleware/describe.js';
import { idempotent } from '../middleware/idempotent.js';
import { closingPasswordLimiter } from '../middleware/closing-password-limiter.js';
import { lockContextMiddleware, getLockContext } from '../services/lock-context.js';
import type { LockDateContext } from '../services/ledger.service.js';
import { AppError } from '../utils/errors.js';
import * as importsService from '../services/imports/imports.service.js';
import { QBD_SDK_PACKAGE_KIND } from '../services/imports/imports.service.js';
import * as batchService from '../services/imports/import-batch.service.js';
import * as tieoutService from '../services/imports/import-tieout.service.js';
import { buildSampleWorkbook, sampleFileName } from '../services/imports/generic-templates.service.js';

// Magic-byte signatures we either require (xlsx/xls) or actively reject
// (executables). Mirrors payroll-import.routes.ts so the bulk-import
// surface enforces the same defense — without this, a renamed
// `evil.exe → data.csv` is accepted by the extension-only filter and
// the parser hands binary back to the operator with a confusing error.
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // xlsx is a zip
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]); // xls
const PE_MAGIC = Buffer.from([0x4d, 0x5a]);              // Windows exe / DLL
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const MACHO_MAGICS = [
  Buffer.from([0xfe, 0xed, 0xfa, 0xce]),
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]),
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]),
];

function startsWith(buf: Buffer, magic: Buffer): boolean {
  return buf.length >= magic.length && buf.subarray(0, magic.length).equals(magic);
}

function verifyImportContent(file: Express.Multer.File): void {
  const buf = file.buffer;
  const name = file.originalname.toLowerCase();
  const reject = () => {
    throw AppError.badRequest(
      'Uploaded file content does not match its declared type.',
      'IMPORT_INVALID_FORMAT',
    );
  };
  if (name.endsWith('.xlsx')) {
    if (!startsWith(buf, ZIP_MAGIC)) reject();
    return;
  }
  if (name.endsWith('.xls')) {
    if (!startsWith(buf, OLE_MAGIC)) reject();
    return;
  }
  // .csv / .tsv — text formats with no fixed magic. Reject anything
  // that's obviously a binary executable or archive.
  if (
    startsWith(buf, ZIP_MAGIC) ||
    startsWith(buf, OLE_MAGIC) ||
    startsWith(buf, PE_MAGIC) ||
    startsWith(buf, ELF_MAGIC) ||
    MACHO_MAGICS.some((m) => startsWith(buf, m))
  ) {
    reject();
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (_req, file, cb) => {
    const ext = file.originalname.toLowerCase();
    const allowedExt =
      ext.endsWith('.csv') || ext.endsWith('.xlsx') || ext.endsWith('.xls') || ext.endsWith('.tsv');
    if (allowedExt) {
      cb(null, true);
    } else {
      // Throw an AppError so error-handler.ts emits a structured
      // 400 with code IMPORT_INVALID_FORMAT instead of a generic 500
      // (multer wraps a plain Error and rethrows; our handler needs
      // the AppError shape to map status + code).
      cb(
        AppError.badRequest(
          `File type not allowed: ${file.originalname}. Accepted: .csv, .xlsx, .xls, .tsv`,
          'IMPORT_INVALID_FORMAT',
        ),
      );
    }
  },
});

/**
 * Staff-write gate. Bulk import was originally super-admin-only, but
 * the right scope for it is "any tenant staffer who can post to the
 * GL" — i.e. owner / accountant / bookkeeper. Mirrors the policy in
 * `requirePracticeAccess` (middleware/practice-access.ts:23-30):
 *   - userType !== 'client': clients have a separate /portal API surface
 *     and must never reach staff routes even with a write-equivalent role.
 *   - userRole !== 'readonly': readonly accounts may not post JEs, and
 *     bulk import posts JEs by definition.
 *
 * Mounted AFTER `authenticate` so req.userType / req.userRole are set.
 */
function requireStaffWrite(_req: Request, _res: Response, next: NextFunction): void {
  if (_req.userType === 'client') {
    // Pretend the surface doesn't exist rather than 403 — same posture
    // as practice-access.ts. Clients shouldn't even know it's there.
    throw AppError.notFound('Feature not available');
  }
  if (_req.userRole === 'readonly') {
    throw AppError.forbidden('Insufficient role for bulk import.', 'IMPORT_FORBIDDEN');
  }
  next();
}

export const importsRouter = Router();
importsRouter.use(authenticate);
importsRouter.use(requireStaffWrite);

// ── GET /imports/sample/:kind ─────────────────────────────────────
// Download a blank Generic import template (.xlsx) for the given kind:
// headers + one example row + an Instructions sheet. Registered BEFORE
// companyContext — a static template needs no company scope — and before
// the '/:id' routes so 'sample' isn't parsed as a session id.
importsRouter.get('/sample/:kind', async (req, res) => {
  const kind = importKindSchema.parse(req.params['kind']);
  const buffer = await buildSampleWorkbook(kind);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${sampleFileName(kind)}"`);
  res.send(buffer);
});

importsRouter.use(companyContext);

// ── Batches (U-261, U-263) ────────────────────────────────────────
// Registered before the '/:id' session routes so 'batches' is never read
// as a session id.

const uuidParam = z.string().uuid();

const batchErrorSchema = z.object({
  code: z.string(), message: z.string(), status: z.number().int().optional(),
  rowNumber: z.number().int().optional(), sessionId: z.string().uuid().optional(),
  details: z.record(z.unknown()).optional(),
});
const batchSessionSchema = z.object({
  id: z.string().uuid(), kind: importSessionKindSchema, sourceSystem: sourceSystemSchema, role: importSessionRoleSchema,
  status: z.string(), originalFilename: z.string(), rowCount: z.number().int(), errorCount: z.number().int(),
  reportDate: z.string().nullable(), dateFrom: z.string().nullable(), dateTo: z.string().nullable(),
  commitResult: z.record(z.unknown()).nullable(), committedAt: z.string().nullable(),
});
const dateWarningSchema = z.object({
  code: z.enum(['IMPORT_HISTORY_GAP', 'IMPORT_JOURNAL_BEFORE_OPENING']), message: z.string(),
  openingBalanceDate: z.string(), firstJournalDate: z.string(), days: z.number().int().optional(),
});
/** U-266 (qbd-dates-v1). */
const dateCheckSchema = z.object({
  conversionDate: z.string().nullable(), historyFrom: z.string().nullable(), historySkipped: z.number().int(),
  openingBalanceDate: z.string().nullable(), firstJournalDate: z.string().nullable(), warnings: z.array(dateWarningSchema),
});
const batchSchema = z.object({
  dateCheck: dateCheckSchema.nullable().optional(),
  id: z.string().uuid(), companyId: z.string().uuid(), sourceSystem: sourceSystemSchema,
  kind: importBatchKindSchema, status: importBatchStatusSchema, options: importBatchOptionsSchema,
  result: z.record(z.unknown()).nullable(), error: batchErrorSchema.nullable(), backupRef: z.string().nullable(),
  companyWasEmpty: z.boolean().nullable(), conversionDate: z.string().nullable(), historyFrom: z.string().nullable(),
  tieout: z.unknown().nullable(), spotCheck: z.unknown().nullable(),
  verifiedAt: z.string().nullable(), verifiedBy: z.string().uuid().nullable(),
  createdBy: z.string().uuid().nullable(), createdAt: z.string(), updatedAt: z.string(),
  committedBy: z.string().uuid().nullable(), committedAt: z.string().nullable(),
  undoneBy: z.string().uuid().nullable(), undoneAt: z.string().nullable(),
  sessions: z.array(batchSessionSchema),
});
const progressSchema = z.object({ step: z.string(), done: z.number().int(), total: z.number().int() });

importsRouter.post('/batches', validate(importBatchCreateSchema), describe({
  summary: 'Create an import batch (imports-batch-v1)',
  description: 'Groups uploaded sessions (same sourceSystem, status uploaded) into one batch, the unit of commit, undo and '
    + 'record. 201 {batch} with status draft. 409 IMPORT_SESSION_IN_BATCH {sessionId, batchId} when a session already '
    + 'belongs to a batch; 409 IMPORT_TERMINAL when a session is no longer uploaded; 400 IMPORT_SOURCE_MISMATCH; 409 '
    + 'IMPORT_PERIOD_OVERLAP {batchId|null, from, to} when two journal files of the batch, or one and a journal file a '
    + 'committed batch holds, cover the same dates; 409 IMPORT_ALREADY_COMMITTED {batchId, sessionId, committedAt} when a '
    + 'committed batch holds the same data (by parsed-row hash); 409 IMPORT_FISCAL_YEAR_LOCKED when '
    + 'options.fiscalYearStartMonth is set and the company has transactions. U-265 (qbd-mapping-v1): options.accountMap '
    + '{sourceKey (the source account number, else its name; preview.accountMatches[].sourceKey): account id | "create"} '
    + '(400 IMPORT_ACCOUNT_MAP_INVALID {keys} for an id outside the company); options.classMap {className: {group?, tag}}. '
    + 'A batch never posts to suspense: its commit fails with 422 IMPORT_UNMAPPED_ACCOUNT {unmappedAccountKeys, '
    + 'unmappedCount} for any account it can not resolve. Options can not change after create: to retry with a map, '
    + 'DELETE the failed batch\'s sessions, upload the files again and create a new batch. U-266 (qbd-dates-v1): with '
    + 'options.conversionDate, 422 IMPORT_DATE_MISMATCH {conversionDate, files [{sessionId, kind, role, originalFilename, '
    + 'reportDate, reason not_conversion_date|no_date|after_conversion}]} when a reference trial balance, an open-item '
    + 'report or the inventory valuation is not dated the conversion date (or a posted trial balance is after it); 422 '
    + 'IMPORT_JOURNAL_AFTER_CONVERSION {conversionDate, rowCount, rows [{sessionId, rowNumber, date, code, message}] (up '
    + 'to 500)} for journal rows after it; 400 IMPORT_BAD_DATE when historyFrom is after conversionDate. Journal rows '
    + 'before options.historyFrom are not posted. batch.dateCheck {conversionDate, historyFrom, historySkipped, '
    + 'openingBalanceDate, firstJournalDate, warnings [{code IMPORT_HISTORY_GAP|IMPORT_JOURNAL_BEFORE_OPENING, message, '
    + 'openingBalanceDate, firstJournalDate, days?}]} (warnings never block). Several journal files per batch (one per '
    + 'year); their dates may not overlap each other or a committed journal file (409 IMPORT_PERIOD_OVERLAP). U-268 '
    + '(imports-transactions-v1): a "transactions" file (kind transactions, Generic) posts its invoices, bills and journal '
    + 'entries through their services in the batch transaction (no sales tax); a reference the company lacks fails the '
    + 'commit with 422 IMPORT_UNKNOWN_REF {rowNumber, field, refs [{rowNumber, field, reason}], refCount}; such files are '
    + 'never overlap-checked. U-351 (imports-transactions-cash-v1): its checks, deposits and transfers post through the '
    + 'check, expense, deposit and transfer services; options.skipDuplicates leaves out cash rows matching a live entry '
    + '(preview.duplicates; result skippedRows). U-274 (imports-sdk-v1): kind qbd_sdk (sourceSystem quickbooks_desktop, else 400 '
    + 'IMPORT_SOURCE_MISMATCH) takes no sessionIds and requires options.packageSha256 (the package\'s SHA-256; other kinds '
    + 'may not send it, and need at least one session); its package is staged with POST /imports/batches/:id/stage. 409 '
    + 'IMPORT_ALREADY_COMMITTED {batchId, sessionId, committedAt} when a committed batch holds the same package. U-310 '
    + '(imports-fence-v1): 409 IMPORT_COMPANY_NOT_EMPTY for kind qbd_sdk when the company already holds a transaction (whatever its status).',
  tags: ['Imports'],
  body: importBatchCreateSchema,
  response: z.object({ batch: batchSchema }),
}), async (req, res) => {
  const batch = await batchService.createBatch(req.tenantId, req.companyId, req.userId, req.body);
  res.status(201).json({ batch });
});

importsRouter.get('/batches', describe({
  summary: 'List import batches (imports-batch-v1)',
  description: 'Newest first. Pass nextCursor back as cursor for the next page (null on the last).',
  tags: ['Imports'],
  query: importBatchListQuerySchema,
  response: z.object({ batches: z.array(batchSchema), nextCursor: z.string().nullable() }),
}), async (req, res) => {
  const q = importBatchListQuerySchema.parse(req.query);
  res.json(await batchService.listBatches(req.tenantId, req.companyId, q));
});

importsRouter.get('/batches/:id', describe({
  summary: 'Read an import batch and its progress (imports-batch-v1)',
  description: 'progress {step, done, total} while the batch is committing or undoing (else null); error '
    + '{code, message, status?, rowNumber?, sessionId?} when it failed (nothing was posted). 404 when not in this company.',
  tags: ['Imports'],
  response: z.object({ batch: batchSchema, progress: progressSchema.nullable(), error: batchErrorSchema.optional() }),
}), async (req, res) => {
  const id = uuidParam.parse(req.params['id']);
  res.json(await batchService.getBatch(req.tenantId, req.companyId, id));
});

importsRouter.delete('/batches/:id', requireImportAdmin, requireBulkImportWrite, describe({
  summary: 'Delete a draft or failed QuickBooks Desktop SDK import (imports-historical-v1)',
  description: 'U-310. A kind qbd_sdk batch that is draft or failed is deleted with its package session and every staged '
    + 'chunk, in one transaction (nothing it staged was posted, so the books do not change); one audit row. 200 {batchId, '
    + 'deleted: true}. 409 IMPORT_BATCH_KIND_MISMATCH {kind} for another batch kind (delete its uploaded files with '
    + 'DELETE /imports/:id); 409 IMPORT_BATCH_NOT_DRAFT {status} once committing, committed, undoing or undone; 404 when '
    + 'the batch is not in this company. Desktop mode: owner or super admin only (403 IMPORT_ADMIN_REQUIRED); server mode: staff with write on Bulk Import (403 PERMISSION_DENIED).',
  tags: ['Imports'],
  response: z.object({ batchId: z.string().uuid(), deleted: z.literal(true) }),
}), async (req, res) => {
  const id = uuidParam.parse(req.params['id']);
  res.json(await batchService.deleteBatch(req.tenantId, req.companyId, req.userId, id));
});

importsRouter.get('/company-state', requirePermission('bulk_import', 'read'), describe({
  summary: 'The company\'s books outside an import, for its preflight (imports-sdk-v1)',
  description: 'U-274. {asOf, latestPostingDate, balanceSheetNonZero}: the latest date of a posted transaction of the '
    + 'company (company-less ones count too), every source, without the postings of excludeBatchId when given (null: '
    + 'none); with asOf, whether any asset, liability or equity account has a non-zero balance on asOf from those '
    + 'postings (null without asOf). A preflight uses it to refuse a whole history over books that already exist '
    + '(a P31 conversion registers no journal dates, so the overlap refusal alone can not see it). P35.1 review E-M7: needs '
    + 'read on Bulk Import (403 PERMISSION_DENIED).',
  tags: ['Imports'],
  query: importCompanyStateQuerySchema,
  response: z.object({
    asOf: z.string().nullable(), latestPostingDate: z.string().nullable(), balanceSheetNonZero: z.boolean().nullable(),
  }),
}), async (req, res) => {
  const q = importCompanyStateQuerySchema.parse(req.query);
  res.json(await batchService.companyPostingState(req.tenantId, req.companyId, q));
});

importsRouter.get('/external-ids', requirePermission('bulk_import', 'read'), describe({
  summary: 'The external id map of this company\'s imports (import-external-ids-v1)',
  description: 'U-275. The company\'s live mappings {sourceSystem, sourceScope, sourceType, sourceId, entityKind '
    + 'account|contact|item|tag|tag_group|transaction, entityId, importBatchId, createdAt} from an import source\'s stable ids '
    + '(QuickBooks Desktop ListID / TxnID) to the records an import created or matched, filtered by sourceSystem, '
    + 'sourceScope, sourceType, sourceId, entityKind and batchId, ordered by (sourceSystem, sourceScope, sourceType, '
    + 'sourceId); pass nextCursor back as cursor (null on the last page). A mapping whose record no longer exists is not '
    + 'listed. Written by the import batch that creates or matches the record (unique per company, source system, scope, '
    + 'type and id); a second import of the same scope adds nothing; undo removes the rows the batch wrote and every row '
    + 'naming a record it deletes. Another company\'s mappings are never listed. P35.1 review E-M7: needs read on '
    + 'Bulk Import (403 PERMISSION_DENIED).',
  tags: ['Imports'],
  query: importExternalIdsQuerySchema,
  response: z.object({
    externalIds: z.array(z.object({
      sourceSystem: z.string(), sourceScope: z.string(), sourceType: z.string(), sourceId: z.string(),
      entityKind: importExternalEntityKindSchema, entityId: z.string().uuid(), importBatchId: z.string().uuid().nullable(),
      createdAt: z.string(),
    })),
    nextCursor: z.string().nullable(),
  }),
}), async (req, res) => {
  const q = importExternalIdsQuerySchema.parse(req.query);
  res.json(await listExternalIds(db, req.tenantId, req.companyId, q));
});

importsRouter.post('/batches/:id/stage', requireBulkImportWrite, validate(importStageSchema), describe({
  summary: 'Stage a chunk of a QuickBooks Desktop SDK package (imports-sdk-v1)',
  description: 'U-274. Adds one chunk {seq, sha256, part {type lists|txns|links|controls, rows (1-500 objects)}} to a '
    + 'qbd_sdk batch (draft or failed), with no file upload; the first chunk makes the batch\'s package session (kind '
    + 'qbd_sdk_package, its row hash the batch\'s options.packageSha256). seq numbers the chunk in the package (0-based, '
    + 'any order); sha256 is the client\'s hash of the chunk. A resend of the same seq with the same chunk answers again '
    + 'with duplicate true and changes nothing; another chunk under a used seq is 409 IMPORT_STAGE_CONFLICT {batchId, seq}. '
    + 'txns rows carry date (YYYY-MM-DD); the package keeps the first and last date, refused when they overlap a journal '
    + 'file or package a committed batch holds (409 IMPORT_PERIOD_OVERLAP {batchId, sessionId, from, to}), and the commit\'s '
    + 'closing-date check starts at the first. 409 IMPORT_BATCH_KIND_MISMATCH for another batch kind; 409 '
    + 'IMPORT_BATCH_NOT_DRAFT once committing, committed or undone; 409 IMPORT_ALREADY_COMMITTED when a committed batch '
    + 'holds the package; 413 IMPORT_STAGE_TOO_LARGE {seq, bytes, maxBytes} above 2 MB; 404 when the batch is not in this '
    + 'company. Money inside rows is exact decimal strings. U-276 (imports-historical-v1): every row is checked against its '
    + 'part\'s strict row shape (this body\'s schema: lists, txns, links, controls; unknown keys refused, amounts as decimal '
    + 'strings with at most 4 places, dates YYYY-MM-DD, ids and refs as capped strings): 422 IMPORT_STAGE_ROW_INVALID '
    + '{seq, partType, errors [{index, path, code, message}] (up to 100), errorCount}, and nothing of the chunk is kept. '
    + 'DELETE /imports/batches/:id discards a draft or failed package. U-310 (imports-fence-v1): 409 '
    + 'IMPORT_COMPANY_NOT_EMPTY at every chunk when the company already holds a transaction (whatever its status); the '
    + 'chunk is not kept. P35.1 review (imports-review-fixes-v2): sha256 must be the SHA-256 (lowercase hex) of the exact '
    + 'bytes of the body\'s top-level part value as sent (422 IMPORT_STAGE_HASH_MISMATCH {seq}; a body without exactly '
    + 'one part is 400 VALIDATION_ERROR); a resend is the same chunk only with the same sha256 and the same content. The '
    + 'route has its own body limit (2 MiB part plus 64 KiB; above it 413 IMPORT_STAGE_TOO_LARGE {bytes?, maxBytes, '
    + 'maxBodyBytes}), and the part\'s bytes as sent are what the 2 MiB counts. A package holds at most 4,000,000 rows and '
    + '2 GiB of parts in total (413 IMPORT_PACKAGE_TOO_LARGE {seq, rowCount, bytes, maxRows, maxBytes}). Every staged date '
    + '(a transaction\'s or link\'s date, a control\'s asOf) is 1900-01-01 to today + 1 year (422 IMPORT_STAGE_DATE_OUT_OF_RANGE {seq, '
    + 'partType, index, field, date, min, max}). Only the person who created the batch, or an owner or super admin, '
    + 'stages into it (403 IMPORT_ADMIN_REQUIRED), in server and desktop mode alike. Server mode: write (full) on Bulk '
    + 'Import is needed too (403 PERMISSION_DENIED). P35.1 review E-S6 (imports-review-fixes-v3): the package\'s last date '
    + '(package.dateTo) is its latest transaction that is not a void; a non-void transaction dated after today (the latest '
    + 'calendar date anywhere, UTC+14) is 422 IMPORT_DATE_IN_FUTURE {seq, partType, index, field, date, today, sourceId} and '
    + 'nothing of the chunk is kept.',
  tags: ['Imports'],
  body: importStageDocSchema,
  response: z.object({
    batchId: z.string().uuid(), sessionId: z.string().uuid(), seq: z.number().int(), duplicate: z.boolean(),
    package: z.object({
      chunks: z.number().int(), rowCount: z.number().int(), dateFrom: z.string().nullable(), dateTo: z.string().nullable(),
    }),
  }),
}), async (req, res) => {
  const id = uuidParam.parse(req.params['id']);
  // P35.1 review E-S1: measured from the raw body by importStageJson (middleware/import-stage-body.ts, mounted in app.ts).
  const part = req.importStagePart;
  if (part === undefined) throw new Error('The stage route needs importStageJson ahead of the JSON parser.');
  if (part === null) throw AppError.badRequest('The body must have exactly one part.', 'VALIDATION_ERROR');
  res.json(await batchService.stageChunk(req.tenantId, req.companyId, req.userId, id, req.body, {
    partSha256: part.sha256, partBytes: part.bytes,
    // Release review E-S1: creator, owner or super admin, in both modes (not
    // isImportAdmin, which admits all staff in server mode).
    mayStageAny: req.isSuperAdmin === true || req.userRole === 'owner',
  }));
});

/**
 * Commit, undo and verify are company-admin acts (U-263, review S4): the
 * tenant role owner, or a super admin (as reconciliation undo, U-190).
 * Ahead of idempotent(), so a replay needs the right too.
 * Desktop mode only (owner-only-gates.ts): in server mode any staff member
 * the router's requireStaffWrite lets in may do them, as before U-263, when
 * they have write on Bulk Import (requireBulkImportWrite below).
 */
function isImportAdmin(req: Request): boolean {
  return req.isSuperAdmin === true || req.userRole === 'owner' || !ownerOnlyGates();
}

function importAdminRequired(): AppError {
  return AppError.forbidden('Only a company administrator can commit or undo an import.', 'IMPORT_ADMIN_REQUIRED');
}

function requireImportAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (isImportAdmin(req)) {
    next();
    return;
  }
  next(importAdminRequired());
}

/**
 * Undoing a committed import removes everything it wrote, so in server mode
 * it is for the client's owner, an accountant or a super admin; the Bulk
 * Import permission alone (a bookkeeper may hold it) is not enough. Desktop
 * mode is unchanged: requireImportAdmin (owner or super admin) decides there.
 * After requireBulkImportWrite (a person without the permission is still
 * answered 403 PERMISSION_DENIED) and ahead of idempotent(), so a replay
 * needs the right too.
 */
function requireImportUndoRole(req: Request, _res: Response, next: NextFunction): void {
  if (ownerOnlyGates() || req.isSuperAdmin === true || req.userRole === 'owner' || req.userRole === 'accountant') {
    next();
    return;
  }
  next(AppError.forbidden(
    'Only an owner or an accountant can undo an import. Ask one of them to do it.', 'IMPORT_UNDO_ROLE_REQUIRED',
  ));
}

/**
 * Server mode (MyBooks): the Team page's Bulk Import permission decides who
 * may write imports (stage, commit, undo, verify, delete). Staff with no
 * permission row keep full access by role; only a user restricted on Bulk
 * Import is refused (403 PERMISSION_DENIED). Desktop mode is unchanged: the
 * owner-only gates above decide there. Ahead of idempotent(), so a replay
 * needs the right too.
 */
const bulkImportWriteGuard = requirePermission('bulk_import', 'create');
async function requireBulkImportWrite(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (ownerOnlyGates()) {
    next();
    return;
  }
  await bulkImportWriteGuard(req, res, next);
}

/** The same rule inside a handler (the old commit route, where a dry run stays open). */
async function assertBulkImportWrite(req: Request): Promise<void> {
  if (ownerOnlyGates()) return;
  if (!can(await resolvePermissionsForRequest(req), 'bulk_import', 'create')) {
    throw AppError.forbidden('You do not have permission for this feature', 'PERMISSION_DENIED');
  }
}

/** The closed-period context the batch job runs with, copied from the request's (U-262). */
function batchLockContext(req: Request): LockDateContext {
  const reqCtx = getLockContext();
  return {
    userType: req.userType === 'client' ? 'client' : 'staff',
    userId: req.userId,
    overrideConfirmed: (req.body as { confirmClosedPeriod?: unknown } | undefined)?.confirmClosedPeriod === true,
    ...(reqCtx?.closingPassword !== undefined ? { closingPassword: reqCtx.closingPassword } : {}),
  };
}

const CLOSED_PERIOD_DOC = 'A date on or before the closing date needs closingPassword (423 TB_PERIOD_LOCKED without it, '
  + '403 CLOSING_PASSWORD_INVALID when wrong, 429 when tried too often); with no closing-date password set, staff may send '
  + 'confirmClosedPeriod: true instead. Checked before the 202 for the earliest date; one closing_date_override audit row per '
  + 'batch. Desktop mode: owner or super admin only (403 IMPORT_ADMIN_REQUIRED); server mode: staff with write on Bulk Import '
  + '(403 PERMISSION_DENIED).';

importsRouter.post('/batches/:id/commit', requireMaintenanceInLan(), 
  requireImportAdmin, requireBulkImportWrite, closingPasswordLimiter, lockContextMiddleware,
  idempotent({ successStatus: 202, replay: async (req) => ({ batchId: req.params['id'] }) }),
  validate(importBatchCommitSchema), describe({
    summary: 'Commit an import batch in the background (imports-batch-v1)',
    description: 'Checks, then claims the batch (draft or failed -> committing) and answers 202 {batchId}; the batch then '
      + 'posts every post-role session in ONE database transaction (chart of accounts, contacts, items, trial balance, '
      + 'journal, open invoices, unpaid bills, inventory valuation, in that order; U-265). Poll GET /imports/batches/:id: it ends committed, or failed with error and nothing posted (a failed '
      + 'batch may be committed again with a new Idempotency-Key; the same key replays the 202). 409 IMPORT_BUSY while '
      + 'another import or undo of the company runs; 409 IMPORT_ALREADY_COMMITTED {batchId, sessionId, committedAt}; 409 '
      + 'IMPORT_PERIOD_OVERLAP; 409 IMPORT_BATCH_UNDONE; 409 IMPORT_HAS_ERRORS {sessionId, errors}; 409 '
      + 'IMPORT_COMPANY_NOT_EMPTY; 409 IMPORT_FISCAL_YEAR_LOCKED; 400 IMPORT_BATCH_EMPTY; 409 IMPORT_INVENTORY_OFF (inventory '
      + 'items or a valuation while company inventory is off); 409 INVENTORY_PERIOD_CLOSED {closingDate} (a valuation dated '
      + 'on or before the closing date; no password lifts it); after the 202, 409 INVENTORY_FROZEN_BEFORE {date} for a '
      + 'valuation dated on or before the company\'s inventory freeze date (imports-inventory-freeze-v1). U-311: the commit of '
      + 'a qbd_sdk batch sets the company\'s inventory freeze date to the package\'s last date (result.historical.inventoryFrozenThrough); '
      + 'its opening stock rows post exactly as given (value at quantity 0, opposite signs). Failures after the 202 (batch error): 422 '
      + 'IMPORT_UNMAPPED_ACCOUNT, IMPORT_UNKNOWN_ITEM, IMPORT_ITEM_NOT_INVENTORY, IMPORT_VALUATION_MISMATCH (U-265); '
      + 'U-266: the date refusals of create again before the 202 (422 IMPORT_DATE_MISMATCH, '
      + 'IMPORT_JOURNAL_AFTER_CONVERSION); after the 202, 409 IMPORT_PERIOD_OVERLAP when another batch committed an '
      + 'overlapping journal meanwhile, and 422 IMPORT_VALUATION_REQUIRED {sessionId, accounts [{sourceKey, balance}]} '
      + 'for a conversion batch with no inventory valuation whose conversion-date trial balance shows an inventory '
      + 'asset balance. The committed batch keeps result.dateCheck; the journal result has skippedBeforeHistory. '
      + 'P31 review (imports-review-fixes-v1): a batch error\'s message says only the code and the row ("The import '
      + 'stopped at row N (CODE)."), never a name or an amount (details keep the mapping lists); a batch of kind '
      + 'transactions deletes its sessions\' parsed rows in the commit transaction (it has no tie-out); a batch a job '
      + 'left committing or undoing for over 60 s, with no job running, is settled first (failed IMPORT_INTERRUPTED, or '
      + 'committed) instead of answering IMPORT_BUSY. '
      + 'backupRef names the verified '
      + 'backup the client took first. U-310 (imports-fence-v1): while the batch is committing, every other book write '
      + 'of the company (any route, any caller, in-engine jobs too) is 409 IMPORT_RUNNING {batchId, status}; reads are '
      + 'not refused. A kind qbd_sdk batch needs a company with no transactions (409 IMPORT_COMPANY_NOT_EMPTY). A failed '
      + 'commit, or one the engine start finds left committing, has its rows deleted (no undo-blocker check) and ends '
      + 'failed. U-276 (imports-historical-v1): a kind qbd_sdk batch posts its staged package; before the 202 (the batch '
      + 'stays draft) its list and control refusals, each naming the row {rowNumber, part, seq, rowInChunk, sourceId, '
      + 'field}: 400 IMPORT_BATCH_EMPTY, 422 IMPORT_TOO_MANY_TRANSACTIONS, 422 IMPORT_DUPLICATE_SOURCE_ID (two list rows '
      + 'of one kind with one sourceId), 422 IMPORT_LIST_ROW_INVALID (two items with one full name, two tags with one name '
      + 'in a group), 422 IMPORT_ITEM_NOT_INVENTORY, 400 AMOUNT_SUBCENT and 422 '
      + 'IMPORT_VALUATION_REQUIRED for the inventory valuation at the last date, 409 IMPORT_INVENTORY_OFF, 409 '
      + 'INVENTORY_PERIOD_CLOSED. Everything else fails the batch with the code and row (see imports-historical-v1). '
      + 'P35.1 review (imports-review-fixes-v2), kind qbd_sdk, before the 202: 400 IMPORT_BACKUP_REQUIRED {batchId} without '
      + 'backupRef (the batch is never undone; its undo is that backup\'s restore); 422 IMPORT_PACKAGE_INCOMPLETE {reason '
      + 'gap|count|hash, chunks, expectedChunks?, missingSeqs? (up to 20)} when the staged seqs are not exactly 0..N-1, or, '
      + 'with the optional package manifest {chunks, chunksSha256 (SHA-256 of the chunks\' sha256 values concatenated in '
      + 'seq order)}, when N or that hash differs (checked again under the batch lock at the claim). A stored batch error '
      + 'keeps only allowlisted detail keys: positions, ids, codes, counts, dates and the mapping lists above; an original '
      + 'message or any other key a lower layer added is dropped. '
      + 'P35.1 review (imports-review-fixes-v3), kind qbd_sdk, before the 202 and again in the job, naming the row: 422 '
      + 'IMPORT_DATE_IN_FUTURE {date, today} when the last date (latest non-void transaction date) is after today; 422 '
      + 'IMPORT_ACCOUNT_MAP_SYSTEM_ROLE {field: accountMap} when options.accountMap says "create" for an account row with a '
      + 'systemRole (map it to an account of the company or leave it out); 422 IMPORT_DUPLICATE_SOURCE_ID {part: controls, '
      + 'field: key} for two inventory_valuation rows of one item at the last date. After the 202: 422 IMPORT_LINK_DATE '
      + '{field: date} for an A/R link outside its own payment\'s date dated before either document. Any batch kind, commit '
      + 'or undo: a deadlock, a lock wait past the lock timeout, or postings of the company not finishing within the '
      + 'import fence wait (30 s) roll the job back and leave the error 409 IMPORT_RETRY {details: {retryable: true}} '
      + '(a commit ends failed, an undo stays committed): run it again. The fence is a lock: postings take the company\'s '
      + 'import fence key shared, the job exclusive. '
      + 'U-351 (imports-transactions-cash-v1): createPayees true creates the payees cash rows name that the company lacks '
      + '(preview.newPayees) in the commit transaction; without it they fail 422 IMPORT_UNKNOWN_REF {field name}. A numbered '
      + 'check whose number is taken fails 422 IMPORT_CHECK_NUMBER_USED {rowNumber, field number}. '
      + CLOSED_PERIOD_DOC,
    tags: ['Imports'],
    body: importBatchCommitSchema.extend({ closingPassword: z.string().optional() }),
    response: z.object({ batchId: z.string().uuid() }),
  }), async (req, res) => {
    const batchId = uuidParam.parse(req.params['id']);
    const out = await batchService.startCommit({
      tenantId: req.tenantId,
      companyId: req.companyId,
      userId: req.userId,
      batchId,
      backupRef: req.body.backupRef ?? null,
      ...(req.body.package ? { manifest: req.body.package } : {}),
      ...(req.body.createPayees === true ? { createPayees: true } : {}),
      lockContext: batchLockContext(req),
    });
    res.status(202).json(out);
  });

importsRouter.post('/batches/:id/undo', requireMaintenanceInLan(), 
  requireImportAdmin, requireBulkImportWrite, requireImportUndoRole, closingPasswordLimiter, lockContextMiddleware,
  idempotent({ successStatus: 202, replay: async (req) => ({ batchId: req.params['id'] }) }),
  validate(importBatchUndoSchema), describe({
    summary: 'Undo a committed import batch in the background (imports-batch-v1)',
    description: 'Removes everything the batch created in ONE database transaction (a hard delete; stored balances move '
      + 'back exactly) and restores what it changed (accounts, the fiscal year month). Checks run before the 202: 409 '
      + 'IMPORT_UNDO_BLOCKED {blockers:[{kind, id, reason, target?}], blockerCount} when something imported has been used '
      + 'since: reconciled, deposited, payment_applied, bill_paid, credit_applied, bank_match, tax_filed, billed, '
      + 'used_by_other_transaction, used_by_void_transaction, edited, changed_since, inventory_used, payroll, attached or '
      + 'linked (the advice is to restore the backup taken before the import). Voided payment applications are removed with '
      + 'the batch; the voided payment stays. Then committed -> undoing and 202 {batchId}; poll GET: undone, or back to '
      + 'committed with error. 409 IMPORT_BATCH_NOT_COMMITTED, IMPORT_BATCH_UNDONE, IMPORT_BUSY. While undoing, every other '
      + 'book write of the company is 409 IMPORT_RUNNING (U-310, imports-fence-v1). Sessions become undone, '
      + 'their parsed rows are deleted, and the same data may be imported again. One delete audit row per removed record '
      + '(before-image) and one for the batch. The job locks the accounts, contacts, items, tags and tag groups the batch '
      + 'created before it looks for blockers; a posting on one of those accounts that waited for the undo fails with 409 '
      + 'ACCOUNT_NOT_FOUND instead of leaving lines on a deleted account (P31 review). U-310 (imports-historical-v1): a '
      + 'kind qbd_sdk batch is never undone: 409 IMPORT_UNDO_USE_RESTORE {batchId, backupRef} (restore the backup taken '
      + 'before the import). P35.1 review (imports-review-fixes-v3): the undo job takes the company\'s import fence key '
      + 'exclusive (postings under way finish first, later ones are 409 IMPORT_RUNNING); a deadlock, a lock timeout or '
      + 'the fence not freeing within 30 s leaves the batch committed with error 409 IMPORT_RETRY {details: {retryable: '
      + 'true}}: undo again. ' + CLOSED_PERIOD_DOC,
    tags: ['Imports'],
    body: importBatchUndoSchema.extend({ closingPassword: z.string().optional() }),
    response: z.object({ batchId: z.string().uuid() }),
  }), async (req, res) => {
    const batchId = uuidParam.parse(req.params['id']);
    const out = await batchService.startUndo({
      tenantId: req.tenantId,
      companyId: req.companyId,
      userId: req.userId,
      batchId,
      backupRef: req.body.backupRef ?? null,
      lockContext: batchLockContext(req),
    });
    res.status(202).json(out);
  });

// ── Tie-out, verify, spot-check, transactions (U-267, U-271) ──────

const exact = z.string();
const tieoutTotalSchema = z.object({ sourceExact: exact, booksExact: exact, diffExact: exact });
const tieoutItemSchema = z.object({
  sourceRow: z.number().int().nullable(), sessionId: z.string().uuid().nullable(), transactionId: z.string().uuid().nullable(),
  contactName: z.string().nullable(), number: z.string().nullable(), docType: z.string().nullable(), date: z.string().nullable(),
  sourceExact: exact, booksExact: exact, diffExact: exact,
});
const tieoutBalanceRowSchema = z.object({
  key: z.enum(['history_ar', 'history_ap', 'history_inventory', 'valuation_vs_asset']), accountId: z.string().uuid().nullable(),
  sourceExact: exact, booksExact: exact, diffExact: exact,
});
const tieoutSchema = z.object({
  batchId: z.string().uuid(), asOf: z.string(), computedAt: z.string(), books: z.enum(['company', 'batch']),
  referenceTrialBalance: z.object({ sessionId: z.string().uuid(), reportDate: z.string().nullable() }).nullable(),
  accounts: z.array(z.object({
    accountId: z.string().uuid().nullable(), number: z.string().nullable(), name: z.string(),
    sourceRow: z.number().int().nullable(), sourceRows: z.array(z.number().int()), sourceKeys: z.array(z.string()),
    sourceExact: exact, booksExact: exact, diffExact: exact,
  })),
  arItems: z.array(tieoutItemSchema), apItems: z.array(tieoutItemSchema),
  inventoryItems: z.array(z.object({
    sourceRow: z.number().int().nullable(), item: z.string(), itemId: z.string().uuid().nullable(),
    sourceQuantity: exact, booksQuantity: exact, quantityDiff: exact, sourceExact: exact, booksExact: exact, diffExact: exact,
  })),
  balanceRows: z.array(tieoutBalanceRowSchema),
  totals: z.object({
    accounts: z.object({ sourceDebitExact: exact, sourceCreditExact: exact, booksDebitExact: exact, booksCreditExact: exact }).nullable(),
    ar: tieoutTotalSchema.nullable(), ap: tieoutTotalSchema.nullable(), inventory: tieoutTotalSchema.nullable(),
  }),
  differenceCount: z.number().int(), allZero: z.boolean(), verifiedAt: z.string().nullable(),
});

const TIEOUT_DOC = 'asOf is the batch\'s conversionDate, else its reference trial balance\'s date. accounts: the reference trial '
  + 'balance (required by default for every source, review S9: 422 TIEOUT_REFERENCE_REQUIRED; requireReference false skips '
  + 'the accounts side), each row resolved as the commit resolved it (accountMap, merged or mapped chart rows, number, name) '
  + 'and grouped per account (sourceKeys, sourceRows), against the exact accrual trial balance as of asOf (P&L fiscal year to '
  + 'date, earlier years in the retained earnings account): the whole company when it was empty at commit (books "company"), '
  + 'else only the batch\'s own lines (books "batch", Q-P31h). The before-conversion accounts are not in accounts but in '
  + 'balanceRows (history_ar, history_ap, history_inventory: 0.00 expected at asOf; valuation_vs_asset: inventory asset '
  + 'accounts in the books vs the valuation file). arItems/apItems: each open-item row (sourceRow) vs the open balance of the '
  + 'document it became, as of asOf; with books "company", an open item no row made is a row with sourceRow null. '
  + 'inventoryItems: each valuation row vs the engine valuation of its item (value in cents). totals: ar and ap aging totals '
  + 'and inventory (file and books), accounts debit and credit sums. Exact decimal strings (accounts debit - credit); '
  + 'diffExact = booksExact - sourceExact; allZero only when every difference (quantities too) is exactly 0. 409 '
  + 'IMPORT_BATCH_NOT_COMMITTED / IMPORT_BATCH_UNDONE; 422 TIEOUT_NO_DATE, TIEOUT_REFERENCE_AMBIGUOUS. Error messages never '
  + 'name accounts or contacts.';

// U-309 (imports-tieout-v2): the tie-out of a qbd_sdk batch (version 2).
const v2Status = z.enum(['match', 'differs', 'not_supplied', 'not_comparable']);
const v2CheckName = z.enum(['whole_company', 'trial_balance', 'ar_aging', 'ap_aging', 'inventory', 'open_doc', 'sales_tax_owed',
  'sales_tax_unassigned', 'reconciled', 'digest', 'outside_entries', 'txn_count', 'cash_pl']);
const v2DifferenceSchema = z.object({
  check: v2CheckName, asOf: z.string(), sourceKeys: z.array(z.string()),
  entityKind: z.enum(['account', 'account_group', 'contact', 'agency', 'item', 'transaction']).nullable(), entityId: z.string().uuid().nullable(),
  group: z.enum(['inventory']).nullable(), reason: z.enum(['differs', 'books_only', 'source_only', 'unresolved_key', 'duplicate_control']),
  sourceExact: exact.nullable(), booksExact: exact.nullable(), diffExact: exact.nullable(),
  sourceQuantity: exact.nullable().optional(), booksQuantity: exact.nullable().optional(), quantityDiff: exact.nullable().optional(),
  sourceCount: z.number().int().nullable().optional(), booksCount: z.number().int().nullable().optional(),
  date: z.string().nullable().optional(), booksSha256: z.string().nullable().optional(), sourceSha256: z.string().nullable().optional(),
  booksCanonical: z.string().nullable().optional(),
});
const tieoutV2Schema = z.object({
  version: z.literal(2), batchId: z.string().uuid(), asOf: z.string(),
  firstDate: z.string().nullable().describe('the date control dates count from: cutoff - 1 with a cutoff (imports-cutoff-v1), else the first date of the package'),
  cutoffDate: z.string().nullable().optional().describe('imports-cutoff-v1: the history cutoff of the batch (options.cutoffDate), null without one'),
  digestVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional()
    .describe('imports-digest-v2 (3: imports-digest-v3): the digest version the digest check compared (options.digestVersion of the batch, else 1); absent on a tie-out stored before it'),
  computedAt: z.string(),
  books: z.enum(['company', 'batch']), fiscalYearStartMonth: z.number().int(),
  controlDates: z.array(z.object({ asOf: z.string(), fiscalYearEnd: z.boolean() })),
  checks: z.array(z.object({
    check: v2CheckName, required: z.boolean(), status: v2Status, code: z.string().nullable(),
    dates: z.array(z.object({
      asOf: z.string(), status: v2Status, sourceRows: z.number().int(), sourceTotalExact: exact.nullable(), booksTotalExact: exact.nullable(),
      differenceCount: z.number().int(),
    })),
    differenceCount: z.number().int(), differences: z.array(v2DifferenceSchema), truncated: z.boolean(),
  })),
  info: z.object({
    controlRows: z.record(z.number().int()),
    salesTaxPayableWithoutTaxRows: z.object({ count: z.number().int(), amountExact: exact }),
    clearedNotReconciled: z.number().int().nullable(),
    openingReconciliations: z.object({ accounts: z.number().int(), lines: z.number().int(), otherAccountLines: z.number().int() }).nullable(),
    historyInventoryAtLast: z.object({ accountId: z.string().uuid(), booksExact: exact }).nullable(),
    entriesNotFromImport: z.number().int(),
    keySets: z.array(z.object({
      entityKind: z.enum(['account', 'contact', 'tag']), entityId: z.string().uuid(), group: z.enum(['inventory']).nullable(), sourceKeys: z.array(z.string()),
    })),
  }),
  differenceCount: z.number().int(), missingCount: z.number().int(), allZero: z.boolean(), verifiedAt: z.string().nullable(),
});
const anyTieoutSchema = z.union([tieoutSchema, tieoutV2Schema]);

const TIEOUT_V2_DOC = 'U-309 (imports-tieout-v2): a qbd_sdk batch answers version 2 (requireReference does not apply): the '
  + 'package\'s staged controls against the whole company at every control date (each fiscal year-end from the one containing '
  + 'the first date up to before the last date L, then L; controlDates). checks[] per check {check, required, status '
  + 'match|differs|not_supplied|not_comparable (cash_pl of a batch with a cutoffDate, imports-cutoff-v1), code (TIEOUT_CONTROL_MISSING when a date is not supplied), dates[{asOf, status, sourceRows, '
  + 'sourceTotalExact, booksTotalExact, differenceCount}], differenceCount, differences (the first 100, by date then source key), '
  + 'truncated}. Required: whole_company (empty at commit), trial_balance (every date; per account in trial balance '
  + 'presentation: balance sheet cumulative, income and expense fiscal year to date, earlier years in retained earnings; debit '
  + '- credit; merged source accounts one row; the inventory asset accounts with "Inventory before conversion" one group), '
  + 'ar_aging and ap_aging (every date; per customer, jobs rolled up, debit positive; per vendor, credit positive), inventory '
  + '(L; per item quantity and value), open_doc (L; per source transaction id, A/R debit positive, A/P credit positive), '
  + 'sales_tax_owed (L, accrual; per agency = the parentKey of the per-item rows), sales_tax_unassigned (L; Sales Tax Payable '
  + 'not owed to an agency: books balance - owed vs -(trial balance controls of the Sales Tax Payable accounts) - Σ owed '
  + 'controls), reconciled (per bank or card account, the latest row per key), digest (L; per source transaction id, '
  + 'SHA-256 of the canonical form in packages/shared/src/utils/import-digest.ts, golden vectors in '
  + 'packages/shared/fixtures/import-digest-golden.json; a difference carries date, booksSha256, sourceSha256 and '
  + 'booksCanonical), outside_entries (L; company transactions not from the batch dated on or before L: none). Information '
  + '(never gating): txn_count (per source type and date), cash_pl (per account, fiscal year to date, cash basis; income credit '
  + '- debit, expenses debit - credit), info {controlRows, salesTaxPayableWithoutTaxRows {count, amountExact}, '
  + 'clearedNotReconciled, openingReconciliations, historyInventoryAtLast, entriesNotFromImport, keySets (engine records '
  + 'several source records became: the digest key sets)}. not_supplied: no staged row of the check\'s kind on the date while '
  + 'the books have something to compare. Every difference: {check, asOf, sourceKeys (source ids), entityKind, entityId '
  + '(engine id), group, reason differs|books_only|source_only|unresolved_key|duplicate_control, sourceExact, booksExact, '
  + 'diffExact (books - source), quantities for inventory, counts for reconciled and txn_count}; exact decimal strings, never '
  + 'names. allZero only when every required check is match at every date.';

const TIEOUT_COST_DOC = 'P35.1 review E-S4 (imports-review-fixes-v2), version 2: one tie-out run per batch at a time (409 '
  + 'IMPORT_BUSY {batchId, operation: tieout} while another runs, tie-out or verify); its reads run under a statement '
  + 'timeout (503 TIEOUT_TIMEOUT {batchId, timeoutMs}).';

importsRouter.post('/batches/:id/tieout', validate(importTieoutRequestSchema), describe({
  summary: 'Tie out a committed import batch (imports-tieout-v1, imports-tieout-v2)',
  description: 'Compares the batch\'s source files with the books and keeps the result on the batch (GET shows its summary: '
    + 'asOf, books, balanceRows, totals, differenceCount, allZero, counts, verifiedAt; version 2: asOf, books, controlDates, '
    + 'differenceCount, missingCount, allZero, verifiedAt, checks [{check, required, status, differenceCount}]). A verified '
    + 'batch answers the tie-out kept at verify (its source rows are deleted). ' + TIEOUT_DOC + ' ' + TIEOUT_V2_DOC + ' '
    + TIEOUT_COST_DOC,
  tags: ['Imports'],
  body: importTieoutRequestSchema,
  response: anyTieoutSchema,
}), async (req, res) => {
  const id = uuidParam.parse(req.params['id']);
  res.json(await tieoutService.runTieout(req.tenantId, req.companyId, id, req.body));
});

importsRouter.post('/batches/:id/verify', requireImportAdmin, requireBulkImportWrite, validate(importTieoutRequestSchema), describe({
  summary: 'Verify a committed import batch (imports-tieout-v1)',
  description: 'Recomputes the tie-out. 409 TIEOUT_NOT_ZERO {batchId, differenceCount, firstDifferences [{section '
    + 'accounts|arItems|apItems|inventoryItems|balanceRows|totals, key (balanceRows: the balance key; totals: ar|ap|inventory; '
    + 'else null), sourceRow, accountId, transactionId, itemId, diffExact, quantityDiff?}] (up to 20, ids only, never names)} unless every difference is exactly 0. Else 200 {batch, tieout}: the '
    + 'batch is verified (verifiedAt, verifiedBy), keeps the tie-out, and the stored parsed rows of its sessions are deleted '
    + '(review S8); one audit row. Verifying a verified batch answers 200 with what it kept. 409 IMPORT_BUSY while another '
    + 'import or undo of the company runs (checked before the tie-out is computed: the tie-out is computed under the '
    + 'company import lock, in the transaction that marks the batch verified and deletes its rows; P31 review S2). '
    + 'Desktop mode: owner or super admin only (403 IMPORT_ADMIN_REQUIRED); server mode: staff with write on Bulk Import (403 PERMISSION_DENIED). Version 2 (qbd_sdk, imports-tieout-v2): 409 '
    + 'TIEOUT_CONTROL_MISSING when a required check is not supplied at some date, else 409 TIEOUT_NOT_ZERO while a required '
    + 'check differs; details {batchId, differenceCount, missingCount, checks [{check, status, differenceCount}] (the failing '
    + 'required checks), missing [{check, asOf}], firstDifferences [{check, asOf, sourceKeys, entityKind, entityId, reason, '
    + 'diffExact, quantityDiff?}] (up to 20)}. ' + TIEOUT_DOC + ' ' + TIEOUT_V2_DOC + ' ' + TIEOUT_COST_DOC,
  tags: ['Imports'],
  body: importTieoutRequestSchema,
  response: z.object({ batch: batchSchema, tieout: anyTieoutSchema }),
}), async (req, res) => {
  const id = uuidParam.parse(req.params['id']);
  res.json(await tieoutService.verifyBatch(req.tenantId, req.companyId, req.userId, id, req.body));
});

const spotCheckOutSchema = z.object({
  items: z.array(z.object({ key: z.string(), label: z.string(), done: z.boolean(), note: z.string().nullable().optional() })),
  updatedAt: z.string(), updatedBy: z.string().uuid(),
});

importsRouter.put('/batches/:id/spot-check', validate(importSpotCheckSchema), describe({
  summary: 'Save the spot-check list of an import batch (imports-tieout-v1)',
  description: 'Replaces the batch\'s spot-check list {items [{key, label, done, note?}]} (up to 200) and answers {spotCheck '
    + '{items, updatedAt, updatedBy}}; GET /imports/batches/:id returns it as batch.spotCheck. A committed batch only (409 '
    + 'IMPORT_BATCH_NOT_COMMITTED / IMPORT_BATCH_UNDONE).',
  tags: ['Imports'],
  body: importSpotCheckSchema,
  response: z.object({ spotCheck: spotCheckOutSchema }),
}), async (req, res) => {
  const id = uuidParam.parse(req.params['id']);
  const spotCheck = await tieoutService.saveSpotCheck(req.tenantId, req.companyId, req.userId, id, req.body.items);
  res.json({ spotCheck });
});

importsRouter.get('/batches/:id/transactions', describe({
  summary: 'List the transactions an import batch created (imports-tieout-v1)',
  description: 'U-271: by date then id, paged (pass nextCursor back as cursor; null on the last page); txnType filters '
    + '(e.g. invoice, bill, journal_entry). total counts every match (for sampling). Each: {id, txnType, txnDate, txnNumber, '
    + 'vendorInvoiceNumber, status, contactId, contactName, total (exact; a journal entry\'s debits), sourceId (the source '
    + 'transaction id, U-309)}. Empty after undo. U-309 (imports-tieout-v2) drill-down filters: accountId / lineItemId (a line'
    + 'on it), contactId (the header or a line), dateFrom, dateTo, sourceId, and check: digest or open_doc (a qbd_sdk batch\'s '
    + 'transactions the v2 tie-out finds different; none once verified), outside_entries (the company\'s '
    + 'transactions NOT from the batch dated on or before its last date). 422 TIEOUT_CHECK_UNAVAILABLE for check on a batch '
    + 'that is not a committed qbd_sdk batch. P35.1 review E-S4 (imports-review-fixes-v2): digest and open_doc read the '
    + 'tie-out stored by the last POST .../tieout or /verify (every transaction it found different), never computed again '
    + 'per page; 409 TIEOUT_NOT_RUN {batchId, check} when none is stored.',
  tags: ['Imports'],
  query: importBatchTransactionsQuerySchema,
  response: z.object({
    transactions: z.array(z.object({
      id: z.string().uuid(), txnType: z.string(), txnDate: z.string(), txnNumber: z.string().nullable(),
      vendorInvoiceNumber: z.string().nullable(), status: z.string(), contactId: z.string().uuid().nullable(),
      contactName: z.string().nullable(), total: z.string(), sourceId: z.string().nullable(),
    })),
    nextCursor: z.string().nullable(),
    total: z.number().int(),
  }),
}), async (req, res) => {
  const id = uuidParam.parse(req.params['id']);
  const q = importBatchTransactionsQuerySchema.parse(req.query);
  res.json(await tieoutService.listBatchTransactions(req.tenantId, req.companyId, id, q));
});

// ── POST /imports/upload ──────────────────────────────────────────
//
// Multipart form-data: `file` plus scalar fields `kind`,
// `sourceSystem`, optional `options` (JSON string). Returns the new
// session row, a small preview of canonical rows, and any validation
// errors discovered at parse time.
importsRouter.post('/upload', upload.single('file'), async (req, res) => {
  if (!req.file) throw AppError.badRequest('No file uploaded.', 'IMPORT_NO_FILE');
  // Magic-byte check before we hand bytes to a CSV / XLSX parser.
  verifyImportContent(req.file);

  const kind = importKindSchema.parse(req.body['kind']);
  const sourceSystem = sourceSystemSchema.parse(req.body['sourceSystem']);

  // `options` arrives as a JSON-encoded string when sent via form-data.
  // Allow it to be absent or empty.
  let options: ImportUploadOptions = {};
  if (req.body['options']) {
    const raw = typeof req.body['options'] === 'string' ? req.body['options'] : '{}';
    try {
      options = importUploadOptionsSchema.parse(JSON.parse(raw));
    } catch (e) {
      throw AppError.badRequest(
        `options field is not valid JSON or fails schema: ${e instanceof Error ? e.message : String(e)}`,
        'IMPORT_BAD_OPTIONS',
      );
    }
  }

  // U-261: 'post' (default) or 'reference' (a file only compared against).
  const role = req.body['role'] ? importSessionRoleSchema.parse(req.body['role']) : 'post';

  const out = await importsService.createSession({
    tenantId: req.tenantId,
    companyId: req.companyId,
    userId: req.userId,
    file: { originalname: req.file.originalname, buffer: req.file.buffer },
    kind,
    sourceSystem,
    options,
    role,
  });
  res.status(201).json(out);
});

// ── GET /imports ──────────────────────────────────────────────────
// List this company's import sessions (newest first). This is how an
// operator gets BACK to an in-progress session — the duplicate-file
// guard on upload says "open it and commit or delete it", and until
// this route existed there was no way to do that. (The service
// function and the web hook both predate the route; it was never
// wired server-side.)
importsRouter.get('/', async (req, res) => {
  const q = importListQuerySchema.parse(req.query);
  const out = await importsService.listSessions(req.tenantId, req.companyId, q);
  res.json(out);
});

/**
 * P35.1 review E-S3: the one-session routes (GET, commit, DELETE /imports/:id) load a session's rows whole, and
 * DELETE has no admin gate. A qbd_sdk package session is refused before anything is loaded: 409
 * IMPORT_BATCH_KIND_MISMATCH {sessionId, kind: qbd_sdk_package, batchId} (read the batch with GET
 * /imports/batches/:id, discard it with DELETE /imports/batches/:id).
 */
async function refusePackageSession(req: Request, id: string): Promise<void> {
  if (!uuidParam.safeParse(id).success) return;
  const [s] = await db.select({ kind: importSessions.kind, batchId: importSessions.batchId }).from(importSessions).where(and(
    eq(importSessions.id, id), eq(importSessions.tenantId, req.tenantId), eq(importSessions.companyId, req.companyId),
  )).limit(1);
  if (s?.kind === QBD_SDK_PACKAGE_KIND) {
    throw AppError.conflict('This is a QuickBooks Desktop package; open or discard it through its import.', 'IMPORT_BATCH_KIND_MISMATCH',
      { sessionId: id, kind: s.kind, batchId: s.batchId });
  }
}

// ── GET /imports/:id ──────────────────────────────────────────────
importsRouter.get('/:id', async (req, res) => {
  const id = req.params['id'];
  if (!id) throw AppError.badRequest('Missing session id.');
  await refusePackageSession(req, id);
  const out = await importsService.getSession(req.tenantId, req.companyId, id);
  if (!out) throw AppError.notFound('Import session not found.');
  res.json(out);
});

// ── POST /imports/:id/commit ──────────────────────────────────────
// U-261: commits the session as a one-session batch (kind 'single') in ONE
// database transaction, synchronously; a failure posts nothing.
importsRouter.post('/:id/commit',  requireMaintenanceInLan(), describe({
  summary: 'Commit one import session (one-session batch)',
  description: 'Commits the session as a one-session batch (kind single, U-261) in one database transaction and answers '
    + '{session, result}. A failure posts nothing and leaves the session failed. 409 IMPORT_SESSION_IN_BATCH when the '
    + 'session belongs to a batch (commit the batch); 409 IMPORT_ALREADY_COMMITTED / IMPORT_PERIOD_OVERLAP (U-263); 409 '
    + 'IMPORT_BUSY while another import of the company runs; 409 IMPORT_HAS_ERRORS; 409 IMPORT_TERMINAL. dryRun validates only. '
    + 'In desktop mode a commit (not a dryRun) is owner or super admin only, as a batch commit (403 IMPORT_ADMIN_REQUIRED, U-264); in server mode staff with write on Bulk Import may commit (403 PERMISSION_DENIED). P35.1 '
    + 'review E-S3: GET, commit and DELETE /imports/:id refuse a QuickBooks Desktop package session before loading it (409 '
    + 'IMPORT_BATCH_KIND_MISMATCH {sessionId, kind, batchId}; use /imports/batches/:id).',
  tags: ['Imports'],
}), async (req, res) => {
  const id = req.params['id'];
  if (!id) throw AppError.badRequest('Missing session id.');
  await refusePackageSession(req, id);
  const parsed = importCommitSchema.parse(req.body ?? {});
  // U-264 (E1 open point): posting through the old route needs the same right
  // as a batch commit; a dry run posts nothing and stays open to staff.
  if (!parsed.dryRun && !isImportAdmin(req)) throw importAdminRequired();
  if (!parsed.dryRun) await assertBulkImportWrite(req);
  const out = await importsService.commitSession(
    req.tenantId,
    req.companyId,
    req.userId,
    id,
    parsed,
  );
  res.json(out);
});

// ── DELETE /imports/:id ───────────────────────────────────────────
importsRouter.delete('/:id', requireBulkImportWrite, async (req, res) => {
  const id = req.params['id'];
  if (!id) throw AppError.badRequest('Missing session id.');
  await refusePackageSession(req, id);
  const ok = await importsService.deleteSession(req.tenantId, req.companyId, id);
  if (!ok) throw AppError.notFound('Import session not found.');
  res.status(204).end();
});

// ── GET /imports ──────────────────────────────────────────────────
importsRouter.get('/', async (req, res) => {
  const filters = importListQuerySchema.parse(req.query);
  const out = await importsService.listSessions(req.tenantId, req.companyId, filters);
  res.json(out);
});
