// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { expectStamp } from '../services/stale-context.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { createCustomFieldSchema, updateCustomFieldSchema, customFieldFiltersSchema } from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { requireResource } from '../middleware/permission.js';
import { companyContext } from '../middleware/company.js';
import { validate } from '../middleware/validate.js';
import { describe } from '../middleware/describe.js';
import { AppError } from '../utils/errors.js';
import * as customFieldsService from '../services/custom-fields.service.js';
import { idempotent } from '../middleware/idempotent.js';

// Custom fields (custom-fields-v1; ClientLedger U-338). Anyone who can open
// the company reads the definitions (names and pick-lists only, no values);
// adding, changing and deleting them is company setup (company_settings).
export const customFieldsRouter = Router();
customFieldsRouter.use(authenticate);
customFieldsRouter.use(companyContext);
const setup = requireResource('company_settings');

const idParams = z.object({ id: z.string().uuid() });

// company-scope-v2: another company's field is 404 before the stamp precheck.
async function fieldInCompany(req: Request, _res: Response, next: NextFunction) {
  if (idParams.safeParse(req.params).success) await customFieldsService.getById(req.tenantId, req.params['id']!, req.companyId);
  next();
}

const fieldShape = '{id, appliesTo (customer | vendor | item | line), name, kind (text | number | date | yes_no | choice), choices (pick-list, or null), '
  + 'lineForms (line fields: the forms that show it, null = every line form), sortOrder, isArchived, companyId, createdAt, updatedAt}';
const rules = 'Values are sent and read as customValues, a map keyed by field id, on contacts, items and form lines '
  + '(invoices, sales receipts, credit memos, bills, vendor credits, checks, expenses, journal entries): text (at most 255), '
  + 'number (a decimal string, at most 12 integer digits and 4 places; never money), date (YYYY-MM-DD), yes_no (true / false), '
  + 'choice (one of the choices). null or "" clears a value. At most 15 active fields per kind of record (409 CUSTOM_FIELD_LIMIT; archived fields don\'t count). '
  + 'An archived field or a removed choice keeps the values records already have; they may be sent back unchanged.';

customFieldsRouter.get('/', describe({
  summary: 'List custom fields',
  description: `custom-fields-v1: {data: [${fieldShape}]} by appliesTo, sortOrder and name; archived fields only with includeArchived=true. ${rules}`,
  query: customFieldFiltersSchema,
}), async (req, res) => {
  const parsed = customFieldFiltersSchema.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message ?? 'Invalid query', 'VALIDATION_ERROR');
  res.json(await customFieldsService.list(req.tenantId, parsed.data, req.companyId));
});

customFieldsRouter.post('/', setup, idempotent({ successStatus: 201 }), validate(createCustomFieldSchema), describe({
  summary: 'Create a custom field',
  description: `custom-fields-v1: response 201 {customField: ${fieldShape}}. A name already used for the same kind of record (case-insensitive) `
    + `is 409 CUSTOM_FIELD_NAME_IN_USE; a 16th active field is 409 CUSTOM_FIELD_LIMIT. Needs Company Settings. ${rules}`,
  body: createCustomFieldSchema,
}), async (req, res) => {
  const customField = await customFieldsService.create(req.tenantId, req.body, req.userId, req.companyId);
  res.status(201).json({ customField });
});

customFieldsRouter.get('/:id', describe({
  summary: 'Get a custom field',
  description: `custom-fields-v1: {customField: ${fieldShape}}; another company's is 404.`,
  params: idParams,
}), async (req, res) => {
  res.json({ customField: await customFieldsService.getById(req.tenantId, req.params['id']!, req.companyId) });
});

customFieldsRouter.put('/:id', setup, idempotent({
  successStatus: 200,
  replay: async (req) => ({ customField: await customFieldsService.getById(req.tenantId, req.params['id']!, req.companyId) }),
}), fieldInCompany, expectStamp('custom_fields', 'id', { precheck: true }), validate(updateCustomFieldSchema), describe({
  summary: 'Edit or archive a custom field',
  description: 'custom-fields-v1: omitted fields keep their values; the kind and what the field applies to never change. '
    + 'isArchived: true archives it (its values stay on records); false brings it back (409 CUSTOM_FIELD_LIMIT when 15 are active). '
    + `choices sent replaces the pick-list. Response {customField}. Errors as create; 404 for another company's. ${rules}`,
  body: updateCustomFieldSchema,
  params: idParams,
}), async (req, res) => {
  res.json({ customField: await customFieldsService.update(req.tenantId, req.params['id']!, req.body, req.userId, req.companyId) });
});

customFieldsRouter.delete('/:id', setup, fieldInCompany, expectStamp('custom_fields', 'id', { precheck: true }), describe({
  summary: 'Delete a custom field',
  description: 'custom-fields-v1: deletes a field no record has a value of; 409 CUSTOM_FIELD_IN_USE (details.contacts, items, lines) '
    + 'otherwise (archive it instead). A saved report naming a deleted field shows it as missing. Response {message}.',
  params: idParams,
}), async (req, res) => {
  await customFieldsService.remove(req.tenantId, req.params['id']!, req.userId, req.companyId);
  res.json({ message: 'Deleted' });
});
