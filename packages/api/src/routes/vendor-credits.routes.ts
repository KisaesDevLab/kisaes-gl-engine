// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import { z } from 'zod';
import { createVendorCreditSchema, voidTransactionSchema, csvEnumSet, recordStatusFilterValues, billDuplicateCheckQuerySchema } from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { requireResource } from '../middleware/permission.js';
import { companyContext } from '../middleware/company.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { closingPasswordLimiter } from '../middleware/closing-password-limiter.js';
import { lockContextMiddleware } from '../services/lock-context.js';
import { idempotent } from '../middleware/idempotent.js';
import * as vendorCreditService from '../services/vendor-credit.service.js';
import { findDuplicateBill } from '../services/bill-capture.service.js';
import { pickEnum } from '../utils/list-query.js';
import { AppError } from '../utils/errors.js';
import { INVENTORY_ROUTE_NOTE } from '../services/inventory-costing.service.js';
import { inventoryWarningsContext } from '../services/inventory-warnings-context.js';
import { HISTORICAL_EDIT_NOTE, SOURCE_NOTE, recordResponseDoc } from '../services/imports/historical-lock.js';

export const vendorCreditsRouter = Router();
vendorCreditsRouter.use(authenticate);
// NEGATIVE_STOCK warnings of the costing walk on the reply (U-158).
vendorCreditsRouter.use(inventoryWarningsContext);
vendorCreditsRouter.use(companyContext);
vendorCreditsRouter.use(requireResource('vendor_credits'));

// Closed periods (U-83, ap-closing-v1): limiter → lock context → validate,
// as on checks and bills.
const closingPasswordDoc = z.string().optional().describe('closing-date password (closing-password-v1); never stored or echoed');
const closedPeriodNote = `${INVENTORY_ROUTE_NOTE} ` + 'A credit dated on or before the closing date (for an edit, the old or the new date) needs closingPassword (or a staff overrideConfirmed): ' +
  '423 TB_PERIOD_LOCKED, 403 CLOSING_PASSWORD_INVALID, 429 CLOSING_PASSWORD_RATE_LIMIT (ap-closing-v1).';
const lineRules = 'Lines take itemId, quantity, unitPrice, tagId and contactId as bill lines do (bill-lines-v1); isBillable may only be false or absent.';
const creditBodyDoc = createVendorCreditSchema.extend({ closingPassword: closingPasswordDoc, overrideConfirmed: z.boolean().optional() });
const voidBodyDoc = voidTransactionSchema.extend({ closingPassword: closingPasswordDoc, overrideConfirmed: z.boolean().optional() });
const idParams = z.object({ id: z.string().uuid() });
// GET / status filter (bill-list-status-v1).
const creditStatusQuery = csvEnumSet(recordStatusFilterValues);

// Idempotency-Key on create, edit and void (idempotency-ap-v1; after the
// closed-period middleware, before validation). Refusals (409 STALE,
// CREDIT_APPLIED, TXN_DEPOSITED, ...) are never stored.
const keyedCreditCreate = idempotent({
  successStatus: 201,
  replay: async (req, entity) => ({ credit: await vendorCreditService.getVendorCredit(req.tenantId, entity!.id, req.companyId) }),
});
const keyedCreditById = idempotent({
  successStatus: 200,
  replay: async (req) => ({ credit: await vendorCreditService.getVendorCredit(req.tenantId, req.params['id']!, req.companyId) }),
});

vendorCreditsRouter.get('/', describe({
  summary: 'List vendor credits',
  description: 'Rows carry vendorInvoiceNumber, status and updatedAt; search also matches vendorInvoiceNumber. '
    + 'status (bill-list-status-v1): posted, void or both comma-joined, omitted = every credit; an unknown value is 400 VALIDATION_ERROR. '
    + 'A void credit keeps its old balanceDue.',
  query: z.object({
    contactId: z.string().uuid().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    search: z.string().optional(),
    status: creditStatusQuery,
    sortBy: z.enum(vendorCreditService.VENDOR_CREDIT_SORT_KEYS).optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
    limit: z.coerce.number().int().optional(),
    offset: z.coerce.number().int().optional(),
  }),
}), async (req, res) => {
  const status = creditStatusQuery.safeParse(req.query['status']);
  if (!status.success) throw AppError.badRequest('status must be posted, void or both', 'VALIDATION_ERROR');
  const result = await vendorCreditService.listVendorCredits(req.tenantId, {
    contactId: req.query['contactId'] as string | undefined,
    status: status.data,
    startDate: req.query['startDate'] as string | undefined,
    endDate: req.query['endDate'] as string | undefined,
    search: req.query['search'] as string | undefined,
    sortBy: pickEnum(req.query['sortBy'], vendorCreditService.VENDOR_CREDIT_SORT_KEYS),
    sortDir: pickEnum(req.query['sortDir'], ['asc', 'desc'] as const),
    limit: req.query['limit'] ? Number(req.query['limit']) : undefined,
    offset: req.query['offset'] ? Number(req.query['offset']) : undefined,
  }, req.companyId);
  res.json(result);
});

vendorCreditsRouter.get('/available/:vendorId', async (req, res) => {
  const credits = await vendorCreditService.getAvailableCredits(req.tenantId, req.params['vendorId']!, req.companyId);
  res.json({ credits });
});

// A warning for Enter Vendor Credit (training pass 2026-12-22, no migration),
// read-only, the same as GET /bills/duplicate-check (same query, same
// response): the vendor already has a credit with this credit memo number
// (vendorInvoiceNumber). Void and deleted credits never match, and bills are
// not looked at. POST /vendor-credits does not refuse a duplicate. Static
// path, declared before '/:id'.
vendorCreditsRouter.get('/duplicate-check', describe({
  summary: 'Is there already a vendor credit of this vendor with this credit memo number? (read-only)',
  description: 'Response {duplicate: {transactionId, txnNumber, matchedOn: "invoice_number"} | null}. The match is on the vendor and the credit memo number '
    + '(vendorInvoiceNumber; trimmed, case-insensitive) among the request company\'s vendor credits that are not void or deleted. Bills are not looked at '
    + '(GET /bills/duplicate-check). excludeId: a credit being edited, which never matches itself.',
  query: billDuplicateCheckQuerySchema,
  response: z.object({
    duplicate: z.object({
      transactionId: z.string().uuid(),
      txnNumber: z.string().nullable(),
      matchedOn: z.literal('invoice_number'),
    }).nullable(),
  }),
}), async (req, res) => {
  const parsed = billDuplicateCheckQuerySchema.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message ?? 'Invalid query', 'VALIDATION_ERROR');
  const { contactId, vendorInvoiceNumber, excludeId } = parsed.data;
  // The number only: no total or date is passed, so the looser
  // total-and-date match of Bill Capture never applies here.
  const duplicate = req.companyId
    ? await findDuplicateBill(req.tenantId, req.companyId, contactId, { vendorInvoiceNumber, total: null, billDate: null },
      { excludeTransactionId: excludeId, txnType: 'vendor_credit' })
    : null;
  res.json({ duplicate });
});

vendorCreditsRouter.post('/', closingPasswordLimiter, lockContextMiddleware, keyedCreditCreate, validate(createVendorCreditSchema), describe({
  summary: 'Enter a vendor credit',
  description: `Response 201 {credit}. ${closedPeriodNote} ${lineRules} draftAttachmentId: relinked (attachable type "vendor_credit") in the same database transaction.`,
  body: creditBodyDoc,
}), async (req, res) => {
  const credit = await vendorCreditService.createVendorCredit(req.tenantId, req.body, req.userId, req.companyId);
  res.status(201).json({ credit: await vendorCreditService.getVendorCredit(req.tenantId, credit.id, req.companyId) });
});

vendorCreditsRouter.get('/:id', describe({ summary: 'Get a vendor credit', description: SOURCE_NOTE, params: idParams, response: recordResponseDoc('credit') }), async (req, res) => {
  const credit = await vendorCreditService.getVendorCredit(req.tenantId, req.params['id']!, req.companyId);
  res.json({ credit });
});

// U-84 (ap-edit-v1): edit with the create body.
vendorCreditsRouter.put('/:id', closingPasswordLimiter, lockContextMiddleware, keyedCreditById, validate(createVendorCreditSchema, { edit: true }), describe({
  summary: 'Edit a vendor credit',
  description: HISTORICAL_EDIT_NOTE + ' ' + `Response 200 {credit} as committed. ${closedPeriodNote} ${lineRules} ` +
    'Refused while a bill payment applies it or a deposit refunds it: 409 CREDIT_APPLIED (details.applications, details.refundDepositIds). ' +
    'expectedUpdatedAt: mismatch 409 STALE (details.updatedAt). The open balance is recomputed.',
  body: creditBodyDoc,
  params: idParams,
}), async (req, res) => {
  const credit = await vendorCreditService.updateVendorCredit(req.tenantId, req.params['id']!, req.body, req.userId, req.companyId);
  res.json({ credit });
});

vendorCreditsRouter.post('/:id/void', closingPasswordLimiter, lockContextMiddleware, keyedCreditById, validate(voidTransactionSchema), describe({
  summary: 'Void a vendor credit',
  description: `Response 200 {credit}. ${closedPeriodNote} Refused while applied to a bill (409 CREDIT_APPLIED) or refunded by a deposit (409 TXN_DEPOSITED). ` +
    'expectedUpdatedAt: mismatch 409 STALE.',
  body: voidBodyDoc,
  params: idParams,
}), async (req, res) => {
  await vendorCreditService.voidVendorCredit(req.tenantId, req.params['id']!, req.body.reason, req.userId, {
    expectedUpdatedAt: req.body.expectedUpdatedAt, companyId: req.companyId,
  });
  const credit = await vendorCreditService.getVendorCredit(req.tenantId, req.params['id']!, req.companyId);
  res.json({ credit });
});
