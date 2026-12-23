// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import crypto from 'node:crypto';
import { and, count, desc, eq, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  portalReceipts,
  transactions,
  contacts,
  companies,
  documentRequests,
  portalContacts,
  portalContactCompanies,
} from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { getProviderForTenant } from './storage/storage-provider.factory.js';
import { tenantStorageKey } from './storage/storage-keys.js';
import { auditLog } from '../middleware/audit.js';

// VIBE_MYBOOKS_PRACTICE_BUILD_PLAN Phase 18 — Receipt Inbox.
// Upload pipeline + match algorithm + inbox. The OCR step itself
// uses the existing AI receipt OCR service (ai-receipt-ocr.service);
// here we only persist what comes back.

const MATCH_AMOUNT_TOLERANCE = 0.02; // ±2%
const MATCH_DATE_TOLERANCE_DAYS = 7;
const AUTO_MATCH_THRESHOLD = 0.85;

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export interface UploadInput {
  tenantId: string;
  companyId: string;
  uploadedBy: string;
  uploadedByType: 'bookkeeper' | 'contact';
  captureSource: 'portal' | 'practice';
  filename: string;
  mimeType: string;
  buffer: Buffer;
  capturedAt?: Date;
  // RECURRING_DOC_REQUESTS_V1 — when set, the upload fulfils a
  // standing document_requests row. The service flips that row to
  // status='submitted' + stamps submitted_receipt_id back.
  documentRequestId?: string;
  /** Multi-file requests: link the file to the request but leave it open
   *  (no submit, no staff email) — the contact presses "I'm done" later
   *  (recurring-doc-request.completeByContact). Unset = complete on upload
   *  (the behaviour Vibe PM and staff captures rely on). */
  keepRequestOpen?: boolean;
}

/**
 * Portal-side authorization for uploads: the contact must be linked to
 * `companyId` via portal_contact_companies, and when a documentRequestId
 * is supplied it must be a request issued to this contact for this
 * company. Called by the public portal route before uploadReceipt (which
 * is also used by staff-side flows and only checks company ∈ tenant).
 */
export async function assertContactMayUploadFor(
  tenantId: string,
  contactId: string,
  companyId: string,
  documentRequestId?: string,
): Promise<{ companyId: string }> {
  const isLinked = async (cid: string): Promise<boolean> => {
    const link = await db
      .select({ contactId: portalContactCompanies.contactId })
      .from(portalContactCompanies)
      .innerJoin(portalContacts, eq(portalContacts.id, portalContactCompanies.contactId))
      .where(and(
        eq(portalContactCompanies.contactId, contactId),
        eq(portalContactCompanies.companyId, cid),
        eq(portalContacts.tenantId, tenantId),
      ))
      .limit(1);
    return link.length > 0;
  };
  if (!(await isLinked(companyId))) throw AppError.notFound('Company not found');
  if (documentRequestId) {
    const dr = await db.query.documentRequests.findFirst({
      where: and(
        eq(documentRequests.tenantId, tenantId),
        eq(documentRequests.id, documentRequestId),
      ),
    });
    if (!dr || dr.contactId !== contactId) {
      throw AppError.notFound('Document request not found');
    }
    // The portal dashboard lists every pending request for the contact
    // regardless of which company is active, but posts the ACTIVE company.
    // A request issued for another company the contact is linked to must
    // still be fulfillable — file it under the request's own company so it
    // lands in the right inbox — while a request for a company the contact
    // is NOT linked to stays a 404.
    if (dr.companyId && dr.companyId !== companyId) {
      if (!(await isLinked(dr.companyId))) throw AppError.notFound('Document request not found');
      return { companyId: dr.companyId };
    }
  }
  return { companyId };
}

export async function uploadReceipt(input: UploadInput): Promise<{
  id: string;
  duplicate: boolean;
}> {
  const co = await db.query.companies.findFirst({
    where: and(eq(companies.tenantId, input.tenantId), eq(companies.id, input.companyId)),
  });
  if (!co) throw AppError.notFound('Company not found');

  const hash = sha256(input.buffer);

  // 18.8 — duplicate detection within inbox by content hash.
  const dup = await db.query.portalReceipts.findFirst({
    where: and(
      eq(portalReceipts.tenantId, input.tenantId),
      eq(portalReceipts.contentSha256, hash),
    ),
  });
  if (dup) {
    // Even on a content-hash dupe, still link the dupe to the
    // document request the user was trying to fulfil — otherwise
    // re-uploading "the same statement" appears to do nothing on
    // the practice dashboard.
    if (input.documentRequestId) {
      const recurDoc = await import('./recurring-doc-request.service.js');
      if (!input.keepRequestOpen) {
        await recurDoc.markFulfilledByReceipt(input.tenantId, input.documentRequestId, dup.id);
      }
      await db
        .update(portalReceipts)
        .set({ documentRequestId: input.documentRequestId, updatedAt: new Date() })
        .where(eq(portalReceipts.id, dup.id));
      if (!input.keepRequestOpen) notifyStaffAfterPortalUpload(input, dup.id);
    }
    return { id: dup.id, duplicate: true };
  }

  const provider = await getProviderForTenant(input.tenantId);
  const storageKey = tenantStorageKey(
    input.tenantId,
    'receipts',
    `${crypto.randomUUID()}-${input.filename.replace(/[^A-Za-z0-9._-]/g, '_')}`,
  );
  await provider.upload(storageKey, input.buffer, {
    fileName: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.buffer.length,
  });

  const inserted = await db
    .insert(portalReceipts)
    .values({
      tenantId: input.tenantId,
      companyId: input.companyId,
      captureSource: input.captureSource,
      uploadedBy: input.uploadedBy,
      uploadedByType: input.uploadedByType,
      storageKey,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.buffer.length,
      contentSha256: hash,
      status: 'pending_ocr',
      capturedAt: input.capturedAt ?? new Date(),
      documentRequestId: input.documentRequestId ?? null,
    })
    .returning({ id: portalReceipts.id });
  const row = inserted[0];
  if (!row) throw AppError.badRequest('Insert failed');

  await auditLog(input.tenantId, 'create', 'portal_receipt', row.id, null, {
    companyId: input.companyId,
    filename: input.filename,
    sizeBytes: input.buffer.length,
    captureSource: input.captureSource,
    documentRequestId: input.documentRequestId ?? null,
  }, input.uploadedBy);

  if (input.documentRequestId) {
    // STATEMENT_AUTO_IMPORT_V1 — when the doc-request asks for a bank
    // statement, route the upload into the bank-feed import pipeline
    // instead of (or in addition to) the receipts inbox. Falls back
    // to the regular receipt-OCR flow when the document type isn't a
    // statement OR the feature flag is off for this tenant.
    const recurDoc = await import('./recurring-doc-request.service.js');
    const docReq = await db.query.documentRequests.findFirst({
      where: and(
        eq(documentRequests.tenantId, input.tenantId),
        eq(documentRequests.id, input.documentRequestId),
      ),
    });

    const stmt = await import('./statement-routing.service.js');
    if (docReq && stmt.isStatementDocumentType(docReq.documentType)) {
      const flags = await import('./feature-flags.service.js');
      const enabled = await flags.isEnabled(input.tenantId, 'STATEMENT_AUTO_IMPORT_V1');
      if (enabled) {
        await stmt.routeStatementUpload({
          tenantId: input.tenantId,
          receiptId: row.id,
          documentRequestId: docReq.id,
          contactId: docReq.contactId,
          recurringId: docReq.recurringId,
          documentType: docReq.documentType,
          fulfil: !input.keepRequestOpen,
        });
        // routeStatementUpload handles markFulfilledByReceipt itself
        // on the imported path; on awaits_routing we leave the
        // request pending so the CPA's manual-route action can close
        // it. A kept-open request completes on "I'm done" instead.
        if (!input.keepRequestOpen) notifyStaffAfterPortalUpload(input, row.id);
        return { id: row.id, duplicate: false };
      }
    }

    // Default path: just mark the request fulfilled (matches today's
    // behavior for non-statement document types).
    if (!input.keepRequestOpen) {
      await recurDoc.markFulfilledByReceipt(input.tenantId, input.documentRequestId, row.id);
      notifyStaffAfterPortalUpload(input, row.id);
    }
  }

  return { id: row.id, duplicate: false };
}

// Fire-and-forget staff email for a CLIENT upload against a document
// request. Deliberately not awaited: the upload response must not wait
// on SMTP, and the notifier is best-effort by contract (never throws).
// Practice-side captures (a staffer filing a document on the client's
// behalf) don't notify — staff already know.
function notifyStaffAfterPortalUpload(input: UploadInput, receiptId: string): void {
  if (input.captureSource !== 'portal' || !input.documentRequestId) return;
  const documentRequestId = input.documentRequestId;
  void import('./recurring-doc-request.service.js')
    .then((recurDoc) => recurDoc.notifyStaffOfSubmission(input.tenantId, documentRequestId, receiptId))
    .catch((e: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('[portal-receipts] staff notification failed', e instanceof Error ? e.message : e);
    });
}

// 18.4 — patch the OCR result onto an existing receipt + run the
// matching algorithm. Caller is the OCR worker (or the bookkeeper
// "rerun OCR" action).
export interface OcrResult {
  vendor?: string | null;
  date?: string | null;
  total?: string | number | null;
  tax?: string | number | null;
  lineItems?: unknown;
  raw?: unknown;
  failed?: boolean;
}

export async function applyOcrResult(
  tenantId: string,
  receiptId: string,
  result: OcrResult,
): Promise<{ matched: boolean; transactionId?: string; score?: number }> {
  const receipt = await db.query.portalReceipts.findFirst({
    where: and(eq(portalReceipts.tenantId, tenantId), eq(portalReceipts.id, receiptId)),
  });
  if (!receipt) throw AppError.notFound('Receipt not found');

  if (result.failed) {
    await db
      .update(portalReceipts)
      .set({ status: 'ocr_failed', updatedAt: new Date() })
      .where(eq(portalReceipts.id, receiptId));
    return { matched: false };
  }

  const total = result.total !== null && result.total !== undefined ? String(result.total) : null;
  const tax = result.tax !== null && result.tax !== undefined ? String(result.tax) : null;

  await db
    .update(portalReceipts)
    .set({
      extractedVendor: result.vendor ?? null,
      extractedDate: result.date ?? null,
      extractedTotal: total,
      extractedTax: tax,
      extractedLineItems: (result.lineItems ?? null) as never,
      extractedRaw: (result.raw ?? null) as never,
      status: 'unmatched',
      updatedAt: new Date(),
    })
    .where(eq(portalReceipts.id, receiptId));

  // 18.5 — try to auto-match.
  const candidates = await suggestMatches(tenantId, receiptId);
  const top = candidates[0];
  if (top && top.score >= AUTO_MATCH_THRESHOLD) {
    await db
      .update(portalReceipts)
      .set({
        status: 'auto_matched',
        matchedTransactionId: top.transactionId,
        matchScore: top.score.toFixed(4),
        updatedAt: new Date(),
      })
      .where(eq(portalReceipts.id, receiptId));
    return { matched: true, transactionId: top.transactionId, score: top.score };
  }
  return { matched: false };
}

export interface MatchCandidate {
  transactionId: string;
  vendor: string | null;
  amount: string;
  txnDate: string;
  score: number;
  reasons: string[];
}

function fuzzy(a: string | null | undefined, b: string | null | undefined): number {
  if (!a || !b) return 0;
  const aN = a.toLowerCase().replace(/[^a-z0-9]/g, '');
  const bN = b.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (aN === bN) return 1;
  if (aN.includes(bN) || bN.includes(aN)) return 0.8;
  // Trivial token overlap.
  const aT = new Set(aN.match(/.{1,3}/g) ?? []);
  const bT = new Set(bN.match(/.{1,3}/g) ?? []);
  const overlap = [...aT].filter((t) => bT.has(t)).length;
  const max = Math.max(aT.size, bT.size, 1);
  return overlap / max;
}

/** `companyId`: only that company's transactions and the ones stamped with no company. */
export async function suggestMatches(
  tenantId: string,
  receiptId: string,
  companyId?: string,
): Promise<MatchCandidate[]> {
  const receipt = await db.query.portalReceipts.findFirst({
    where: and(eq(portalReceipts.tenantId, tenantId), eq(portalReceipts.id, receiptId)),
  });
  if (!receipt) throw AppError.notFound('Receipt not found');
  if (!receipt.extractedTotal) return [];

  const target = Number(receipt.extractedTotal);
  if (!Number.isFinite(target) || target <= 0) return [];

  const min = (target * (1 - MATCH_AMOUNT_TOLERANCE)).toFixed(4);
  const max = (target * (1 + MATCH_AMOUNT_TOLERANCE)).toFixed(4);

  // Date window.
  let dateMin: string;
  let dateMax: string;
  if (receipt.extractedDate) {
    const base = new Date(`${receipt.extractedDate}T00:00:00Z`);
    dateMin = new Date(base.getTime() - MATCH_DATE_TOLERANCE_DAYS * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    dateMax = new Date(base.getTime() + MATCH_DATE_TOLERANCE_DAYS * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
  } else {
    // No date — search the last 60 days.
    const today = new Date();
    dateMax = today.toISOString().slice(0, 10);
    dateMin = new Date(today.getTime() - 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  const txns = await db
    .select({
      id: transactions.id,
      total: transactions.total,
      txnDate: transactions.txnDate,
      contactId: transactions.contactId,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.tenantId, tenantId),
        sql`${transactions.total} BETWEEN ${min} AND ${max}`,
        gte(transactions.txnDate, dateMin),
        lte(transactions.txnDate, dateMax),
        sql`${transactions.voidedAt} IS NULL`,
        companyId ? or(isNull(transactions.companyId), eq(transactions.companyId, companyId)) : undefined,
      ),
    )
    .limit(50);

  if (txns.length === 0) return [];

  // Pull vendor names for all candidate txns.
  const contactIds = [...new Set(txns.map((t) => t.contactId).filter((x): x is string => !!x))];
  const contactMap = new Map<string, string>();
  if (contactIds.length > 0) {
    const cs = await db
      .select({ id: contacts.id, name: contacts.displayName })
      .from(contacts)
      .where(
        and(
          eq(contacts.tenantId, tenantId),
          inArray(contacts.id, contactIds),
        ),
      );
    for (const c of cs) contactMap.set(c.id, c.name);
  }

  const candidates: MatchCandidate[] = [];
  for (const txn of txns) {
    const txnTotal = Number(txn.total ?? 0);
    const amountScore = 1 - Math.min(Math.abs(txnTotal - target) / target, 1);
    const txnDateMs = new Date(`${txn.txnDate}T00:00:00Z`).getTime();
    const baseDate = receipt.extractedDate
      ? new Date(`${receipt.extractedDate}T00:00:00Z`).getTime()
      : Date.now();
    const dayDelta = Math.abs(txnDateMs - baseDate) / (24 * 60 * 60 * 1000);
    const dateScore = Math.max(0, 1 - dayDelta / MATCH_DATE_TOLERANCE_DAYS);
    const vendor = txn.contactId ? contactMap.get(txn.contactId) ?? null : null;
    const vendorScore = fuzzy(vendor, receipt.extractedVendor);
    // Weighted blend per the build plan: amount 0.5, date 0.3, vendor 0.2.
    const score = amountScore * 0.5 + dateScore * 0.3 + vendorScore * 0.2;

    const reasons: string[] = [];
    if (amountScore >= 0.95) reasons.push('amount match');
    if (dateScore >= 0.9) reasons.push('date close');
    if (vendorScore >= 0.7) reasons.push('vendor match');

    candidates.push({
      transactionId: txn.id,
      vendor,
      amount: String(txnTotal.toFixed(2)),
      txnDate: txn.txnDate,
      score,
      reasons,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, 10);
}

export async function attachToTransaction(
  tenantId: string,
  bookkeeperUserId: string,
  receiptId: string,
  transactionId: string,
): Promise<void> {
  const receipt = await db.query.portalReceipts.findFirst({
    where: and(eq(portalReceipts.tenantId, tenantId), eq(portalReceipts.id, receiptId)),
  });
  if (!receipt) throw AppError.notFound('Receipt not found');
  const txn = await db.query.transactions.findFirst({
    where: and(eq(transactions.tenantId, tenantId), eq(transactions.id, transactionId)),
  });
  if (!txn) throw AppError.notFound('Transaction not found');

  await db
    .update(portalReceipts)
    .set({
      status: 'manually_matched',
      matchedTransactionId: transactionId,
      matchScore: '1.0000',
      updatedAt: new Date(),
    })
    .where(eq(portalReceipts.id, receiptId));

  await auditLog(tenantId, 'update', 'portal_receipt_attach', receiptId, null, { transactionId }, bookkeeperUserId);
}

export async function dismissReceipt(
  tenantId: string,
  bookkeeperUserId: string,
  receiptId: string,
): Promise<void> {
  await db
    .update(portalReceipts)
    .set({ status: 'dismissed', updatedAt: new Date() })
    .where(and(eq(portalReceipts.tenantId, tenantId), eq(portalReceipts.id, receiptId)));
  await auditLog(tenantId, 'update', 'portal_receipt_dismiss', receiptId, null, null, bookkeeperUserId);
}

export interface InboxRow {
  id: string;
  filename: string;
  status: string;
  capturedAt: Date;
  uploadedBy: string;
  captureSource: string;
  extractedVendor: string | null;
  extractedTotal: string | null;
  extractedDate: string | null;
  matchedTransactionId: string | null;
  matchScore: string | null;
  companyId: string;
  companyName: string;
}

export const RECEIPT_INBOX_SORT_KEYS = ['filename', 'companyName', 'extractedVendor', 'extractedTotal', 'status', 'captureSource', 'capturedAt'] as const;
export type ReceiptInboxSortKey = (typeof RECEIPT_INBOX_SORT_KEYS)[number];

function inboxOrderExpr(key: ReceiptInboxSortKey) {
  switch (key) {
    case 'filename': return sql`LOWER(${portalReceipts.filename})`;
    case 'companyName': return sql`LOWER(${companies.businessName})`;
    case 'extractedVendor': return sql`LOWER(${portalReceipts.extractedVendor})`;
    case 'extractedTotal': return sql`CAST(${portalReceipts.extractedTotal} AS DECIMAL)`;
    case 'status': return sql`${portalReceipts.status}`;
    case 'captureSource': return sql`${portalReceipts.captureSource}`;
    case 'capturedAt':
    default: return sql`${portalReceipts.capturedAt}`;
  }
}

export async function listInbox(
  tenantId: string,
  opts: {
    status?: string; companyId?: string; uploadedBy?: string; limit?: number; offset?: number;
    // Server-side column sort (the inbox paginates). Default: newest first.
    sortBy?: ReceiptInboxSortKey; sortDir?: 'asc' | 'desc';
  } = {},
): Promise<{ receipts: InboxRow[]; total: number }> {
  const filters: ReturnType<typeof eq>[] = [eq(portalReceipts.tenantId, tenantId)];
  if (opts.status && opts.status !== 'all') {
    filters.push(eq(portalReceipts.status, opts.status));
  }
  if (opts.companyId) filters.push(eq(portalReceipts.companyId, opts.companyId));
  if (opts.uploadedBy) filters.push(eq(portalReceipts.uploadedBy, opts.uploadedBy));

  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);

  const rows = await db
    .select({
      id: portalReceipts.id,
      filename: portalReceipts.filename,
      status: portalReceipts.status,
      capturedAt: portalReceipts.capturedAt,
      uploadedBy: portalReceipts.uploadedBy,
      captureSource: portalReceipts.captureSource,
      extractedVendor: portalReceipts.extractedVendor,
      extractedTotal: portalReceipts.extractedTotal,
      extractedDate: portalReceipts.extractedDate,
      matchedTransactionId: portalReceipts.matchedTransactionId,
      matchScore: portalReceipts.matchScore,
      companyId: portalReceipts.companyId,
      companyName: companies.businessName,
    })
    .from(portalReceipts)
    .innerJoin(companies, eq(portalReceipts.companyId, companies.id))
    .where(and(...filters))
    .orderBy(
      sql`${inboxOrderExpr(opts.sortBy ?? 'capturedAt')} ${(opts.sortDir ?? 'desc') === 'asc' ? sql`ASC` : sql`DESC`} NULLS LAST`,
      desc(portalReceipts.capturedAt),
      desc(portalReceipts.id),
    )
    .limit(limit)
    .offset(offset);

  const [countRow] = await db
    .select({ total: count() })
    .from(portalReceipts)
    .innerJoin(companies, eq(portalReceipts.companyId, companies.id))
    .where(and(...filters));

  return { receipts: rows, total: countRow?.total ?? 0 };
}

export async function getReceipt(tenantId: string, id: string) {
  const r = await db.query.portalReceipts.findFirst({
    where: and(eq(portalReceipts.tenantId, tenantId), eq(portalReceipts.id, id)),
  });
  if (!r) throw AppError.notFound('Receipt not found');
  return r;
}

/**
 * Fetch a receipt's stored bytes for inline viewing/download.
 *
 * Tenant-scoped by the same rule as every other read here: the row must
 * belong to the caller's tenant, so a receipt id from another firm 404s
 * rather than leaking a client document. Provider-first with the same
 * shape as attachment.service.download so both viewers behave alike.
 */
export async function getReceiptFile(
  tenantId: string,
  receiptId: string,
): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
  const receipt = await db.query.portalReceipts.findFirst({
    where: and(eq(portalReceipts.tenantId, tenantId), eq(portalReceipts.id, receiptId)),
  });
  if (!receipt) throw AppError.notFound('Receipt not found');
  if (!receipt.storageKey) throw AppError.notFound('Receipt has no stored file');

  const provider = await getProviderForTenant(tenantId);
  let buffer: Buffer;
  try {
    buffer = await provider.download(receipt.storageKey);
  } catch {
    throw AppError.notFound('File not found in storage');
  }
  return {
    buffer,
    filename: receipt.filename || 'receipt',
    mimeType: receipt.mimeType || 'application/octet-stream',
  };
}

// ── Portal contact: their own uploads ───────────────────────────────
// Receipts sent with the portal's receipt button carry no document request;
// files sent against a document request carry one. The dashboard tile and
// the capture page's "Your uploads" list separate the two.

export type ContactUploadKind = 'receipt' | 'request' | 'all';

// Superset of InboxRow so existing consumers of GET /portal/receipts
// (the dashboard, the Vibe PM peer API) keep every field they had.
export interface ContactUploadRow extends InboxRow {
  mimeType: string | null;
  sizeBytes: number | null;
  documentRequestId: string | null;
  /** The request's description ("Sept 2025 Amex statement"), when sent against one. */
  requestDescription: string | null;
  requestPeriodLabel: string | null;
}

export async function listContactUploads(
  tenantId: string,
  opts: { companyId: string; contactId: string; kind?: ContactUploadKind; limit?: number },
): Promise<ContactUploadRow[]> {
  const conds = [
    eq(portalReceipts.tenantId, tenantId),
    eq(portalReceipts.companyId, opts.companyId),
    eq(portalReceipts.uploadedBy, opts.contactId),
    eq(portalReceipts.uploadedByType, 'contact'),
  ];
  if (opts.kind === 'receipt') conds.push(sql`${portalReceipts.documentRequestId} IS NULL`);
  if (opts.kind === 'request') conds.push(sql`${portalReceipts.documentRequestId} IS NOT NULL`);
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
  return db
    .select({
      id: portalReceipts.id,
      filename: portalReceipts.filename,
      status: portalReceipts.status,
      capturedAt: portalReceipts.capturedAt,
      uploadedBy: portalReceipts.uploadedBy,
      captureSource: portalReceipts.captureSource,
      extractedVendor: portalReceipts.extractedVendor,
      extractedTotal: portalReceipts.extractedTotal,
      extractedDate: portalReceipts.extractedDate,
      matchedTransactionId: portalReceipts.matchedTransactionId,
      matchScore: portalReceipts.matchScore,
      companyId: portalReceipts.companyId,
      companyName: companies.businessName,
      mimeType: portalReceipts.mimeType,
      sizeBytes: portalReceipts.sizeBytes,
      documentRequestId: portalReceipts.documentRequestId,
      requestDescription: documentRequests.description,
      requestPeriodLabel: documentRequests.periodLabel,
    })
    .from(portalReceipts)
    .innerJoin(companies, eq(portalReceipts.companyId, companies.id))
    .leftJoin(documentRequests, and(
      eq(documentRequests.id, portalReceipts.documentRequestId),
      eq(documentRequests.tenantId, portalReceipts.tenantId),
    ))
    .where(and(...conds))
    .orderBy(desc(portalReceipts.capturedAt))
    .limit(limit);
}

/** A portal contact may open only a file they uploaded themselves. */
export async function getContactUploadFile(
  tenantId: string,
  contactId: string,
  receiptId: string,
): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
  const receipt = await db.query.portalReceipts.findFirst({
    where: and(
      eq(portalReceipts.tenantId, tenantId),
      eq(portalReceipts.id, receiptId),
      eq(portalReceipts.uploadedBy, contactId),
      eq(portalReceipts.uploadedByType, 'contact'),
    ),
  });
  if (!receipt) throw AppError.notFound('File not found');
  return getReceiptFile(tenantId, receipt.id);
}
